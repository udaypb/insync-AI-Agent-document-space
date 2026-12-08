import base64
import hashlib
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from datetime import timedelta
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "apps" / "api"))
sys.path.insert(0, str(ROOT / "packages" / "py_shared"))

from connector_auth import ConnectorError, ConnectorService, iso, utc_now
from db import JsonDatabaseAdapter
from insync_shared.demo_documents import DemoDocument
from oauth import OAuthError, OAuthService


class OAuthTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.db = JsonDatabaseAdapter(str(Path(self.tempdir.name) / "oauth.json"))
        self.db.data["workspaces"] = [
            {"workspaceId": "ws-owner", "ownerId": "human-owner", "name": "Owner"},
            {"workspaceId": "ws-other", "ownerId": "other-human", "name": "Other"},
        ]
        self.connector = ConnectorService(self.db)
        self.oauth = OAuthService(
            self.connector,
            base_url="https://api.insync.test",
            resource_url="https://mcp.insync.test/mcp",
            web_url="https://app.insync.test",
        )
        self.verifier = "v" * 64
        self.challenge = base64.urlsafe_b64encode(
            hashlib.sha256(self.verifier.encode()).digest()
        ).rstrip(b"=").decode()
        self.client = self.oauth.register_client({
            "client_name": "Test MCP client",
            "redirect_uris": ["https://client.example/callback"],
        })

    def tearDown(self):
        self.tempdir.cleanup()

    def begin(self, **overrides):
        values = {
            "client_id": self.client["client_id"],
            "redirect_uri": "https://client.example/callback",
            "code_challenge": self.challenge,
            "code_challenge_method": "S256",
            "scope": "documents:list documents:read",
            "state": "state-1",
            "response_type": "code",
            "resource": "https://mcp.insync.test/mcp",
        }
        values.update(overrides)
        return self.oauth.begin_authorize(**values)

    def issue_token(self, scope):
        request_id = self.begin(scope=scope)
        redirect, _ = self.oauth.approve_request(
            request_id, "human-owner", "ws-owner", "approve"
        )
        code = redirect.split("code=", 1)[1].split("&", 1)[0]
        return self.oauth.exchange_code(
            code, self.verifier, self.client["client_id"], "https://client.example/callback"
        )

    def test_registration_requires_https_or_localhost_and_exact_redirect(self):
        with self.assertRaises(OAuthError):
            self.oauth.register_client({"redirect_uris": ["http://evil.example/callback"]})
        with self.assertRaises(OAuthError):
            self.begin(redirect_uri="https://client.example/other")

    def test_authorization_requires_s256_allowed_scopes_and_resource(self):
        for overrides in (
            {"code_challenge_method": "plain"},
            {"scope": "documents:unsupported"},
            {"resource": "https://other.example/mcp"},
            {"response_type": "token"},
        ):
            with self.assertRaises(OAuthError):
                self.begin(**overrides)

    def test_exchange_creates_canonical_workspace_bound_connection(self):
        request_id = self.begin()
        redirect, _ = self.oauth.approve_request(
            request_id, "human-owner", "ws-owner", "approve"
        )
        code = redirect.split("code=", 1)[1].split("&", 1)[0]
        tokens = self.oauth.exchange_code(
            code, self.verifier, self.client["client_id"], "https://client.example/callback"
        )
        connection = self.oauth.validate_access_token(tokens["access_token"])
        self.assertEqual(connection["workspaceId"], "ws-owner")
        self.assertEqual(connection["ownerUserId"], "human-owner")
        self.assertEqual(connection["agentName"], "Test MCP client")
        profiles = self.connector.list_profiles("human-owner", connection["connectionId"])
        self.assertEqual(len(profiles), 1)
        self.assertEqual(profiles[0]["displayName"], "Test MCP client")
        self.assertEqual(self.connector.list_documents(connection, session_id="oauth-session"), [])
        self.assertEqual(self.connector.actor(connection)["humanOwnerUserId"], "human-owner")

    def test_anonymous_or_id_named_client_has_a_friendly_default_persona(self):
        for client_name in (None, "   ", "insync_client_old_machine_id", "insync_conn_old_token"):
            with self.subTest(client_name=client_name):
                self.client = self.oauth.register_client({
                    "client_name": client_name,
                    "redirect_uris": ["https://client.example/callback"],
                })
                self.assertEqual(self.client["client_name"], "MCP client")
                self.assertTrue(self.client["client_id"].startswith("insync_client_"))
                tokens = self.issue_token("documents:list")
                connection = self.oauth.validate_access_token(tokens["access_token"])
                self.assertEqual(connection["agentName"], "MCP client")
                profile = self.connector.verified_profile_for_session(connection, "oauth-session")
                self.assertRegex(profile["displayName"], r"^Default [A-Z][a-z]+$")
                stored = self.connector._get("agent_profile", profile["agentProfileId"])
                self.assertEqual(stored["displayName"], profile["displayName"])

    def test_legacy_client_id_names_are_projected_without_reauthorization(self):
        tokens = self.issue_token("documents:list documents:read")
        connection = self.oauth.validate_access_token(tokens["access_token"])
        connection_id = connection["connectionId"]
        client_id = self.client["client_id"]
        profile_id = self.connector.list_profiles("human-owner", connection_id)[0]["agentProfileId"]
        self.connector._update("oauth_client", client_id, {"clientName": client_id})
        self.connector._update("connection", connection_id, {"agentName": client_id})
        self.connector._update("agent_profile", profile_id, {"displayName": client_id})
        connection = self.oauth.validate_access_token(tokens["access_token"])

        self.assertEqual(self.oauth.client_display_name(client_id), "MCP client")
        public_connection = self.connector.list_connections("human-owner", "ws-owner")[0]
        self.assertEqual(public_connection["clientId"], client_id)
        self.assertEqual(public_connection["agentName"], "MCP client")
        self.assertEqual(self.connector.actor(connection)["agentName"], "MCP client")

        profile = self.connector.verified_profile_for_session(connection, "oauth-session")
        self.assertEqual(profile["agentProfileId"], profile_id)
        self.assertRegex(profile["displayName"], r"^Default [A-Z][a-z]+$")
        self.assertEqual(public_connection["agentProfiles"][0]["displayName"], profile["displayName"])
        actor = self.connector.actor(connection, {"agentProfileId": profile_id})
        self.assertEqual(actor["personaName"], profile["displayName"])
        self.assertEqual(actor["agentId"], profile_id)

        self.connector._audit(
            "connector.test_event", "agent", profile_id,
            connectionId=connection_id, agentProfileId=profile_id,
        )
        event = self.connector._find("connector_audit", eventType="connector.test_event")[0]
        self.assertEqual(event["agentActor"]["displayName"], profile["displayName"])
        self.assertEqual(event["personaName"], profile["displayName"])
        self.assertEqual(self.connector._get("agent_profile", profile_id)["displayName"], client_id)

        self.connector._update("agent_profile", profile_id, {"displayName": profile_id})
        self.assertEqual(
            self.connector.verified_profile_for_session(connection, "oauth-session")["displayName"],
            profile["displayName"],
        )

        for custom_name in ("Research reviewer", "MCP client"):
            custom = self.connector.create_profile("human-owner", connection_id, custom_name)
            self.connector.update_profile("human-owner", custom["agentProfileId"], set_default=True)
            selected = self.connector.verified_profile_for_session(connection, "oauth-session")
            self.assertEqual(selected["displayName"], custom_name)

    def test_narrow_token_cannot_inherit_broader_connection_scopes(self):
        self.db.data["documents"] = [
            DemoDocument("ws-owner", "doc-1", "Launch Plan", "now", "now", "# Launch Plan")
        ]
        broad_scopes = "documents:list documents:read documents:propose_edit"
        broad_tokens = self.issue_token(broad_scopes)
        broad_connection = self.oauth.validate_access_token(broad_tokens["access_token"])
        profile = self.connector.list_profiles("human-owner", broad_connection["connectionId"])[0]
        self.connector.grant_access(
            "human-owner", broad_connection["connectionId"], "document", "doc-1",
            "propose_edit", agent_profile_id=profile["agentProfileId"],
        )
        context = self.connector.connect_document(
            broad_connection, "doc-1",
            {"requestedScopes": ["documents:read", "documents:propose_edit"]},
        )
        self.assertEqual(len(self.connector.list_documents(broad_connection)), 1)
        self.connector.authorize_context(
            broad_connection, context["contextId"], "documents:propose_edit"
        )

        read_tokens = self.issue_token("documents:read")
        read_connection = self.oauth.validate_access_token(read_tokens["access_token"])
        self.assertEqual(read_connection["connectionId"], broad_connection["connectionId"])
        self.assertEqual(read_connection["scopes"], ["documents:read"])
        with self.assertRaises(ConnectorError) as raised:
            self.connector.list_documents(read_connection)
        self.assertEqual(raised.exception.code, "insufficient_connection_scope")
        self.connector.authorize_context(read_connection, context["contextId"], "documents:read")
        with self.assertRaises(ConnectorError) as raised:
            self.connector.authorize_context(
                read_connection, context["contextId"], "documents:propose_edit"
            )
        self.assertEqual(raised.exception.code, "insufficient_document_scope")

        list_tokens = self.issue_token("documents:list")
        list_connection = self.oauth.validate_access_token(list_tokens["access_token"])
        self.assertEqual(list_connection["connectionId"], broad_connection["connectionId"])
        self.assertEqual(list_connection["scopes"], ["documents:list"])
        self.assertEqual(self.connector.list_documents(list_connection)[0]["scopes"], [])
        for required_scope in ("documents:read", "documents:propose_edit"):
            with self.subTest(required_scope=required_scope):
                with self.assertRaises(ConnectorError) as raised:
                    self.connector.authorize_context(
                        list_connection, context["contextId"], required_scope
                    )
                self.assertEqual(raised.exception.code, "insufficient_document_scope")

        refreshed = self.oauth.refresh(list_tokens["refresh_token"])
        refreshed_connection = self.oauth.validate_access_token(refreshed["access_token"])
        self.assertEqual(refreshed["scope"], "documents:list")
        self.assertEqual(refreshed_connection["scopes"], ["documents:list"])
        with self.assertRaises(ConnectorError) as raised:
            self.oauth.validate_access_token(list_tokens["access_token"])
        self.assertEqual(raised.exception.code, "connector_invalid_token")
        self.assertEqual(
            set(self.connector._get("connection", broad_connection["connectionId"])["scopes"]),
            set(broad_scopes.split()),
        )
        self.assertEqual(set(broad_connection["scopes"]), set(broad_scopes.split()))

        self.oauth.revoke(refreshed["access_token"])
        with self.assertRaises(ConnectorError) as raised:
            self.oauth.validate_access_token(refreshed["access_token"])
        self.assertEqual(raised.exception.code, "connector_invalid_token")

    def test_access_token_scopes_are_capped_by_current_connection_scopes(self):
        tokens = self.issue_token("documents:list documents:read")
        connection = self.oauth.validate_access_token(tokens["access_token"])
        self.connector._update(
            "connection", connection["connectionId"], {"scopes": ["documents:read"]}
        )

        narrowed = self.oauth.validate_access_token(tokens["access_token"])
        self.assertEqual(narrowed["scopes"], ["documents:read"])
        self.assertEqual(set(connection["scopes"]), {"documents:list", "documents:read"})

    def test_oauth_access_and_refresh_reject_expired_connection(self):
        tokens = self.issue_token("documents:list documents:read")
        connection = self.oauth.validate_access_token(tokens["access_token"])
        self.connector._update(
            "connection", connection["connectionId"],
            {"expiresAt": iso(utc_now() - timedelta(seconds=1))},
        )

        with self.assertRaises(ConnectorError) as raised:
            self.oauth.validate_access_token(tokens["access_token"])
        self.assertEqual(raised.exception.code, "authorization_expired")
        with self.assertRaises(OAuthError) as raised:
            self.oauth.refresh(tokens["refresh_token"])
        self.assertEqual(raised.exception.error, "invalid_grant")
        self.assertEqual(str(raised.exception), "Connection expired")

    def test_reauthorization_cannot_exceed_existing_connection_scopes(self):
        initial = self.issue_token("documents:list documents:read")
        connection = self.oauth.validate_access_token(initial["access_token"])
        credential_count = len(self.connector._find("oauth_credential"))

        with self.assertRaises(OAuthError) as raised:
            self.issue_token("documents:list documents:read documents:propose_edit")
        self.assertEqual(raised.exception.error, "invalid_scope")
        self.assertEqual(len(self.connector._find("oauth_credential")), credential_count)

        narrower = self.issue_token("documents:read")
        self.assertEqual(narrower["scope"], "documents:read")
        self.assertEqual(
            self.oauth.validate_access_token(narrower["access_token"])["connectionId"],
            connection["connectionId"],
        )

    def test_legacy_connector_token_keeps_connection_scopes(self):
        _, legacy_token = self.connector.create_connection("human-owner", {
            "workspaceId": "ws-owner",
            "provider": "chatgpt",
            "externalSubject": "legacy-user",
            "agentId": "legacy-agent",
            "agentName": "Legacy agent",
            "scopes": ["documents:list", "documents:read"],
        })

        self.assertEqual(
            self.oauth.validate_access_token(legacy_token),
            self.connector.authenticate(legacy_token),
        )

    def test_trailing_slash_resource_is_canonicalized_before_consent(self):
        request_id = self.begin(resource="https://mcp.insync.test/mcp/")
        record = self.connector._get("oauth_request", request_id)
        self.assertEqual(record["resource"], "https://mcp.insync.test/mcp")
        self.assertEqual(
            self.oauth.authorization_redirect(request_id),
            f"https://app.insync.test/oauth/consent?requestId={request_id}",
        )

    def test_approval_rejects_workspace_not_owned_by_human(self):
        request_id = self.begin()
        with self.assertRaises(OAuthError):
            self.oauth.approve_request(request_id, "human-owner", "ws-other", "approve")

    def test_authorization_code_is_single_use_and_pkce_bound(self):
        request_id = self.begin()
        redirect, _ = self.oauth.approve_request(
            request_id, "human-owner", "ws-owner", "approve"
        )
        code = redirect.split("code=", 1)[1].split("&", 1)[0]
        with self.assertRaises(OAuthError):
            self.oauth.exchange_code(
                code, "wrong-verifier", self.client["client_id"], "https://client.example/callback"
            )
        self.oauth.exchange_code(
            code, self.verifier, self.client["client_id"], "https://client.example/callback"
        )
        with self.assertRaises(OAuthError):
            self.oauth.exchange_code(
                code, self.verifier, self.client["client_id"], "https://client.example/callback"
            )


class OAuthTokenHttpTests(unittest.TestCase):
    """Exercise the actual token HTTP endpoint, not just OAuthService methods."""

    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tempdir.cleanup)
        self.db = JsonDatabaseAdapter(str(Path(self.tempdir.name) / "oauth-http.json"))
        self.db.data["workspaces"] = [
            {"workspaceId": "ws-owner", "ownerId": "human-owner", "name": "Owner"},
        ]
        self.connector = ConnectorService(self.db)
        self.oauth = OAuthService(
            self.connector,
            base_url="https://api.insync.test",
            resource_url="https://mcp.insync.test/mcp",
            web_url="https://app.insync.test",
        )
        self.verifier = "v" * 64
        self.challenge = base64.urlsafe_b64encode(
            hashlib.sha256(self.verifier.encode()).digest()
        ).rstrip(b"=").decode()
        self.client_id = self.oauth.register_client({
            "client_name": "HTTP test client",
            "redirect_uris": ["https://client.example/callback"],
        })["client_id"]

        # The server handler resolves oauth_svc from main at request time.
        # Patch only that dependency so other suites' dirty/shared state is untouched.
        with patch.dict(os.environ, {"INSYNC_METADATA_STORE": "local"}):
            import main
        self.oauth_patch = patch.object(main, "oauth_svc", self.oauth)
        self.oauth_patch.start()
        self.addCleanup(self.oauth_patch.stop)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), main.ApiHandler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self._stop_server)
        self.url = f"http://127.0.0.1:{self.server.server_port}/oauth/token"

    def _stop_server(self):
        self.server.shutdown()
        self.thread.join(timeout=2)
        self.server.server_close()

    def authorize_code(self):
        request_id = self.oauth.begin_authorize(
            client_id=self.client_id,
            redirect_uri="https://client.example/callback",
            code_challenge=self.challenge,
            code_challenge_method="S256",
            scope="documents:list documents:read",
            state="state-1",
            response_type="code",
            resource="https://mcp.insync.test/mcp",
        )
        redirect, _ = self.oauth.approve_request(
            request_id, "human-owner", "ws-owner", "approve"
        )
        return urllib.parse.parse_qs(urllib.parse.urlsplit(redirect).query)["code"][0]

    def post_oauth(self, body: bytes, content_type: str, path="/oauth/token"):
        request = urllib.request.Request(
            self.url.replace("/oauth/token", path),
            data=body,
            headers={"Content-Type": content_type},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read()), response.headers
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read()), error.headers

    def post_token(self, body: bytes, content_type: str):
        status, payload, _ = self.post_oauth(body, content_type)
        return status, payload

    def post_form(self, fields):
        return self.post_token(
            urllib.parse.urlencode(fields).encode("ascii"),
            "application/x-www-form-urlencoded; charset=UTF-8",
        )

    def authorization_fields(self, code):
        return {
            "grant_type": "authorization_code",
            "code": code,
            "code_verifier": self.verifier,
            "client_id": self.client_id,
            "redirect_uri": "https://client.example/callback",
        }

    def test_consent_request_uses_a_friendly_client_name_for_legacy_ids(self):
        import main

        self.connector._update("oauth_client", self.client_id, {"clientName": self.client_id})
        request_id = self.oauth.begin_authorize(
            client_id=self.client_id,
            redirect_uri="https://client.example/callback",
            code_challenge=self.challenge,
            code_challenge_method="S256",
            scope="documents:list",
            state=None,
            response_type="code",
            resource="https://mcp.insync.test/mcp",
        )
        url = self.url.replace("/oauth/token", f"/oauth/requests/{request_id}")
        request = urllib.request.Request(url, headers={"Authorization": "Bearer test-session"})
        with patch.object(main, "connector_svc", self.connector):
            with urllib.request.urlopen(request, timeout=5) as response:
                payload = json.loads(response.read())

        self.assertEqual(payload["clientName"], "MCP client")
        self.assertEqual(payload["clientId"], self.client_id)

    def test_form_authorization_code_and_refresh_exchange(self):
        status, tokens = self.post_form(self.authorization_fields(self.authorize_code()))
        self.assertEqual(status, 200)
        self.assertEqual(tokens["token_type"], "Bearer")
        self.assertTrue(tokens["access_token"].startswith("insync_at_"))
        self.assertTrue(tokens["refresh_token"].startswith("insync_rt_"))

        status, refreshed = self.post_form({
            "grant_type": "refresh_token", "refresh_token": tokens["refresh_token"]
        })
        self.assertEqual(status, 200)
        self.assertNotEqual(refreshed["access_token"], tokens["access_token"])
        self.assertNotEqual(refreshed["refresh_token"], tokens["refresh_token"])
        self.assertEqual(refreshed["scope"], tokens["scope"])

        status, error = self.post_form({
            "grant_type": "refresh_token", "refresh_token": tokens["refresh_token"]
        })
        self.assertEqual(status, 400)
        self.assertEqual(error["error"], "invalid_grant")

    def test_form_invalid_code_does_not_consume_valid_code(self):
        code = self.authorize_code()
        status, error = self.post_form(self.authorization_fields("not-a-real-code"))
        self.assertEqual(status, 400)
        self.assertEqual(error["error"], "invalid_grant")
        status, tokens = self.post_form(self.authorization_fields(code))
        self.assertEqual(status, 200)
        self.assertIn("access_token", tokens)
        status, error = self.post_form(self.authorization_fields(code))
        self.assertEqual(status, 400)
        self.assertEqual(error["error"], "invalid_grant")

    def test_form_rejects_malformed_and_duplicate_fields(self):
        code = self.authorize_code()
        valid = urllib.parse.urlencode(self.authorization_fields(code)).encode("ascii")
        cases = {
            "bad_percent_escape": b"grant_type=authorization_code&code=%ZZ",
            "duplicate_grant_type": valid + b"&grant_type=refresh_token",
            "duplicate_code": valid + b"&code=forged",
        }
        for name, body in cases.items():
            with self.subTest(name=name):
                status, error = self.post_token(
                    body, "application/x-www-form-urlencoded"
                )
                self.assertEqual(status, 400)
                self.assertEqual(error["error"], "invalid_request")

        # Parser failures must not spend the single-use authorization code.
        status, tokens = self.post_form(self.authorization_fields(code))
        self.assertEqual(status, 200)
        self.assertIn("access_token", tokens)

    def test_json_authorization_code_and_refresh_remain_compatible(self):
        status, tokens = self.post_token(
            json.dumps(self.authorization_fields(self.authorize_code())).encode(),
            "application/json",
        )
        self.assertEqual(status, 200)
        self.assertIn("access_token", tokens)
        status, refreshed = self.post_token(
            json.dumps({
                "grant_type": "refresh_token", "refresh_token": tokens["refresh_token"]
            }).encode(),
            "application/json",
        )
        self.assertEqual(status, 200)
        self.assertNotEqual(refreshed["refresh_token"], tokens["refresh_token"])

    def test_malformed_json_returns_oauth_error(self):
        status, error = self.post_token(b'{"grant_type":', "application/json")
        self.assertEqual(status, 400)
        self.assertEqual(error["error"], "invalid_request")

        status, error = self.post_token(
            b'{"grant_type":"refresh_token","grant_type":"authorization_code"}',
            "application/json",
        )
        self.assertEqual(status, 400)
        self.assertEqual(error["error"], "invalid_request")

    def test_form_revoke_and_token_response_cache_headers(self):
        status, tokens, headers = self.post_oauth(
            urllib.parse.urlencode(self.authorization_fields(self.authorize_code())).encode(),
            "application/x-www-form-urlencoded",
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertEqual(headers["Pragma"], "no-cache")

        status, result, headers = self.post_oauth(
            urllib.parse.urlencode({"token": tokens["access_token"]}).encode(),
            "application/x-www-form-urlencoded", path="/oauth/revoke",
        )
        self.assertEqual((status, result), (200, {}))
        self.assertEqual(headers["Cache-Control"], "no-store")
        with self.assertRaises(ConnectorError):
            self.oauth.validate_access_token(tokens["access_token"])

    def test_invalid_media_type_values_and_oversize_body_return_json_errors(self):
        cases = [
            (b"grant_type=refresh_token", "text/plain"),
            (b'[]', "application/json"),
            (b'{"grant_type":42}', "application/json"),
            (b"grant_type=refresh_token&extra=" + b"x" * 16384,
             "application/x-www-form-urlencoded"),
            (b"grant_type=", "application/x-www-form-urlencoded"),
        ]
        for body, content_type in cases:
            with self.subTest(content_type=content_type, size=len(body)):
                status, error = self.post_token(body, content_type)
                self.assertEqual(status, 400)
                self.assertEqual(error["error"], "invalid_request")

if __name__ == "__main__":
    unittest.main()
