import os
import sys
import tempfile
import unittest
import json
import re
import threading
import io
import urllib.error
import urllib.request
from contextlib import redirect_stderr
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from http.server import ThreadingHTTPServer
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "apps" / "api"))
sys.path.insert(0, str(ROOT / "packages" / "py_shared"))


class DoclinkPolicyTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.old_env = dict(os.environ)
        os.environ["INSYNC_METADATA_STORE"] = "local"
        os.environ["INSYNC_METADATA_FILE"] = str(Path(self.tempdir.name) / "doclink.json")
        os.environ.pop("INSYNC_ALLOW_UNSIGNED_DOCLINKS", None)

        import main
        from db import JsonDatabaseAdapter
        from insync_shared.demo_documents import DemoDocument

        self.main = main
        self.db = JsonDatabaseAdapter(str(Path(self.tempdir.name) / "doclink-state.json"))
        self.db.data["workspaces"] = [
            {"workspaceId": "ws-owner", "ownerId": "human-owner", "name": "Owner workspace"},
        ]
        self.db.data["documents"] = [
            DemoDocument("ws-owner", "doc-1", "Launch Plan", "now", "now", "# Launch Plan"),
            DemoDocument("ws-owner", "doc-2", "Private Plan", "now", "now", "# Private Plan"),
        ]
        self.db.data["proposals"] = {
            "doc-1": [{"proposalId": "prop-1", "status": "pending"}],
        }
        main.db = self.db
        main.ALLOW_UNSIGNED_DOCLINKS = False
        self.token_counter = 0
        self.server = None
        self.server_thread = None

    def tearDown(self):
        if self.server:
            self.server.shutdown()
            self.server.server_close()
        if self.server_thread:
            self.server_thread.join(timeout=2)
        os.environ.clear()
        os.environ.update(self.old_env)
        self.tempdir.cleanup()

    @staticmethod
    def handler_for(token: str):
        return SimpleNamespace(headers={"Authorization": f"Bearer {token}"})

    def create_token(self, capability: str = "propose_edit", document_id: str = "doc-1") -> str:
        self.token_counter += 1
        token_id = f"temp_agt_{capability.replace('_', '')}{self.token_counter:02d}abcdefghijklmnop"
        now = datetime.now(timezone.utc)
        self.db.create_doc_token({
            "tokenId": token_id,
            "documentId": document_id,
            "workspaceId": "ws-owner",
            "capability": capability,
            "scopes": self.main.DOCLINK_SCOPES_BY_CAP[capability],
            "accessType": "quick_link",
            "createdAt": now.isoformat(),
            "expiresAt": (now + timedelta(hours=1)).isoformat(),
        })
        return token_id

    def start_server(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), self.main.ApiHandler)
        self.server_thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.server_thread.start()
        return f"http://127.0.0.1:{self.server.server_address[1]}"

    def request_json(self, path: str, token: str, extra_headers: dict | None = None):
        request = urllib.request.Request(
            f"{self.base_url}{path}",
            method="GET",
            headers={
                "Authorization": f"Bearer {token}",
                "Accept": "application/json",
                **(extra_headers or {}),
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read().decode("utf-8") or "{}")
        except urllib.error.HTTPError as error:
            payload = error.read().decode("utf-8")
            return error.code, json.loads(payload or "{}")

    def test_unsigned_doclink_bearer_is_rejected_by_default(self):
        actor, error = self.main._agent_context_from_request(
            self.handler_for("doclink:propose_edit:doc-1"),
            "documents:read",
            doc_id="doc-1",
        )

        self.assertIsNone(actor)
        self.assertEqual(error, "invalid_agent_token")

    def test_signed_doclink_allows_capped_capabilities_but_does_not_escalate_to_edit(self):
        token_id = self.create_token("propose_edit")
        bearer = f"doclink:propose_edit:doc-1:{token_id}"

        actor, error = self.main._agent_context_from_request(
            self.handler_for(bearer),
            "documents:propose_edit",
            doc_id="doc-1",
        )
        self.assertIsNone(error)
        self.assertEqual(actor["linkedCap"], "propose_edit")

        actor, error = self.main._agent_context_from_request(
            self.handler_for(bearer),
            "documents:write",
            doc_id="doc-1",
        )
        self.assertIsNone(actor)
        self.assertEqual(error, "insufficient_scope")

    def test_signed_edit_doclink_allows_direct_write_scope(self):
        token_id = self.create_token("edit")
        bearer = f"doclink:edit:doc-1:{token_id}"

        actor, error = self.main._agent_context_from_request(
            self.handler_for(bearer),
            "documents:write",
            doc_id="doc-1",
        )

        self.assertIsNone(error)
        self.assertEqual(actor["linkedCap"], "edit")
        self.assertEqual(actor["cap"], "edit")
        self.assertEqual(self.main.agent_actor_from_context(actor).cap, "edit")
        self.assertEqual(actor["agentId"], "doclink:edit:doc-1")

    def test_signed_doclink_cannot_be_replayed_for_a_higher_capability(self):
        token_id = self.create_token("read")
        actor, error = self.main._agent_context_from_request(
            self.handler_for(f"doclink:propose_edit:doc-1:{token_id}"),
            "documents:propose_edit",
            doc_id="doc-1",
        )

        self.assertIsNone(actor)
        self.assertEqual(error, "forbidden")

    def test_revoked_signed_doclink_token_is_rejected_without_poisoning_future_tokens(self):
        token_id = self.create_token("comment")
        token = self.db.get_doc_token(token_id)
        token["status"] = "revoked"
        token["revokedAt"] = datetime.now(timezone.utc).isoformat()
        self.db.create_doc_token(token)

        actor, error = self.main._agent_context_from_request(
            self.handler_for(f"doclink:comment:doc-1:{token_id}"),
            "documents:comment",
            doc_id="doc-1",
        )

        self.assertIsNone(actor)
        self.assertEqual(error, "forbidden")
        self.assertFalse(self.db.is_doclink_revoked("doc-1", "comment"))

        replacement_token = self.create_token("comment")
        actor, error = self.main._agent_context_from_request(
            self.handler_for(f"doclink:comment:doc-1:{replacement_token}"),
            "documents:comment",
            doc_id="doc-1",
        )

        self.assertIsNone(error)
        self.assertEqual(actor["linkedCap"], "comment")

    def test_quick_link_token_lookup_is_per_document_and_capability(self):
        read_token = self.create_token("read")
        propose_token = self.create_token("propose_edit")

        now = datetime.now(timezone.utc).isoformat()
        active_read = self.db.get_active_doc_token_for_document("doc-1", now, "read")
        active_propose = self.db.get_active_doc_token_for_document("doc-1", now, "propose_edit")

        self.assertEqual(active_read["tokenId"], read_token)
        self.assertEqual(active_propose["tokenId"], propose_token)

    def test_link_validation_accepts_bearer_and_legacy_query_without_logging_secret(self):
        self.base_url = self.start_server()
        sentinel = "temp_agt_SENTINEL_SECRET_DO_NOT_LOG_0123456789abcdef"
        now = datetime.now(timezone.utc)
        self.db.create_doc_token({
            "tokenId": sentinel,
            "documentId": "doc-1",
            "workspaceId": "ws-owner",
            "capability": "read",
            "accessType": "quick_link",
            "createdAt": now.isoformat(),
            "expiresAt": (now + timedelta(hours=1)).isoformat(),
        })

        log_output = io.StringIO()
        with redirect_stderr(log_output):
            header_status, header_body = self.request_json(
                "/api/agent-link/validate?token=invalid_query_value", sentinel
            )
            query_status, query_body = self.request_json(
                f"/api/agent-link/validate?token={sentinel}", ""
            )

        self.assertEqual(header_status, 200, header_body)
        self.assertEqual(query_status, 200, query_body)
        safe_id = self.main._quick_link_public_id(sentinel)
        self.assertEqual(header_body["token"]["credentialId"], safe_id)
        self.assertEqual(query_body["token"]["tokenId"], safe_id)
        self.assertNotIn(sentinel, json.dumps(header_body))
        self.assertNotIn(sentinel, json.dumps(query_body))
        self.assertIn("GET /api/agent-link/validate HTTP/1.1", log_output.getvalue())
        request_lines = [line for line in log_output.getvalue().splitlines() if "GET /api/agent-link/validate HTTP/1.1" in line]
        self.assertEqual(len(request_lines), 2)
        for line in request_lines:
            match = re.search(r'"GET /api/agent-link/validate HTTP/1\.1" 200 - (\d+\.\d{3})ms$', line)
            self.assertIsNotNone(match, line)
            self.assertGreaterEqual(float(match.group(1)), 0)
        self.assertNotIn(sentinel, log_output.getvalue())
        self.assertNotIn("invalid_query_value", log_output.getvalue())
        self.assertNotIn("?token=", log_output.getvalue())

    def test_link_validation_uses_legacy_query_with_unrelated_authorization(self):
        self.base_url = self.start_server()
        query_token = self.create_token("read")
        header_token = self.create_token("comment")

        status, body = self.request_json(
            f"/api/agent-link/validate?token={query_token}", "unrelated-human-session"
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["token"]["tokenId"], self.main._quick_link_public_id(query_token))

        status, body = self.request_json(
            f"/api/agent-link/validate?token={query_token}", header_token
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["token"]["tokenId"], self.main._quick_link_public_id(header_token))

        status, body = self.request_json(
            f"/api/agent-link/validate?token={query_token}", "temp_agt_invalid"
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], "invalid_token_format")

    def test_quick_share_policy_is_persisted_separately_from_url_token(self):
        token_id = self.create_token("edit")
        now = datetime.now(timezone.utc).isoformat()
        self.db.put_quick_share_policy("doc-1", {
            "documentId": "doc-1",
            "workspaceId": "ws-owner",
            "enabled": True,
            "capability": "edit",
            "activeTokenId": token_id,
            "expiresAt": (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat(),
            "createdAt": now,
            "createdByUserId": "human-owner",
            "updatedAt": now,
            "updatedByUserId": "human-owner",
        })

        policy = self.db.get_quick_share_policy("doc-1")
        public_policy = self.main._public_quick_share_policy(policy)

        self.assertEqual(policy["capability"], "edit")
        self.assertEqual(policy["activeTokenId"], token_id)
        self.assertEqual(public_policy["capability"], "edit")
        self.assertNotIn(token_id, json.dumps(public_policy))
        self.assertIsNone(public_policy["token"])

    def test_new_credential_is_hashed_and_validation_returns_only_safe_id(self):
        self.base_url = self.start_server()
        now = datetime.now(timezone.utc)
        record, secret = self.main._new_quick_link_token(
            "doc-1", "ws-owner", "comment", (now + timedelta(hours=1)).isoformat(), now.isoformat()
        )
        self.db.create_doc_token(record)
        persisted = json.dumps(self.db.data["doc_tokens"])
        self.assertNotIn(secret, persisted)
        self.assertEqual(self.db.get_doc_token(record["tokenId"]), record)

        status, body = self.request_json("/api/agent-link/validate", secret)
        self.assertEqual(status, 200, body)
        self.assertEqual(body["token"]["credentialId"], record["tokenId"])
        self.assertEqual(body["token"]["tokenId"], record["tokenId"])
        self.assertNotIn(secret, json.dumps(body))

        os.environ["INTERNAL_SERVICE_TOKEN"] = "test-service-credential"
        status, internal_body = self.request_json(
            "/api/agent-link/validate", secret,
            {"x-insync-service-token": "test-service-credential"},
        )
        self.assertEqual(status, 200, internal_body)
        self.assertEqual(internal_body["token"]["credentialId"], record["tokenId"])
        self.assertEqual(internal_body["token"]["capability"], "comment")
        self.assertNotIn(secret, json.dumps(internal_body))
        self.assertNotIn(secret, json.dumps(self.db.get_audit_logs("doc-1")))

        actor, error = self.main._agent_context_from_request(
            self.handler_for(f"doclink:comment:doc-1:{secret}"), "documents:comment", doc_id="doc-1"
        )
        self.assertIsNone(error)
        self.assertEqual(actor["linkedCap"], "comment")

        forged = secret[:-1] + ("A" if secret[-1] != "A" else "B")
        status, body = self.request_json("/api/agent-link/validate", forged)
        self.assertEqual(status, 404, body)
        self.assertIsNone(self.main._quick_link_record_for_bearer(record["tokenId"]))

        record["status"] = "revoked"
        self.db.create_doc_token(record)
        status, body = self.request_json("/api/agent-link/validate", secret)
        self.assertEqual(status, 403, body)
        self.assertEqual(body["error"], "token_revoked")

    def test_create_rotate_and_get_disclose_secret_only_on_mint(self):
        user = SimpleNamespace(user_id="human-owner", display_name="Owner", email=None)

        def route(method, path, payload=None, role="owner"):
            responses = []
            handler = SimpleNamespace(
                path=path,
                headers={},
                _get_session_token=lambda: "human-session",
                _authenticate_current_user=lambda: user,
                send_json=lambda status, body: responses.append((status, body)),
            )
            with patch.object(self.main, "_read_json_body", return_value=payload or {}), patch.object(
                self.main, "_require_doc_access", return_value=(self.db.get_document_by_id("doc-1"), role)
            ):
                getattr(self.main.ApiHandler, method)(handler)
            return responses[0]

        path = "/api/documents/doc-1/agent-link"
        status, created = route("do_POST", path, {"capability": "comment"})
        self.assertEqual(status, 201, created)
        secret = created["token"]["secret"]
        safe_id = created["token"]["credentialId"]
        self.assertNotEqual(secret, safe_id)
        self.assertEqual(created["token"]["tokenId"], safe_id)
        self.assertNotIn(secret, json.dumps(created["policy"]))

        _, existing = route("do_POST", path, {"capability": "comment"})
        self.assertNotIn("secret", existing["token"])
        self.assertEqual(existing["token"]["credentialId"], safe_id)

        _, policy = route("do_GET", path, role="viewer")
        self.assertEqual(policy["policy"]["token"]["credentialId"], safe_id)
        self.assertNotIn(secret, json.dumps(policy))
        self.assertNotIn(secret, json.dumps(self.db.get_audit_logs("doc-1")))

        status, rotated = route("do_POST", path + "/rotate")
        self.assertEqual(status, 200, rotated)
        next_secret = rotated["token"]["secret"]
        self.assertNotEqual(next_secret, secret)
        self.assertNotIn(secret, json.dumps(self.db.get_audit_logs("doc-1")))
        self.assertNotIn(next_secret, json.dumps(self.db.get_audit_logs("doc-1")))
        _, policy = route("do_GET", path)
        self.assertNotIn(next_secret, json.dumps(policy))
        self.assertEqual(self.db.get_doc_token(safe_id)["status"], "revoked")

    def test_downgrade_revokes_previous_edit_link(self):
        user = SimpleNamespace(user_id="human-owner", display_name="Owner", email=None)
        path = "/api/documents/doc-1/agent-link"

        def save(capability):
            responses = []
            handler = SimpleNamespace(
                path=path,
                headers={},
                _get_session_token=lambda: "human-session",
                _authenticate_current_user=lambda: user,
                send_json=lambda status, body: responses.append((status, body)),
            )
            with patch.object(self.main, "_read_json_body", return_value={"capability": capability}), patch.object(
                self.main, "_require_doc_access", return_value=(self.db.get_document_by_id("doc-1"), "owner")
            ):
                self.main.ApiHandler.do_POST(handler)
            return responses[0]

        _, edit = save("edit")
        edit_secret = edit["token"]["secret"]
        edit_id = edit["token"]["credentialId"]
        self.assertIsNotNone(self.main._quick_link_record_for_bearer(edit_secret))

        status, read = save("read")
        self.assertEqual(status, 200, read)
        self.assertEqual(read["policy"]["capability"], "read")
        self.assertEqual(self.db.get_doc_token(edit_id)["status"], "revoked")
        self.assertIsNotNone(self.db.get_doc_token(edit_id)["revokedAt"])

        self.base_url = self.start_server()
        status, body = self.request_json("/api/agent-link/validate", edit_secret)
        self.assertEqual(status, 403, body)
        self.assertEqual(body["error"], "token_revoked")
        actor, error = self.main._agent_context_from_request(
            self.handler_for(f"doclink:edit:doc-1:{edit_secret}"), "documents:write", doc_id="doc-1"
        )
        self.assertIsNone(actor)
        self.assertEqual(error, "forbidden")
        status, body = self.request_json("/api/agent-link/validate", read["token"]["secret"])
        self.assertEqual(status, 200, body)

    def test_audit_reads_redact_seeded_legacy_bearers_without_mutating_storage(self):
        legacy = "temp_agt_historical_secret_0123456789abcdef"
        previous = "temp_agt_older_secret_0123456789abcdef"
        event = {
            "eventType": "quick_link.rotated",
            "createdAt": datetime.now(timezone.utc).isoformat(),
            "actorKey": "HUMAN#human-owner",
            "documentId": "doc-1",
            "payload": {
                "tokenId": legacy,
                "oldTokenId": previous,
                "nested": {"token": {"tokenId": legacy}},
                "capability": "read",
                "message": "Unrelated audit text stays intact.",
            },
        }
        self.db.add_audit_log("doc-1", event)
        ordinary = {
            "eventType": "comment.created",
            "createdAt": event["createdAt"],
            "actorKey": "HUMAN#human-owner",
            "documentId": "doc-1",
            "payload": {"message": legacy},
        }
        self.db.add_audit_log("doc-1", ordinary)

        user = SimpleNamespace(user_id="human-owner")

        def read(path):
            responses = []
            handler = SimpleNamespace(
                path=path,
                headers={},
                _get_session_token=lambda: "human-session",
                _authenticate_current_user=lambda: user,
                send_json=lambda status, body: responses.append((status, body)),
            )
            with patch.object(
                self.main, "_require_doc_access", return_value=(self.db.get_document_by_id("doc-1"), "viewer")
            ):
                self.main.ApiHandler.do_GET(handler)
            return responses[0]

        for path, field in (
            ("/api/documents/doc-1/audit", "audit"),
            ("/api/audit/actor/HUMAN%23human-owner", "auditLogs"),
        ):
            with self.subTest(path=path):
                status, body = read(path)
                self.assertEqual(status, 200, body)
                quick = next(item for item in body[field] if item["eventType"] == "quick_link.rotated")
                self.assertEqual(quick["payload"]["tokenId"], self.main._quick_link_public_id(legacy))
                self.assertEqual(quick["payload"]["oldTokenId"], self.main._quick_link_public_id(previous))
                self.assertEqual(quick["payload"]["nested"]["token"]["tokenId"], self.main._quick_link_public_id(legacy))
                self.assertEqual(quick["payload"]["message"], "Unrelated audit text stays intact.")
                comment = next(item for item in body[field] if item["eventType"] == "comment.created")
                self.assertEqual(comment["payload"]["message"], legacy)

        stored = self.db.get_audit_logs("doc-1")
        self.assertEqual(stored[1]["payload"]["tokenId"], legacy)
        self.assertEqual(stored[1]["payload"]["oldTokenId"], previous)

    def test_doclink_get_bypass_rejects_unsigned_and_unscoped_paths(self):
        self.base_url = self.start_server()

        status, payload = self.request_json(
            "/api/documents/doc-1/proposals",
            "doclink:propose_edit:doc-1",
        )
        self.assertEqual(status, 401)
        self.assertEqual(payload["error"], "invalid_agent_token")

        token_id = self.create_token("read")
        status, payload = self.request_json(
            "/api/workspaces",
            f"doclink:read:doc-1:{token_id}",
        )
        self.assertEqual(status, 401)
        self.assertEqual(payload["error"], "invalid_agent_token")

    def test_signed_doclink_get_is_limited_to_its_document(self):
        self.base_url = self.start_server()
        token_id = self.create_token("read", "doc-1")

        status, payload = self.request_json(
            "/api/documents/doc-1/proposals",
            f"doclink:read:doc-1:{token_id}",
        )
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["proposals"][0]["proposalId"], "prop-1")

        status, payload = self.request_json(
            "/api/documents/doc-2",
            f"doclink:read:doc-1:{token_id}",
        )
        self.assertEqual(status, 403)
        self.assertEqual(payload["error"], "forbidden")


if __name__ == "__main__":
    unittest.main()
