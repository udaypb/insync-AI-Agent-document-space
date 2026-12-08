import importlib
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path


ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "apps" / "api"))
sys.path.insert(0, str(ROOT / "packages" / "py_shared"))

from db import JsonDatabaseAdapter
from insync_shared.demo_documents import DemoDocument


class FavoritesApiTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.old_env = dict(os.environ)
        os.environ["INSYNC_METADATA_STORE"] = "local"
        os.environ["INSYNC_METADATA_FILE"] = str(Path(self.tempdir.name) / "metadata.json")
        os.environ["AUTH_PROVIDER"] = "dev"
        os.environ["INSYNC_ENABLE_DEV_AUTH"] = "true"

        self.db = JsonDatabaseAdapter(os.environ["INSYNC_METADATA_FILE"])
        import main
        self.main = importlib.reload(main)
        self.main.db = self.db
        self.main.auth_svc.db = self.db

        self.owner = self.main.auth_svc.authenticate_bearer("dev:favorite-owner")
        self.shared = self.main.auth_svc.authenticate_bearer("dev:favorite-shared")
        self.other = self.main.auth_svc.authenticate_bearer("dev:favorite-other")
        self.db.create_workspace({"workspaceId": "ws-favorite", "ownerId": self.owner.user_id, "name": "Design"})
        self.db.create_document(DemoDocument("ws-favorite", "doc-favorite", "Launch", "created", "updated", ""))
        self.db.create_document(DemoDocument("ws-favorite", "doc-private", "Private", "created", "updated", ""))
        self.db.set_resource_grant("workspace", "ws-favorite", self.shared.user_id, {
            "userId": self.shared.user_id, "role": "viewer", "grantedAt": "now",
        })
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), self.main.ApiHandler)
        self.server_thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.server_thread.start()
        self.base_url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.server_thread.join(timeout=2)
        os.environ.clear()
        os.environ.update(self.old_env)
        self.tempdir.cleanup()

    def request_json(self, method, path, token=None, body=None):
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        request = urllib.request.Request(
            f"{self.base_url}{path}", data=data, method=method, headers=headers,
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read().decode("utf-8") or "{}")
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read().decode("utf-8") or "{}")

    def test_document_and_workspace_favorites_are_personal_idempotent_and_persistent(self):
        for resource_type, resource_id in (("document", "doc-favorite"), ("workspace", "ws-favorite")):
            status, first = self.request_json("POST", "/api/favorites", "dev:favorite-owner", {
                "resourceType": resource_type, "resourceId": resource_id,
            })
            self.assertEqual(status, 200, first)
            status, second = self.request_json("POST", "/api/favorites", "dev:favorite-owner", {
                "resourceType": resource_type, "resourceId": resource_id,
            })
            self.assertEqual(status, 200, second)
            self.assertEqual(first, second)

        status, payload = self.request_json("GET", "/api/favorites", "dev:favorite-owner")
        self.assertEqual(status, 200, payload)
        self.assertEqual([item["documentId"] for item in payload["documents"]], ["doc-favorite"])
        self.assertEqual([item["workspaceId"] for item in payload["workspaces"]], ["ws-favorite"])
        self.assertEqual(payload["documents"][0]["title"], "Launch")
        self.assertEqual(payload["workspaces"][0]["myRole"], "owner")
        self.assertTrue(payload["documents"][0]["favoritedAt"])

        self.assertEqual(self.request_json("GET", "/api/favorites", "dev:favorite-shared")[1], {
            "documents": [], "workspaces": [],
        })
        self.assertEqual(len(JsonDatabaseAdapter(os.environ["INSYNC_METADATA_FILE"]).get_favorites(self.owner.user_id)), 2)

        # A different user can clear only their own bookmark namespace.
        self.assertEqual(self.request_json("DELETE", "/api/favorites/document/doc-favorite", "dev:favorite-other")[0], 200)
        self.assertEqual(len(self.request_json("GET", "/api/favorites", "dev:favorite-owner")[1]["documents"]), 1)

        status, payload = self.request_json("DELETE", "/api/favorites/document/doc-favorite", "dev:favorite-owner")
        self.assertEqual((status, payload), (200, {"removed": True}))
        self.assertEqual(self.request_json("DELETE", "/api/favorites/document/doc-favorite", "dev:favorite-owner")[0], 200)
        self.assertEqual(self.request_json("GET", "/api/favorites", "dev:favorite-owner")[1]["documents"], [])

    def test_shared_viewer_can_favorite_but_revocation_hides_resource(self):
        status, payload = self.request_json("POST", "/api/favorites", "dev:favorite-shared", {
            "resourceType": "document", "resourceId": "doc-favorite",
        })
        self.assertEqual(status, 200, payload)
        self.assertEqual(self.request_json("GET", "/api/favorites", "dev:favorite-shared")[1]["documents"][0]["myRole"], "viewer")

        self.db.remove_resource_grant("workspace", "ws-favorite", self.shared.user_id)
        self.assertEqual(self.request_json("GET", "/api/favorites", "dev:favorite-shared")[1]["documents"], [])
        self.assertEqual(self.request_json("DELETE", "/api/favorites/document/doc-favorite", "dev:favorite-shared")[0], 200)

    def test_inaccessible_missing_and_invalid_resources_cannot_be_favorited(self):
        for body, expected in (
            ({"resourceType": "document", "resourceId": "doc-private"}, 403),
            ({"resourceType": "workspace", "resourceId": "ws-favorite"}, 403),
            ({"resourceType": "document", "resourceId": "missing"}, 404),
            ({"resourceType": "folder", "resourceId": "doc-favorite"}, 400),
            ({"resourceType": "document", "resourceId": "bad/id"}, 400),
        ):
            status, _ = self.request_json("POST", "/api/favorites", "dev:favorite-other", body)
            self.assertEqual(status, expected, body)
        self.assertEqual(self.db.get_favorites(self.other.user_id), [])
        self.assertEqual(self.request_json("DELETE", "/api/favorites/folder/doc-favorite", "dev:favorite-other")[0], 400)

    def test_all_routes_require_human_auth(self):
        self.assertEqual(self.request_json("GET", "/api/favorites")[0], 401)
        self.assertEqual(self.request_json("POST", "/api/favorites", body={
            "resourceType": "document", "resourceId": "doc-favorite",
        })[0], 401)
        self.assertEqual(self.request_json("DELETE", "/api/favorites/document/doc-favorite")[0], 401)


if __name__ == "__main__":
    unittest.main()
