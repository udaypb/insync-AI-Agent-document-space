import io
import json
import os
import sys
import tempfile
import unittest
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "apps" / "api"))
sys.path.insert(0, str(ROOT / "packages" / "py_shared"))

from connector_auth import ConnectorError, ConnectorService, iso, utc_now
from db import JsonDatabaseAdapter


class SessionPairingTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.db = JsonDatabaseAdapter(str(Path(self.tempdir.name) / "pairings.json"))
        self.db.data["workspaces"] = [{"workspaceId": "ws-one", "ownerId": "owner"}]
        self.service = ConnectorService(self.db)
        self.connection, self.token = self.service.create_connection("owner", {
            "workspaceId": "ws-one", "provider": "test", "externalSubject": "subject",
            "agentId": "agent-one", "agentName": "Agent One",
        })
        self.profile = self.service.list_profiles("owner", self.connection["connectionId"])[0]

    def tearDown(self):
        self.tempdir.cleanup()

    def assert_error(self, code, call):
        with self.assertRaises(ConnectorError) as raised:
            call()
        self.assertEqual(raised.exception.code, code)

    def test_approval_is_bound_to_connection_session_owner_and_profile(self):
        pairing, code = self.service.create_session_pairing(self.connection, "session-one")
        pairing_id = pairing["pairingId"]
        stored = self.service._get("session_pairing", pairing_id)
        self.assertEqual(stored["workspaceId"], "ws-one")
        self.assertEqual(stored["sessionId"], "session-one")
        self.assertNotIn(code, json.dumps(self.db.data))
        self.assertNotIn("codeHash", json.dumps(pairing))
        self.assertNotIn("sessionId", pairing)
        self.assertEqual(len(self.service.list_session_pairings("owner")), 1)
        self.assertEqual(self.service.list_session_pairings("stranger"), [])
        self.assertNotIn(code, json.dumps(self.service.list_session_pairings("owner")))
        self.assert_error("session_pairing_not_found", lambda: self.service.get_session_pairing(
            self.connection, "other-session", pairing_id))
        self.assert_error("session_pairing_not_found", lambda: self.service.approve_session_pairing(
            "stranger", pairing_id, code, self.profile["agentProfileId"]))
        self.assert_error("invalid_pairing_code", lambda: self.service.approve_session_pairing(
            "owner", pairing_id, "WRONGCODE", self.profile["agentProfileId"]))
        approved = self.service.approve_session_pairing("owner", pairing_id, code, self.profile["agentProfileId"])
        self.assertEqual(approved["agentProfileId"], self.profile["agentProfileId"])
        self.assertEqual(self.service.get_session_pairing(self.connection, "session-one", pairing_id)["status"], "approved")
        self.assertIsNone(self.service._get("session_pairing", pairing_id)["codeHash"])
        self.assert_error("session_pairing_already_decided", lambda: self.service.approve_session_pairing(
            "owner", pairing_id, code, self.profile["agentProfileId"]))
        audit = [event for event in self.service._find("connector_audit") if "session_pairing" in event["eventType"]]
        self.assertEqual(len(audit), 2)
        self.assertNotIn(code, json.dumps(audit))

    def test_cross_connection_profile_and_workspace_rejected(self):
        pairing, code = self.service.create_session_pairing(self.connection, "session-one")
        other, _ = self.service.create_connection("owner", {
            "workspaceId": "ws-one", "provider": "test", "externalSubject": "other",
            "agentId": "agent-two", "agentName": "Agent Two",
        })
        other_profile = self.service.list_profiles("owner", other["connectionId"])[0]
        self.assert_error("session_pairing_not_found", lambda: self.service.get_session_pairing(
            other, "session-one", pairing["pairingId"]))
        self.assert_error("agent_profile_not_found", lambda: self.service.approve_session_pairing(
            "owner", pairing["pairingId"], code, other_profile["agentProfileId"]))
        self.service._update("session_pairing", pairing["pairingId"], {"workspaceId": "ws-other"})
        self.assert_error("pairing_connection_mismatch", lambda: self.service.approve_session_pairing(
            "owner", pairing["pairingId"], code, self.profile["agentProfileId"]))

    def test_create_is_single_use_for_a_live_connection_session(self):
        first, code = self.service.create_session_pairing(self.connection, "session-one")
        self.assert_error("session_pairing_exists", lambda: self.service.create_session_pairing(
            self.connection, "session-one"))
        self.assertEqual(len(self.service._find("session_pairing")), 1)
        self.service.approve_session_pairing("owner", first["pairingId"], code, self.profile["agentProfileId"])
        self.assert_error("session_pairing_exists", lambda: self.service.create_session_pairing(
            self.connection, "session-one"))
        self.assertEqual(len(self.service._find("session_pairing")), 1)
        second, _ = self.service.create_session_pairing(self.connection, "session-two")
        self.assertNotEqual(first["pairingId"], second["pairingId"])

    def test_expired_pending_pairing_can_be_replaced_without_revealing_old_code(self):
        first, old_code = self.service.create_session_pairing(self.connection, "session-one")
        self.service._update("session_pairing", first["pairingId"], {
            "expiresAt": iso(utc_now() - timedelta(seconds=1)),
        })
        second, new_code = self.service.create_session_pairing(self.connection, "session-one")
        self.assertNotEqual(first["pairingId"], second["pairingId"])
        self.assertNotEqual(old_code, new_code)
        self.assert_error("session_pairing_expired", lambda: self.service.approve_session_pairing(
            "owner", first["pairingId"], old_code, self.profile["agentProfileId"]))

    def test_pending_pairings_are_capped_per_connection_and_owner(self):
        created = [self.service.create_session_pairing(self.connection, f"session-{index}")
                   for index in range(5)]
        self.assertEqual(len(self.service.list_session_pairings("owner")), 5)
        self.assert_error("too_many_pending_session_pairings", lambda: self.service.create_session_pairing(
            self.connection, "session-six"))
        self.assert_error("session_pairing_exists", lambda: self.service.create_session_pairing(
            self.connection, "session-0"))
        self.assertEqual(len(self.service._find("session_pairing")), 5)

        first = created[0][0]
        self.service._update("session_pairing", first["pairingId"], {
            "expiresAt": iso(utc_now() - timedelta(seconds=1)),
        })
        sixth, _ = self.service.create_session_pairing(self.connection, "session-six")
        self.assertEqual(sixth["status"], "pending")
        self.assertEqual(len(self.service.list_session_pairings("owner")), 5)

        second, second_code = created[1]
        self.service.approve_session_pairing("owner", second["pairingId"], second_code,
                                             self.profile["agentProfileId"])
        seventh, _ = self.service.create_session_pairing(self.connection, "session-seven")
        self.assertEqual(seventh["status"], "pending")
        self.assertEqual(len(self.service.list_session_pairings("owner")), 5)

    def test_wrong_code_locks_pairing_after_five_persisted_attempts(self):
        pairing, code = self.service.create_session_pairing(self.connection, "session-one")
        pairing_id = pairing["pairingId"]
        for attempt in range(1, 5):
            self.assert_error("invalid_pairing_code", lambda: self.service.approve_session_pairing(
                "owner", pairing_id, "WRONGCODE", self.profile["agentProfileId"]))
            self.assertEqual(self.service._get("session_pairing", pairing_id)["failedCodeAttempts"], attempt)
        reloaded = ConnectorService(JsonDatabaseAdapter(self.db.filepath))
        self.assert_error("session_pairing_locked", lambda: reloaded.approve_session_pairing(
            "owner", pairing_id, "WRONGCODE", self.profile["agentProfileId"]))
        stored = reloaded._get("session_pairing", pairing_id)
        self.assertEqual(stored["failedCodeAttempts"], 5)
        self.assertEqual(stored["status"], "locked")
        self.assertIsNone(stored["codeHash"])
        self.assert_error("session_pairing_locked", lambda: reloaded.approve_session_pairing(
            "owner", pairing_id, code, self.profile["agentProfileId"]))
        self.assert_error("session_pairing_exists", lambda: reloaded.create_session_pairing(
            self.connection, "session-one"))
        self.assertEqual(reloaded.list_session_pairings("owner"), [])
        self.assertNotIn(code, json.dumps(reloaded._find("connector_audit")))

    def test_existing_approved_pairing_blocks_approval_of_legacy_duplicate(self):
        first, code = self.service.create_session_pairing(self.connection, "session-one")
        duplicate = dict(self.service._get("session_pairing", first["pairingId"]))
        duplicate_id = "pair-legacy-duplicate"
        duplicate["pairingId"] = duplicate_id
        from connector_auth import token_hash
        duplicate["codeHash"] = token_hash(f"{duplicate_id}:DUPLICATE")
        self.service._put("session_pairing", duplicate_id, duplicate)
        self.service.approve_session_pairing("owner", first["pairingId"], code, self.profile["agentProfileId"])
        self.assert_error("session_already_paired", lambda: self.service.approve_session_pairing(
            "owner", duplicate_id, "DUPLICATE", self.profile["agentProfileId"]))
        self.assertEqual(self.service._get("session_pairing", duplicate_id)["status"], "pending")

    def test_expiry_and_revocation(self):
        pairing, code = self.service.create_session_pairing(self.connection, "session-one")
        self.service._update("session_pairing", pairing["pairingId"], {"expiresAt": iso(utc_now() - timedelta(seconds=1))})
        self.assert_error("session_pairing_expired", lambda: self.service.approve_session_pairing(
            "owner", pairing["pairingId"], code, self.profile["agentProfileId"]))
        self.assertEqual(self.service.get_session_pairing(self.connection, "session-one", pairing["pairingId"])["status"], "expired")
        self.assertEqual(self.service.list_session_pairings("owner"), [])
        next_pairing, next_code = self.service.create_session_pairing(self.connection, "session-two")
        self.service.revoke_profile("owner", self.profile["agentProfileId"])
        self.assert_error("agent_profile_revoked", lambda: self.service.approve_session_pairing(
            "owner", next_pairing["pairingId"], next_code, self.profile["agentProfileId"]))
        self.service.revoke_connection("owner", self.connection["connectionId"])
        self.assert_error("connection_not_active", lambda: self.service.approve_session_pairing(
            "owner", next_pairing["pairingId"], next_code, self.profile["agentProfileId"]))

    def test_http_contract_and_service_header(self):
        import main

        def request(method, path, bearer, body=None, service_token="secret", session_id="server-session"):
            responses = []
            headers = {"Authorization": f"Bearer {bearer}",
                       "x-insync-service-token": service_token,
                       "x-insync-mcp-session-id": session_id}
            encoded = json.dumps(body or {}).encode()
            headers["Content-Length"] = str(len(encoded))
            handler = SimpleNamespace(path=path, headers=headers, rfile=io.BytesIO(encoded),
                                      _get_session_token=lambda: bearer,
                                      _authenticate_current_user=lambda: SimpleNamespace(user_id="owner"),
                                      send_json=lambda status, result: responses.append((status, result)))
            getattr(main.ApiHandler, method)(handler)
            return responses[0]

        with patch.object(main, "connector_svc", self.service), patch.object(
            main, "_connector_connection_from_bearer", side_effect=lambda token: (self.service.authenticate(token), None)
        ), patch.dict(os.environ, {"INTERNAL_SERVICE_TOKEN": "shared-secret",
                                "MCP_PAIRING_SERVICE_TOKEN": "secret"}):
            self.assertEqual(request("do_POST", "/api/connector/v1/session-pairings", self.token,
                                     service_token="bad")[0], 401)
            self.assertEqual(request("do_POST", "/api/connector/v1/session-pairings", self.token,
                                     service_token="shared-secret")[0], 401)
            self.assertEqual(request("do_POST", "/api/connector/v1/session-pairings", self.token,
                                     service_token="")[0], 401)
            with patch.dict(os.environ, {"MCP_PAIRING_SERVICE_TOKEN": ""}):
                self.assertEqual(request("do_POST", "/api/connector/v1/session-pairings", self.token)[0], 401)
            self.assertEqual(request("do_POST", "/api/connector/v1/session-pairings", self.token,
                                     session_id="")[0], 400)
            status, created = request("do_POST", "/api/connector/v1/session-pairings", self.token)
            self.assertEqual(status, 201)
            self.assertEqual(set(created), {"pairing", "code"})
            status, repeated = request("do_POST", "/api/connector/v1/session-pairings", self.token)
            self.assertEqual((status, repeated["error"]), (409, "session_pairing_exists"))
            self.assertNotIn("code", repeated)
            pairing_id = created["pairing"]["pairingId"]
            self.assertEqual(request("do_GET", f"/api/connector/v1/session-pairings/{pairing_id}", self.token,
                                     service_token="bad")[0], 401)
            self.assertEqual(request("do_GET", f"/api/connector/v1/session-pairings/{pairing_id}", self.token,
                                     service_token="shared-secret")[0], 401)
            with patch.dict(os.environ, {"MCP_PAIRING_SERVICE_TOKEN": ""}):
                self.assertEqual(request("do_GET", f"/api/connector/v1/session-pairings/{pairing_id}", self.token)[0], 401)
            self.assertEqual(request("do_GET", f"/api/connector/v1/session-pairings/{pairing_id}", self.token,
                                     session_id="wrong")[0], 404)
            listed = request("do_GET", "/api/connector/v1/session-pairings?status=pending", "human-token")[1]
            self.assertEqual(len(listed["pairings"]), 1)
            self.assertNotIn(created["code"], json.dumps(listed))
            status, approved = request("do_POST", f"/api/connector/v1/session-pairings/{pairing_id}/approve",
                                       "human-token", {"code": created["code"],
                                                       "agentProfileId": self.profile["agentProfileId"]})
            self.assertEqual(status, 200)
            self.assertEqual(approved["pairing"]["status"], "approved")
            polled = request("do_GET", f"/api/connector/v1/session-pairings/{pairing_id}", self.token)[1]
            self.assertEqual(polled["pairing"]["agentProfileId"], self.profile["agentProfileId"])
            self.assertNotIn(created["code"], json.dumps(polled))


if __name__ == "__main__":
    unittest.main()
