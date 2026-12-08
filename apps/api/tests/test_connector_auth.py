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

from connector_auth import ConnectorError, ConnectorService, iso, parse_time, utc_now
from db import JsonDatabaseAdapter
from insync_shared.demo_documents import DemoDocument


class ConnectorAuthorizationTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.path = str(Path(self.tempdir.name) / "connector-state.json")
        self.db = JsonDatabaseAdapter(self.path)
        self.db.data["workspaces"] = [
            {"workspaceId": "ws-owner", "ownerId": "human-owner", "name": "Owner workspace"},
            {"workspaceId": "ws-other", "ownerId": "other-human", "name": "Other workspace"},
        ]
        self.db.data["documents"] = [
            DemoDocument("ws-owner", "doc-1", "Launch Plan", "now", "now", "# Launch Plan"),
            DemoDocument("ws-other", "doc-2", "Private", "now", "now", "# Private"),
        ]
        self.service = ConnectorService(self.db)

    def tearDown(self):
        self.tempdir.cleanup()

    def create_connection(self, scopes=None):
        return self.service.create_connection("human-owner", {
            "workspaceId": "ws-owner",
            "provider": "chatgpt",
            "externalSubject": "chatgpt-user-123",
            "agentId": "chatgpt-1",
            "agentName": "ChatGPT",
            "modelName": "gpt-5",
            **({"scopes": scopes} if scopes is not None else {}),
        })

    def approve(self, connection, document_id="doc-1", scopes=None):
        request = self.service.request_access(connection, {
            "documentId": document_id,
            **({"requestedScopes": scopes} if scopes else {}),
        })
        return self.service.decide_access_request("human-owner", request["requestId"], "approved", {})

    def assert_connector_error(self, code, callback):
        with self.assertRaises(ConnectorError) as raised:
            callback()
        self.assertEqual(raised.exception.code, code)

    def test_token_is_hashed_and_authentication_survives_json_reload(self):
        connection, access_token = self.create_connection()
        persisted = json.loads(Path(self.path).read_text(encoding="utf-8"))
        serialized = json.dumps(persisted)

        self.assertNotIn(access_token, serialized)
        reloaded = JsonDatabaseAdapter(self.path)
        authenticated = ConnectorService(reloaded).authenticate(access_token)
        self.assertEqual(authenticated["connectionId"], connection["connectionId"])

    def test_grant_and_context_intersect_persisted_scopes(self):
        _, access_token = self.create_connection([
            "documents:list", "documents:request_access", "documents:read", "documents:comment"
        ])
        connection = self.service.authenticate(access_token)
        _, grant = self.approve(connection, scopes=["documents:read", "documents:comment"])
        context = self.service.connect_document(connection, "doc-1", {
            "requestedScopes": ["documents:read"]
        })

        authorized_context, document = self.service.authorize_context(
            connection, context["contextId"], "documents:read"
        )
        self.assertEqual(document.document_id, "doc-1")
        self.assertEqual(authorized_context["scopes"], ["documents:read"])
        self.assertIsNotNone(grant["expiresAt"])
        self.assert_connector_error(
            "insufficient_document_scope",
            lambda: self.service.authorize_context(connection, context["contextId"], "documents:comment"),
        )

    def test_revoked_grant_invalidates_existing_context(self):
        _, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        _, grant = self.approve(connection)
        context = self.service.connect_document(connection, "doc-1", {})

        self.service.revoke_grant("human-owner", grant["grantId"])

        self.assert_connector_error(
            "document_grant_revoked",
            lambda: self.service.authorize_context(connection, context["contextId"], "documents:read"),
        )
        self.assertEqual(self.service.list_documents(connection), [])

    def test_updating_direct_grant_preserves_added_time_and_grant_id(self):
        connection, _ = self.create_connection()
        grant = self.service.grant_access("human-owner", connection["connectionId"], "document", "doc-1", "read")
        original_created_at = grant["createdAt"]
        updated = self.service.update_grant("human-owner", grant["grantId"], "comment", 3600)

        self.assertEqual(updated["grantId"], grant["grantId"])
        self.assertEqual(updated["createdAt"], original_created_at)
        self.assertEqual(updated["capability"], "comment")
        self.assertIn("updatedAt", updated)
        unchanged_expiry = self.service.update_grant("human-owner", grant["grantId"], "read")
        self.assertEqual(unchanged_expiry["expiresAt"], updated["expiresAt"])
        self.assert_connector_error(
            "grant_owner_required",
            lambda: self.service.update_grant("other-human", grant["grantId"], "edit"),
        )

    def test_owner_cannot_approve_access_to_another_tenant_document(self):
        _, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        self.assert_connector_error(
            "document_not_found",
            lambda: self.service.request_access(connection, {"documentId": "doc-2"}),
        )
        self.assertEqual(self.service.list_access_requests("human-owner"), [])

    def test_connect_hides_foreign_document_existence_before_owner_check(self):
        _, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        before = json.dumps(self.db.data, default=str, sort_keys=True)
        for document_id in ("doc-2", "missing-document"):
            with self.subTest(document_id=document_id):
                with self.assertRaises(ConnectorError) as raised:
                    self.service.connect_document(connection, document_id, {})
                self.assertEqual(raised.exception.status, 404)
                self.assertEqual(raised.exception.code, "document_not_found")
        self.assertEqual(json.dumps(self.db.data, default=str, sort_keys=True), before)

        for workspace_id in (None, ""):
            with self.assertRaises(ConnectorError) as raised:
                self.service.connect_document({**connection, "workspaceId": workspace_id}, "doc-1", {})
            self.assertEqual(raised.exception.status, 404)
            self.assertEqual(raised.exception.code, "document_not_found")
        connection_without_workspace = {k: v for k, v in connection.items() if k != "workspaceId"}
        self.assert_connector_error(
            "document_not_found", lambda: self.service.connect_document(connection_without_workspace, "doc-1", {})
        )

        # A connection in the same workspace still requires the human owner.
        with self.assertRaises(ConnectorError) as raised:
            self.service.connect_document({**connection, "ownerUserId": "other-human"}, "doc-1", {})
        self.assertEqual(raised.exception.status, 403)
        self.assertEqual(raised.exception.code, "document_owner_required")

    def test_connection_scope_cannot_be_escalated_by_request(self):
        _, access_token = self.create_connection([
            "documents:list", "documents:request_access", "documents:read"
        ])
        connection = self.service.authenticate(access_token)

        self.assert_connector_error(
            "connection_scope_exceeded",
            lambda: self.service.request_access(connection, {
                "documentId": "doc-1",
                "requestedScopes": ["documents:read", "documents:comment"],
            }),
        )

    def test_empty_document_scopes_do_not_expand_to_defaults(self):
        self.assert_connector_error(
            "invalid_connection_scopes",
            lambda: self.create_connection([]),
        )
        _, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        self.assert_connector_error(
            "invalid_document_scopes",
            lambda: self.service.request_access(
                connection, {"documentId": "doc-1", "requestedScopes": []}
            ),
        )
        request = self.service.request_access(connection, {"documentId": "doc-1"})
        self.assert_connector_error(
            "invalid_document_scopes",
            lambda: self.service.decide_access_request(
                "human-owner", request["requestId"], "approved", {"scopes": []}
            ),
        )
        self.service.decide_access_request(
            "human-owner", request["requestId"], "approved", {}
        )
        self.assert_connector_error(
            "invalid_document_scopes",
            lambda: self.service.connect_document(
                connection, "doc-1", {"requestedScopes": []}
            ),
        )

    def test_request_access_requires_scope_and_workspace_binding(self):
        _, access_token = self.create_connection(["documents:list", "documents:read"])
        connection = self.service.authenticate(access_token)
        self.assert_connector_error(
            "insufficient_connection_scope",
            lambda: self.service.request_access(connection, {"documentId": "doc-1"}),
        )

        _, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        self.assert_connector_error(
            "document_not_found",
            lambda: self.service.request_access(connection, {"documentId": "doc-2"}),
        )

    def test_document_list_requires_persisted_list_scope(self):
        _, access_token = self.create_connection(["documents:request_access", "documents:read"])
        connection = self.service.authenticate(access_token)
        self.approve(connection, scopes=["documents:read"])

        self.assert_connector_error(
            "insufficient_connection_scope",
            lambda: self.service.list_documents(connection),
        )

    def test_document_list_uses_only_selected_profile_grants(self):
        connection_public, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        default = self.service.list_profiles("human-owner", connection_public["connectionId"])[0]
        self.db.data["documents"].append(
            DemoDocument("ws-owner", "doc-3", "Private to reviewer", "now", "now", "# Review")
        )
        default_grant = self.service.grant_access(
            "human-owner", connection_public["connectionId"], "document", "doc-1", "comment",
            agent_profile_id=default["agentProfileId"],
        )

        # A sole active profile is selected automatically.
        self.assertEqual(self.service.list_documents(connection)[0]["grantId"], default_grant["grantId"])

        reviewer = self.service.create_profile(
            "human-owner", connection_public["connectionId"], "Reviewer"
        )
        reviewer_grant = self.service.grant_access(
            "human-owner", connection_public["connectionId"], "document", "doc-3", "read",
            agent_profile_id=reviewer["agentProfileId"],
        )
        reviewer_shared_grant = self.service.grant_access(
            "human-owner", connection_public["connectionId"], "document", "doc-1", "read",
            agent_profile_id=reviewer["agentProfileId"],
        )

        default_docs = self.service.list_documents(connection, default["agentProfileId"])
        reviewer_docs = self.service.list_documents(connection, reviewer["agentProfileId"])
        self.assertEqual(
            [(doc["documentId"], doc["grantId"], doc["capability"]) for doc in default_docs],
            [("doc-1", default_grant["grantId"], "comment")],
        )
        self.assertEqual(
            {(doc["documentId"], doc["grantId"], doc["capability"]) for doc in reviewer_docs},
            {
                ("doc-1", reviewer_shared_grant["grantId"], "read"),
                ("doc-3", reviewer_grant["grantId"], "read"),
            },
        )

    def test_document_list_requires_selector_with_multiple_active_profiles(self):
        connection_public, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        self.service.create_profile("human-owner", connection_public["connectionId"], "Reviewer")

        self.assert_connector_error(
            "agent_profile_required", lambda: self.service.list_documents(connection)
        )

    def test_document_list_rejects_cross_connection_selector(self):
        _, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        other_connection, _ = self.create_connection()
        other_profile = self.service.list_profiles("human-owner", other_connection["connectionId"])[0]

        self.assert_connector_error(
            "agent_profile_not_found",
            lambda: self.service.list_documents(connection, other_profile["agentProfileId"]),
        )

    def test_document_list_rejects_revoked_profile(self):
        connection_public, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        profile = self.service.list_profiles("human-owner", connection_public["connectionId"])[0]
        self.service.revoke_profile("human-owner", profile["agentProfileId"])

        self.assert_connector_error(
            "agent_profile_revoked",
            lambda: self.service.list_documents(connection, profile["agentProfileId"]),
        )

    def test_document_list_route_forwards_optional_profile_selector(self):
        import main

        _, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        for path, expected_profile_id in (
            ("/api/connector/v1/documents", None),
            ("/api/connector/v1/documents?agentProfileId=prof-selected", "prof-selected"),
        ):
            with self.subTest(path=path):
                responses = []
                handler = SimpleNamespace(
                    path=path,
                    headers={
                        "x-insync-mcp-session-id": "session-one",
                        "x-insync-service-token": "mcp-test-secret",
                    },
                    _get_session_token=lambda: access_token,
                    send_json=lambda status, body: responses.append((status, body)),
                )
                with patch.dict(os.environ, {"MCP_PAIRING_SERVICE_TOKEN": "mcp-test-secret"}), patch.object(
                    main, "_connector_connection_from_bearer", return_value=(connection, None)
                ), patch.object(main.connector_svc, "list_documents", return_value=[]) as list_documents:
                    main.ApiHandler.do_GET(handler)

                list_documents.assert_called_once_with(
                    connection, expected_profile_id, session_id="session-one"
                )
                self.assertEqual(responses, [(200, {"documents": []})])

    def test_document_list_route_requires_mcp_session_header(self):
        import main

        _, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        responses = []
        handler = SimpleNamespace(
            path="/api/connector/v1/documents",
            headers={"x-insync-service-token": "mcp-test-secret"},
            _get_session_token=lambda: access_token,
            send_json=lambda status, body: responses.append((status, body)),
        )
        with patch.dict(os.environ, {"MCP_PAIRING_SERVICE_TOKEN": "mcp-test-secret"}), patch.object(
            main, "_connector_connection_from_bearer", return_value=(connection, None)
        ):
            main.ApiHandler.do_GET(handler)

        self.assertEqual(responses, [(400, {"error": "mcp_session_id_required"})])

    def test_identity_route_uses_trusted_session_persona_without_a_document_grant(self):
        import main

        public, token = self.create_connection()
        self.service._update("connection", public["connectionId"], {"oauthClientId": "registered-client"})
        connection = self.service.authenticate(token)
        default = self.service.list_profiles("human-owner", public["connectionId"])[0]
        other = self.service.create_profile("human-owner", public["connectionId"], "Reviewer")

        def get(headers):
            responses = []
            handler = SimpleNamespace(
                path="/api/connector/v1/identity",
                headers=headers,
                _get_session_token=lambda: token,
                send_json=lambda status, body: responses.append((status, body)),
            )
            with patch.dict(os.environ, {"MCP_PAIRING_SERVICE_TOKEN": "mcp-test-secret"}), patch.object(
                main, "_connector_connection_from_bearer", return_value=(connection, None)
            ), patch.object(main, "connector_svc", self.service):
                main.ApiHandler.do_GET(handler)
            return responses[0]

        trusted = {"x-insync-service-token": "mcp-test-secret", "x-insync-mcp-session-id": "session-one"}
        self.assertEqual(get({"x-insync-mcp-session-id": "session-one"}), (401, {"error": "unauthorized_service"}))
        self.assertEqual(get({"x-insync-service-token": "mcp-test-secret"}), (400, {"error": "mcp_session_id_required"}))
        status, identity = get(trusted)
        self.assertEqual(status, 200)
        self.assertEqual(identity["connection"], {
            "connectionId": public["connectionId"], "clientName": "ChatGPT",
            "workspaceId": "ws-owner", "status": "active",
        })
        self.assertEqual(identity["persona"], {
            "agentProfileId": default["agentProfileId"], "displayName": default["displayName"], "isDefault": True,
        })
        self.assertNotIn("grant", json.dumps(identity).lower())
        self.assertNotIn("scopes", json.dumps(identity).lower())
        self.assertNotIn("ownerUserId", json.dumps(identity))

        self.service._update("agent_profile", default["agentProfileId"], {"isDefault": False})
        self.service._update("agent_profile", other["agentProfileId"], {"isDefault": True})
        status, changed_default = get(trusted)
        self.assertEqual(status, 200)
        self.assertEqual(changed_default["persona"]["agentProfileId"], other["agentProfileId"])
        self.service._update("agent_profile", other["agentProfileId"], {"isDefault": False})
        self.service._update("agent_profile", default["agentProfileId"], {"isDefault": True})

        self.pair(connection, "session-one", other["agentProfileId"])
        status, paired = get(trusted)
        self.assertEqual(status, 200)
        self.assertEqual(paired["persona"]["agentProfileId"], other["agentProfileId"])
        self.assertFalse(paired["persona"]["isDefault"])

    def test_access_request_status_route_requires_service_and_pairing(self):
        import main

        public, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        profile = self.service.list_profiles("human-owner", public["connectionId"])[0]
        access_request = self.service.request_access(connection, {"documentId": "doc-1"})

        def get(extra_headers):
            responses = []
            handler = SimpleNamespace(
                path=f"/api/connector/v1/access-requests/{access_request['requestId']}",
                headers=extra_headers,
                _get_session_token=lambda: access_token,
                send_json=lambda status, body: responses.append((status, body)),
            )
            with patch.dict(os.environ, {"MCP_PAIRING_SERVICE_TOKEN": "mcp-test-secret"}), patch.object(
                main, "_connector_connection_from_bearer", return_value=(connection, None)
            ), patch.object(main, "connector_svc", self.service):
                main.ApiHandler.do_GET(handler)
            return responses[0]

        self.assertEqual(get({"x-insync-mcp-session-id": "session-one"}),
                         (401, {"error": "unauthorized_service"}))
        trusted_headers = {
            "x-insync-service-token": "mcp-test-secret",
            "x-insync-mcp-session-id": "session-one",
        }
        self.assertEqual(get(trusted_headers), (403, {"error": "session_not_paired"}))
        self.pair(connection, "session-one", profile["agentProfileId"])
        status, payload = get(trusted_headers)
        self.assertEqual(status, 200)
        self.assertEqual(payload["accessRequest"]["requestId"], access_request["requestId"])

    def test_connection_revocation_invalidates_bearer_token(self):
        connection, access_token = self.create_connection()
        authenticated = self.service.authenticate(access_token)
        _, grant = self.approve(authenticated)
        self.service.revoke_connection("human-owner", connection["connectionId"])

        self.assert_connector_error(
            "connection_revoked", lambda: self.service.authenticate(access_token)
        )
        self.assertEqual(self.service._get("grant", grant["grantId"])["status"], "revoked")

    def test_connection_gets_default_agent_profile(self):
        connection, _ = self.create_connection()
        profiles = self.service.list_profiles("human-owner", connection["connectionId"])

        self.assertEqual(len(profiles), 1)
        self.assertEqual(profiles[0]["connectionId"], connection["connectionId"])
        self.assertEqual(profiles[0]["displayName"], "ChatGPT")
        self.assertTrue(profiles[0]["isDefault"])

    def test_direct_grant_is_bound_to_agent_profile_and_actor_uses_profile(self):
        connection_public, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        profile = self.service.list_profiles("human-owner", connection_public["connectionId"])[0]
        grant = self.service.grant_access(
            "human-owner",
            connection_public["connectionId"],
            "document",
            "doc-1",
            "comment",
            agent_profile_id=profile["agentProfileId"],
        )

        context = self.service.connect_document(
            connection,
            "doc-1",
            {
                "agentProfileId": profile["agentProfileId"],
                "requestedScopes": ["documents:read", "documents:comment"],
            },
        )
        actor = self.service.actor(connection, context)

        self.assertEqual(grant["agentProfileId"], profile["agentProfileId"])
        self.assertEqual(context["agentProfileId"], profile["agentProfileId"])
        self.assertEqual(actor["agentId"], profile["agentProfileId"])
        self.assertEqual(actor["displayName"], "ChatGPT")
        self.assertEqual(actor["connectionId"], connection["connectionId"])
        self.assertEqual(actor["connectionCreatedAt"], connection["createdAt"])
        self.assertEqual(actor["agentProfileId"], profile["agentProfileId"])
        self.assertEqual(actor["personaName"], "ChatGPT")

    def test_profile_from_another_connection_cannot_receive_grant(self):
        connection_a, _ = self.create_connection()
        connection_b, _ = self.create_connection()
        profile_b = self.service.list_profiles("human-owner", connection_b["connectionId"])[0]

        self.assert_connector_error(
            "agent_profile_not_found",
            lambda: self.service.grant_access(
                "human-owner",
                connection_a["connectionId"],
                "document",
                "doc-1",
                "read",
                agent_profile_id=profile_b["agentProfileId"],
            ),
        )

    def test_multiple_profiles_require_explicit_profile_for_connect(self):
        connection_public, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        custom = self.service.create_profile(
            "human-owner",
            connection_public["connectionId"],
            "Launch Plan Reviewer",
            "Reviews launch documents.",
        )
        self.service.grant_access(
            "human-owner",
            connection_public["connectionId"],
            "document",
            "doc-1",
            "read",
            agent_profile_id=custom["agentProfileId"],
        )

        self.assert_connector_error(
            "agent_profile_required",
            lambda: self.service.connect_document(connection, "doc-1", {}),
        )
        context = self.service.connect_document(
            connection,
            "doc-1",
            {"agentProfileId": custom["agentProfileId"]},
        )
        self.assertEqual(context["agentName"], "Launch Plan Reviewer")

    def test_revoked_profile_invalidates_profile_bound_context(self):
        connection_public, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        profile = self.service.list_profiles("human-owner", connection_public["connectionId"])[0]
        self.service.grant_access(
            "human-owner",
            connection_public["connectionId"],
            "document",
            "doc-1",
            "read",
            agent_profile_id=profile["agentProfileId"],
        )
        context = self.service.connect_document(
            connection,
            "doc-1",
            {"agentProfileId": profile["agentProfileId"]},
        )

        self.service.revoke_profile("human-owner", profile["agentProfileId"])

        self.assert_connector_error(
            "agent_profile_revoked",
            lambda: self.service.authorize_context(connection, context["contextId"], "documents:read"),
        )

    def test_update_profile_renames_and_redescribes(self):
        connection_public, _access_token = self.create_connection()
        profile = self.service.create_profile(
            "human-owner",
            connection_public["connectionId"],
            "Launch Plan Reviewer",
            "Reviews launch documents.",
        )

        updated = self.service.update_profile(
            "human-owner",
            profile["agentProfileId"],
            display_name="Launch Reviewer",
            description="Reviews and comments on launch docs.",
        )

        self.assertEqual(updated["displayName"], "Launch Reviewer")
        self.assertEqual(updated["description"], "Reviews and comments on launch docs.")

    def test_update_profile_set_default_activates_and_demotes_previous_default(self):
        connection_public, _access_token = self.create_connection()
        original_default = self.service.list_profiles("human-owner", connection_public["connectionId"])[0]
        self.assertTrue(original_default["isDefault"])

        other = self.service.create_profile(
            "human-owner",
            connection_public["connectionId"],
            "Launch Plan Reviewer",
        )
        self.assertFalse(other["isDefault"])

        activated = self.service.update_profile(
            "human-owner",
            other["agentProfileId"],
            set_default=True,
        )
        self.assertTrue(activated["isDefault"])

        profiles = {p["agentProfileId"]: p for p in self.service.list_profiles("human-owner", connection_public["connectionId"])}
        self.assertTrue(profiles[other["agentProfileId"]]["isDefault"])
        self.assertFalse(profiles[original_default["agentProfileId"]]["isDefault"])

    def test_update_profile_requires_owner(self):
        connection_public, _access_token = self.create_connection()
        profile = self.service.create_profile(
            "human-owner",
            connection_public["connectionId"],
            "Launch Plan Reviewer",
        )

        self.assert_connector_error(
            "agent_profile_owner_required",
            lambda: self.service.update_profile(
                "someone-else",
                profile["agentProfileId"],
                display_name="Hijacked",
            ),
        )

    def test_update_profile_rejects_revoked(self):
        connection_public, _access_token = self.create_connection()
        profile = self.service.create_profile(
            "human-owner",
            connection_public["connectionId"],
            "Launch Plan Reviewer",
        )
        self.service.revoke_profile("human-owner", profile["agentProfileId"])

        self.assert_connector_error(
            "agent_profile_revoked",
            lambda: self.service.update_profile(
                "human-owner",
                profile["agentProfileId"],
                display_name="Renamed",
            ),
        )

    def test_invalid_and_expired_tokens_fail_closed(self):
        self.assert_connector_error(
            "connector_invalid_token", lambda: self.service.authenticate("not-a-real-token")
        )
        connection, access_token = self.create_connection()
        self.service._update("connection", connection["connectionId"], {
            "expiresAt": iso(utc_now() - timedelta(seconds=1)),
        })
        self.assert_connector_error(
            "authorization_expired", lambda: self.service.authenticate(access_token)
        )

    def test_document_context_requires_grant_and_cannot_cross_connections(self):
        _, token_a = self.create_connection()
        _, token_b = self.create_connection()
        connection_a = self.service.authenticate(token_a)
        connection_b = self.service.authenticate(token_b)

        self.assert_connector_error(
            "document_access_required",
            lambda: self.service.connect_document(connection_a, "doc-1", {}),
        )
        self.approve(connection_a)
        context_a = self.service.connect_document(connection_a, "doc-1", {})
        self.assert_connector_error(
            "document_context_not_found",
            lambda: self.service.authorize_context(
                connection_b, context_a["contextId"], "documents:read"
            ),
        )

    def test_expired_grant_invalidates_existing_context(self):
        _, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        _, grant = self.approve(connection)
        context = self.service.connect_document(connection, "doc-1", {})
        self.service._update("grant", grant["grantId"], {
            "expiresAt": iso(utc_now() - timedelta(seconds=1)),
        })

        self.assert_connector_error(
            "authorization_expired",
            lambda: self.service.authorize_context(
                connection, context["contextId"], "documents:read"
            ),
        )

    def test_grant_defaults_to_eight_hours_and_rejects_more_than_twenty_four(self):
        _, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        request = self.service.request_access(connection, {"documentId": "doc-1"})
        before = utc_now()
        _, grant = self.service.decide_access_request(
            "human-owner", request["requestId"], "approved", {}
        )
        expiry = parse_time(grant["expiresAt"])
        self.assertGreaterEqual(expiry, before + timedelta(hours=7, minutes=59))
        self.assertLessEqual(expiry, before + timedelta(hours=8, minutes=1))

        request = self.service.request_access(connection, {"documentId": "doc-1"})
        self.assert_connector_error(
            "grant_expiry_exceeds_maximum",
            lambda: self.service.decide_access_request(
                "human-owner",
                request["requestId"],
                "approved",
                {"expiresAt": iso(utc_now() + timedelta(hours=25))},
            ),
        )
        self.assertEqual(
            self.service._get("access_request", request["requestId"])["status"],
            "pending",
        )

    def test_access_request_expires_after_ten_minutes(self):
        _, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        request = self.service.request_access(connection, {"documentId": "doc-1"})
        self.service._update("access_request", request["requestId"], {
            "expiresAt": iso(utc_now() - timedelta(seconds=1)),
        })

        self.assert_connector_error(
            "access_request_expired",
            lambda: self.service.decide_access_request(
                "human-owner", request["requestId"], "approved", {}
            ),
        )
        self.assertEqual(
            self.service._get("access_request", request["requestId"])["status"],
            "expired",
        )

    def test_grant_does_not_survive_document_move_to_another_owner(self):
        _, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        self.approve(connection)
        context = self.service.connect_document(connection, "doc-1", {})
        self.db.move_document("ws-owner", "doc-1", "ws-other", None)

        self.assertEqual(self.service.list_documents(connection), [])
        self.assert_connector_error(
            "document_owner_required",
            lambda: self.service.authorize_context(
                connection, context["contextId"], "documents:read"
            ),
        )

    def test_audit_records_distinguish_agent_request_from_human_decision(self):
        _, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        request = self.service.request_access(connection, {"documentId": "doc-1"})
        self.service.decide_access_request(
            "human-owner", request["requestId"], "approved", {}
        )
        events = self.service._find("connector_audit")
        requested = next(
            event for event in events if event["eventType"] == "connector.access_requested"
        )
        approved = next(
            event for event in events if event["eventType"] == "connector.access_approved"
        )
        profile = self.service.list_profiles("human-owner", connection["connectionId"])[0]

        self.assertEqual((requested["actorType"], requested["actorId"]), ("agent", profile["agentProfileId"]))
        self.assertEqual((approved["actorType"], approved["actorId"]), ("human", "human-owner"))
        self.assertEqual(requested["connectionId"], connection["connectionId"])
        self.assertEqual(requested["agentProfileId"], profile["agentProfileId"])
        self.assertEqual(requested["agentActor"]["connectionId"], connection["connectionId"])
        self.assertEqual(requested["agentActor"]["connectionCreatedAt"], connection["createdAt"])
        self.assertEqual(requested["agentActor"]["agentProfileId"], profile["agentProfileId"])
        self.assertEqual(requested["agentActor"]["personaName"], profile["displayName"])
        self.assertEqual(approved["agentActor"]["agentProfileId"], profile["agentProfileId"])
        self.assertEqual(approved["documentId"], "doc-1")

        self.service._update("agent_profile", profile["agentProfileId"], {"displayName": "Renamed later"})
        self.assertEqual(requested["agentActor"]["personaName"], profile["displayName"])

    def test_raw_connector_websocket_cannot_use_another_personas_grant(self):
        import main

        public, token = self.create_connection()
        connection = self.service.authenticate(token)
        other = self.service.create_profile("human-owner", public["connectionId"], "Other persona")
        self.service.grant_access("human-owner", public["connectionId"], "document", "doc-1", "edit", agent_profile_id=other["agentProfileId"])
        responses = []
        handler = SimpleNamespace(
            path="/internal/validate-token?documentId=doc-1", headers={},
            _get_session_token=lambda: token,
            send_json=lambda status, body: responses.append((status, body)),
        )
        with patch.object(main, "_connector_connection_from_bearer", return_value=(connection, None)):
            main.ApiHandler.do_GET(handler)
        self.assertEqual(responses, [(403, {"error": "session_profile_required"})])

    def test_sync_edit_snapshot_preserves_authorized_agent_provenance(self):
        import main

        actor = main._actor_snapshot_for_edit({
            "actorType": "agent", "actorId": "prof-123", "displayName": "Research persona",
            "actor": {
                "actorType": "agent", "agentId": "prof-123", "displayName": "Research persona",
                "connectionId": "conn-456", "connectionCreatedAt": "2026-11-01T10:00:00Z",
                "agentProfileId": "prof-123", "personaName": "Research persona", "integrationType": "connector",
            },
        })
        self.assertEqual(actor["connectionId"], "conn-456")
        self.assertEqual(actor["agentProfileId"], "prof-123")
        self.assertEqual(actor["personaName"], "Research persona")
        self.assertEqual(actor["connectionCreatedAt"], "2026-11-01T10:00:00Z")

    def test_direct_grant_requires_connection_owner_and_matching_workspace(self):
        connection, _ = self.create_connection()
        self.assert_connector_error(
            "connection_owner_required",
            lambda: self.service.grant_access(
                "attacker", connection["connectionId"], "document", "doc-1", "edit"
            ),
        )
        self.assert_connector_error(
            "grant_node_not_found",
            lambda: self.service.grant_access(
                "human-owner", connection["connectionId"], "document", "doc-2", "read"
            ),
        )
        self.assert_connector_error(
            "invalid_grant_duration",
            lambda: self.service.grant_access(
                "human-owner",
                connection["connectionId"],
                "document",
                "doc-1",
                "read",
                expires_in_seconds=25 * 3600,
            ),
        )

    def test_workspace_grant_authorizes_list_connect_and_revocation(self):
        connection_public, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        grant = self.service.grant_access(
            "human-owner",
            connection_public["connectionId"],
            "workspace",
            "ws-owner",
            "comment",
        )
        documents = self.service.list_documents(connection)
        self.assertEqual([document["documentId"] for document in documents], ["doc-1"])
        self.assertEqual(documents[0]["capability"], "comment")
        context = self.service.connect_document(
            connection,
            "doc-1",
            {"requestedScopes": ["documents:read", "documents:comment"]},
        )
        self.service.authorize_context(connection, context["contextId"], "documents:comment")
        self.service.revoke_grant("human-owner", grant["grantId"])
        self.assert_connector_error(
            "document_grant_revoked",
            lambda: self.service.authorize_context(
                connection, context["contextId"], "documents:read"
            ),
        )

    def test_sync_capability_check_requires_covering_grant(self):
        connection_public, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        document = self.db.get_document_by_id("doc-1")

        self.assert_connector_error(
            "insufficient_document_capability",
            lambda: self.service.require_capability(
                connection,
                document.workspace_id,
                document.folder_id,
                document.document_id,
                "read",
            ),
        )

        self.service.grant_access(
            "human-owner",
            connection_public["connectionId"],
            "workspace",
            "ws-owner",
            "comment",
        )

        self.assertEqual(
            self.service.require_capability(
                connection,
                document.workspace_id,
                document.folder_id,
                document.document_id,
                "read",
            ),
            "comment",
        )
        self.assert_connector_error(
            "insufficient_document_capability",
            lambda: self.service.require_capability(
                connection,
                document.workspace_id,
                document.folder_id,
                document.document_id,
                "edit",
            ),
        )

    def test_connections_list_is_owner_and_workspace_scoped(self):
        first, _ = self.create_connection()
        other, _ = self.service.create_connection("other-human", {
            "workspaceId": "ws-other",
            "provider": "test",
            "externalSubject": "other",
            "agentId": "other-agent",
            "agentName": "Other Agent",
        })
        self.assertEqual(
            [connection["connectionId"] for connection in self.service.list_connections("human-owner", "ws-owner")],
            [first["connectionId"]],
        )
        self.assertNotIn(
            other["connectionId"],
            [connection["connectionId"] for connection in self.service.list_connections("human-owner")],
        )

    def pair(self, connection, session_id, agent_profile_id):
        pairing, code = self.service.create_session_pairing(connection, session_id)
        return self.service.approve_session_pairing(
            "human-owner", pairing["pairingId"], code, agent_profile_id
        )

    def test_document_tool_actions_require_a_paired_session(self):
        connection_public, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        profile = self.service.list_profiles("human-owner", connection_public["connectionId"])[0]
        self.service.grant_access(
            "human-owner", connection_public["connectionId"], "document", "doc-1", "read",
            agent_profile_id=profile["agentProfileId"],
        )

        self.assert_connector_error(
            "session_not_paired",
            lambda: self.service.list_documents(connection, session_id="session-unpaired"),
        )
        self.assert_connector_error(
            "session_not_paired",
            lambda: self.service.request_access(connection, {"documentId": "doc-1"}, session_id="session-unpaired"),
        )
        self.assert_connector_error(
            "session_not_paired",
            lambda: self.service.connect_document(connection, "doc-1", {}, session_id="session-unpaired"),
        )
        # A session id with no pairing record at all behaves identically.
        self.assert_connector_error(
            "session_not_paired",
            lambda: self.service.connect_document(connection, "doc-1", {}, session_id=""),
        )

    def test_oauth_session_uses_default_persona_without_pairing_code(self):
        public, token = self.create_connection()
        self.service._update("connection", public["connectionId"], {"oauthClientId": "registered-client"})
        connection = self.service.authenticate(token)
        default = self.service.list_profiles("human-owner", public["connectionId"])[0]
        other = self.service.create_profile("human-owner", public["connectionId"], "Other persona")

        # Authentication creates the collaborator, but no document grant.
        self.assertEqual(self.service.list_documents(connection, session_id="oauth-session"), [])
        self.assert_connector_error(
            "document_access_required",
            lambda: self.service.connect_document(connection, "doc-1", {}, session_id="oauth-session"),
        )
        self.assert_connector_error(
            "session_profile_mismatch",
            lambda: self.service.list_documents(connection, other["agentProfileId"], session_id="oauth-session"),
        )
        self.assertEqual(self.service._find("session_pairing", connectionId=public["connectionId"], sessionId="oauth-session"), [])

        self.service.grant_access(
            "human-owner", public["connectionId"], "document", "doc-1", "read",
            agent_profile_id=default["agentProfileId"],
        )
        context = self.service.connect_document(connection, "doc-1", {}, session_id="oauth-session")
        self.service.authorize_context(connection, context["contextId"], "documents:read", session_id="oauth-session")
        self.assert_connector_error(
            "document_context_session_mismatch",
            lambda: self.service.authorize_context(connection, context["contextId"], "documents:read", session_id="other-session"),
        )

        # A later default change invalidates contexts minted for the old actor.
        self.service._update("agent_profile", default["agentProfileId"], {"isDefault": False})
        self.service._update("agent_profile", other["agentProfileId"], {"isDefault": True})
        self.assert_connector_error(
            "session_profile_mismatch",
            lambda: self.service.authorize_context(connection, context["contextId"], "documents:read", session_id="oauth-session"),
        )
        self.assertEqual(self.service.list_documents(connection, session_id="oauth-session"), [])

    def test_pending_old_pairing_does_not_block_oauth_default(self):
        public, token = self.create_connection()
        self.service._update("connection", public["connectionId"], {"oauthClientId": "registered-client"})
        connection = self.service.authenticate(token)
        default = self.service.list_profiles("human-owner", public["connectionId"])[0]
        other = self.service.create_profile("human-owner", public["connectionId"], "Other persona")
        self.service.grant_access("human-owner", public["connectionId"], "document", "doc-1", "read", agent_profile_id=default["agentProfileId"])
        pairing, code = self.service.create_session_pairing(connection, "oauth-session")
        self.assertEqual(pairing["status"], "pending")
        context = self.service.connect_document(connection, "doc-1", {}, session_id="oauth-session")
        self.assertEqual(len(self.service.list_documents(connection, session_id="oauth-session")), 1)
        self.service.approve_session_pairing("human-owner", pairing["pairingId"], code, other["agentProfileId"])
        self.assert_connector_error(
            "session_profile_mismatch",
            lambda: self.service.authorize_context(connection, context["contextId"], "documents:read", session_id="oauth-session"),
        )
        self.service._update("session_pairing", pairing["pairingId"], {"status": "revoked"})
        self.assert_connector_error(
            "session_not_paired",
            lambda: self.service.list_documents(connection, session_id="oauth-session"),
        )

    def test_session_persona_is_derived_from_pairing_not_from_the_tool_argument(self):
        connection_public, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        default = self.service.list_profiles("human-owner", connection_public["connectionId"])[0]
        reviewer = self.service.create_profile("human-owner", connection_public["connectionId"], "Reviewer")
        self.service.grant_access(
            "human-owner", connection_public["connectionId"], "document", "doc-1", "comment",
            agent_profile_id=default["agentProfileId"],
        )
        reviewer_grant = self.service.grant_access(
            "human-owner", connection_public["connectionId"], "document", "doc-1", "read",
            agent_profile_id=reviewer["agentProfileId"],
        )
        self.pair(connection, "session-reviewer", reviewer["agentProfileId"])

        # Even though "default" is a valid profile on this connection, the
        # session is bound to "reviewer" — the argument cannot switch it.
        self.assert_connector_error(
            "session_profile_mismatch",
            lambda: self.service.connect_document(
                connection, "doc-1", {"agentProfileId": default["agentProfileId"]}, session_id="session-reviewer"
            ),
        )
        context = self.service.connect_document(connection, "doc-1", {}, session_id="session-reviewer")
        self.assertEqual(context["agentProfileId"], reviewer["agentProfileId"])
        self.assertEqual(context["grantId"], reviewer_grant["grantId"])
        actor = self.service.actor(connection, context)
        self.assertEqual(actor["agentId"], reviewer["agentProfileId"])

    def test_two_sessions_on_one_connection_cannot_impersonate_each_other(self):
        connection_public, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        persona_a = self.service.list_profiles("human-owner", connection_public["connectionId"])[0]
        persona_b = self.service.create_profile("human-owner", connection_public["connectionId"], "Persona B")
        self.db.data["documents"].append(
            DemoDocument("ws-owner", "doc-3", "B-only document", "now", "now", "# B")
        )
        grant_a = self.service.grant_access(
            "human-owner", connection_public["connectionId"], "document", "doc-1", "comment",
            agent_profile_id=persona_a["agentProfileId"],
        )
        grant_b = self.service.grant_access(
            "human-owner", connection_public["connectionId"], "document", "doc-3", "comment",
            agent_profile_id=persona_b["agentProfileId"],
        )
        self.pair(connection, "session-a", persona_a["agentProfileId"])
        self.pair(connection, "session-b", persona_b["agentProfileId"])

        docs_a = self.service.list_documents(connection, session_id="session-a")
        docs_b = self.service.list_documents(connection, session_id="session-b")
        self.assertEqual([doc["grantId"] for doc in docs_a], [grant_a["grantId"]])
        self.assertEqual([doc["grantId"] for doc in docs_b], [grant_b["grantId"]])

        # Session A cannot reach B's document, and vice versa, with the same
        # shared connection bearer — only the session binding decides identity.
        self.assert_connector_error(
            "document_access_required",
            lambda: self.service.connect_document(connection, "doc-3", {}, session_id="session-a"),
        )
        self.assert_connector_error(
            "document_access_required",
            lambda: self.service.connect_document(connection, "doc-1", {}, session_id="session-b"),
        )
        context_a = self.service.connect_document(connection, "doc-1", {}, session_id="session-a")
        context_b = self.service.connect_document(connection, "doc-3", {}, session_id="session-b")
        self.assertNotEqual(context_a["contextId"], context_b["contextId"])
        self.assertEqual(context_a["agentProfileId"], persona_a["agentProfileId"])
        self.assertEqual(context_b["agentProfileId"], persona_b["agentProfileId"])

    def test_document_context_cannot_be_replayed_by_another_session(self):
        connection_public, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        profile = self.service.list_profiles("human-owner", connection_public["connectionId"])[0]
        self.service.grant_access(
            "human-owner", connection_public["connectionId"], "document", "doc-1", "read",
            agent_profile_id=profile["agentProfileId"],
        )
        self.pair(connection, "session-a", profile["agentProfileId"])
        self.pair(connection, "session-b", profile["agentProfileId"])
        context = self.service.connect_document(connection, "doc-1", {}, session_id="session-a")

        self.assertNotIn("mcpSessionId", context)
        self.service.authorize_context(
            connection, context["contextId"], "documents:read", session_id="session-a"
        )
        self.assert_connector_error(
            "document_context_session_mismatch",
            lambda: self.service.authorize_context(
                connection, context["contextId"], "documents:read", session_id="session-b"
            ),
        )
        self.assert_connector_error(
            "document_context_session_mismatch",
            lambda: self.service.authorize_context(
                connection, context["contextId"], "documents:read"
            ),
        )

        pairing = self.service._find(
            "session_pairing", connectionId=connection["connectionId"], sessionId="session-a"
        )[0]
        self.service._update("session_pairing", pairing["pairingId"], {"status": "revoked"})
        self.assert_connector_error(
            "session_not_paired",
            lambda: self.service.authorize_context(
                connection, context["contextId"], "documents:read", session_id="session-a"
            ),
        )

    def test_revoking_profile_invalidates_its_live_paired_session(self):
        connection_public, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)
        profile = self.service.list_profiles("human-owner", connection_public["connectionId"])[0]
        self.service.grant_access(
            "human-owner", connection_public["connectionId"], "document", "doc-1", "read",
            agent_profile_id=profile["agentProfileId"],
        )
        self.pair(connection, "session-one", profile["agentProfileId"])
        self.service.list_documents(connection, session_id="session-one")

        self.service.revoke_profile("human-owner", profile["agentProfileId"])

        self.assert_connector_error(
            "agent_profile_revoked",
            lambda: self.service.list_documents(connection, session_id="session-one"),
        )

    def test_http_document_tool_routes_require_mcp_session_id(self):
        import main

        connection_public, access_token = self.create_connection()
        connection = self.service.authenticate(access_token)

        def post(path, body, extra_headers=None):
            responses = []
            encoded = json.dumps(body).encode()
            handler = SimpleNamespace(
                path=path,
                headers={"Content-Length": str(len(encoded)), **(extra_headers or {})},
                rfile=io.BytesIO(encoded),
                _get_session_token=lambda: access_token,
                send_json=lambda status, b: responses.append((status, b)),
            )
            with patch.dict(os.environ, {"MCP_PAIRING_SERVICE_TOKEN": "mcp-test-secret"}), patch.object(
                main, "_connector_connection_from_bearer", return_value=(connection, None)
            ):
                main.ApiHandler.do_POST(handler)
            return responses[0]

        self.assertEqual(
            post("/api/connector/v1/access-requests", {"documentId": "doc-1"}),
            (401, {"error": "unauthorized_service"}),
        )
        self.assertEqual(
            post("/api/connector/v1/access-requests", {"documentId": "doc-1"}, {
                "x-insync-mcp-session-id": "forged-session",
            }),
            (401, {"error": "unauthorized_service"}),
        )
        self.assertEqual(
            post("/api/connector/v1/access-requests", {"documentId": "doc-1"}, {
                "x-insync-service-token": "mcp-test-secret",
            }),
            (400, {"error": "mcp_session_id_required"}),
        )
        self.assertEqual(
            post("/api/connector/v1/documents/doc-1/connect", {}, {
                "x-insync-service-token": "mcp-test-secret",
            }),
            (400, {"error": "mcp_session_id_required"}),
        )


if __name__ == "__main__":
    unittest.main()
