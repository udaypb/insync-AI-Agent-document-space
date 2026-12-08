import hashlib
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
from pathlib import Path


ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "apps" / "api"))
sys.path.insert(0, str(ROOT / "packages" / "py_shared"))


class DemoSessionApiTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.old_env = dict(os.environ)
        os.environ.update({
            "AUTH_PROVIDER": "auth0",
            "AUTH0_DOMAIN": "example.auth0.com",
            "AUTH0_AUDIENCE": "https://api.example.test",
            "ENVIRONMENT": "production",
            "INSYNC_ENABLE_DEMO_AUTH": "true",  # Legacy flag must not authorize forged production identities.
            "INSYNC_METADATA_STORE": "local",
            "INSYNC_METADATA_FILE": str(Path(self.tempdir.name) / "metadata.json"),
        })
        import main
        from auth import AuthService
        from db import JsonDatabaseAdapter

        self.main = main
        self.db = JsonDatabaseAdapter(os.environ["INSYNC_METADATA_FILE"])
        main.db = self.db
        main.auth_svc = AuthService(self.db)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), main.ApiHandler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base_url = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self):
        self.server.shutdown()
        self.thread.join(timeout=2)
        self.server.server_close()
        os.environ.clear()
        os.environ.update(self.old_env)
        self.tempdir.cleanup()

    def request(self, method, path, token=None, body=None, include_headers=False):
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        request = urllib.request.Request(
            f"{self.base_url}{path}",
            data=json.dumps(body).encode() if body is not None else (b"" if method == "POST" else None),
            headers=headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                result = response.status, json.loads(response.read())
                return (*result, response.headers) if include_headers else result
        except urllib.error.HTTPError as error:
            result = error.code, json.loads(error.read())
            return (*result, error.headers) if include_headers else result

    def issue(self):
        status, payload, headers = self.request("POST", "/api/auth/demo-session", include_headers=True)
        self.assertEqual(status, 201)
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        self.assertEqual(set(payload), {"token"})
        return payload["token"]

    def test_registered_human_search_requires_session_and_returns_public_fields(self):
        token = self.issue()
        own_id = self.request("GET", "/api/auth/me", token)[1]["user"]["userId"]
        self.db.upsert_user({"userId": "usr-maya", "displayName": "Maya Chen", "primaryEmail": "maya@example.com", "status": "active", "providerSubject": "secret"})
        self.db.upsert_user({"userId": "usr-disabled", "displayName": "Maya Disabled", "primaryEmail": "disabled@example.com", "status": "disabled"})
        self.assertEqual(self.request("GET", "/api/users/search?q=maya")[0], 401)
        self.assertEqual(self.request("GET", "/api/users/search?q=maya", "doclink:read:doc")[0], 401)
        self.assertEqual(self.request("GET", "/api/users/search?q=m", token), (200, {"users": []}))
        status, result = self.request("GET", "/api/users/search?q=maya", token)
        self.assertEqual(status, 200)
        self.assertEqual(result["users"], [{"userId": "usr-maya", "displayName": "Maya Chen", "email": "maya@example.com"}])
        self.assertNotEqual(result["users"][0]["userId"], own_id)

    def test_issued_session_is_hashed_persistent_and_can_create_workspace(self):
        token = self.issue()
        self.assertTrue(token.startswith("insync_demo_"))
        self.assertGreaterEqual(len(token), 50)
        token_hash = hashlib.sha256(token.encode()).hexdigest()
        record = self.db.get_connector_record(f"DEMO_SESSION#{token_hash}", "METADATA")
        self.assertEqual(record["tokenHash"], token_hash)
        self.assertNotIn(token, json.dumps(self.db.data))
        self.assertEqual(record["recordType"], "demo_session")
        self.assertNotEqual(record["subject"], token)
        self.assertEqual(self.db.get_user(record["userId"])["userId"], record["userId"])
        forged_subject = "chosen-admin"
        status, second = self.request("POST", "/api/auth/demo-session", body={"subject": forged_subject})
        self.assertEqual(status, 201)
        second_hash = hashlib.sha256(second["token"].encode()).hexdigest()
        second_record = self.db.get_connector_record(f"DEMO_SESSION#{second_hash}", "METADATA")
        self.assertNotEqual(second_record["subject"], forged_subject)
        self.assertNotEqual(second_record["subject"], record["subject"])

        from auth import AuthService
        from db import JsonDatabaseAdapter
        self.main.db = JsonDatabaseAdapter(os.environ["INSYNC_METADATA_FILE"])
        self.main.auth_svc = AuthService(self.main.db)

        status, identity = self.request("GET", "/api/auth/me", token)
        self.assertEqual(status, 200)
        self.assertEqual(identity["user"]["provider"], "demo")
        user_id = identity["user"]["userId"]
        status, workspace = self.request("POST", "/api/workspaces", token, {"name": "Demo Launch"})
        self.assertEqual(status, 201)
        self.assertEqual(workspace["ownerId"], user_id)
        self.assertEqual(self.main.db.get_workspace_by_id(workspace["workspaceId"])["ownerId"], user_id)

    def test_parallel_first_use_resolves_precreated_identity(self):
        token = self.issue()
        token_hash = hashlib.sha256(token.encode()).hexdigest()
        record = self.db.get_connector_record(f"DEMO_SESSION#{token_hash}", "METADATA")
        expected_user_id = record["userId"]
        self.assertEqual(self.db.get_user(expected_user_id)["userId"], expected_user_id)

        from auth import AuthService
        from db import JsonDatabaseAdapter
        self.main.db = JsonDatabaseAdapter(os.environ["INSYNC_METADATA_FILE"])
        self.main.auth_svc = AuthService(self.main.db)
        barrier = threading.Barrier(12)

        def first_use(_):
            barrier.wait(timeout=5)
            status, payload = self.request("GET", "/api/auth/me", token)
            return status, payload.get("user", {}).get("userId")

        with ThreadPoolExecutor(max_workers=12) as pool:
            results = list(pool.map(first_use, range(12)))
        self.assertEqual(results, [(200, expected_user_id)] * 12)
        self.assertEqual(list(self.main.db.data["users"]), [expected_user_id])

    def test_two_demo_sessions_cannot_access_each_others_workspace(self):
        first_token = self.issue()
        second_token = self.issue()
        first_status, first_user = self.request("GET", "/api/auth/me", first_token)
        second_status, second_user = self.request("GET", "/api/auth/me", second_token)
        self.assertEqual((first_status, second_status), (200, 200))
        self.assertNotEqual(first_user["user"]["userId"], second_user["user"]["userId"])

        status, workspace = self.request("POST", "/api/workspaces", first_token, {"name": "Private demo"})
        self.assertEqual(status, 201)
        status, own = self.request("GET", f"/api/workspaces/{workspace['workspaceId']}", first_token)
        self.assertEqual(status, 200)
        self.assertEqual(own["workspace"]["ownerId"], first_user["user"]["userId"])
        status, _ = self.request("GET", f"/api/workspaces/{workspace['workspaceId']}", second_token)
        self.assertEqual(status, 403)

    def test_forged_dev_and_unknown_demo_bearers_are_rejected(self):
        status, _ = self.request("GET", "/api/auth/me", "dev:chosen-admin")
        self.assertEqual(status, 401)
        status, _ = self.request("POST", "/api/workspaces", "dev:chosen-admin")
        self.assertEqual(status, 401)
        status, _ = self.request("GET", "/api/auth/me", "insync_demo_not-issued")
        self.assertEqual(status, 401)
        valid_token = self.issue()
        tampered = valid_token[:-1] + ("A" if valid_token[-1] != "A" else "B")
        status, _ = self.request("GET", "/api/auth/me", tampered)
        self.assertEqual(status, 401)
        status, _ = self.request("GET", "/api/auth/me", "insync_demo_" + "a" * 44)
        self.assertEqual(status, 401)

    def test_expired_and_revoked_sessions_are_rejected(self):
        token = self.issue()
        token_hash = hashlib.sha256(token.encode()).hexdigest()
        key = f"DEMO_SESSION#{token_hash}"
        record = self.db.get_connector_record(key, "METADATA")
        record["expiresAt"] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
        self.db.put_connector_record(key, "METADATA", record)
        status, _ = self.request("GET", "/api/auth/me", token)
        self.assertEqual(status, 401)

        record["expiresAt"] = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
        record["status"] = "revoked"
        self.db.put_connector_record(key, "METADATA", record)
        status, _ = self.request("POST", "/api/workspaces", token)
        self.assertEqual(status, 401)

    def test_sync_validation_uses_issued_demo_identity_and_document_acl(self):
        token = self.issue()
        status, user = self.request("GET", "/api/auth/me", token)
        self.assertEqual(status, 200)
        status, workspace = self.request("POST", "/api/workspaces", token, {"name": "Sync Demo"})
        self.assertEqual(status, 201)
        from insync_shared.demo_documents import DemoDocument
        self.db.create_document(DemoDocument(workspace["workspaceId"], "doc-demo", "Demo", "now", "now", "# Demo"))

        status, validation = self.request("GET", "/internal/validate-token?documentId=doc-demo", token)
        self.assertEqual(status, 200)
        self.assertEqual(validation["userId"], user["user"]["userId"])
        self.assertTrue(validation["canRead"])
        self.assertTrue(validation["canWrite"])
        status, _ = self.request("GET", "/internal/validate-token?documentId=doc-demo", "dev:chosen-admin")
        self.assertEqual(status, 401)


if __name__ == "__main__":
    unittest.main()
