import importlib
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import Mock


ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "apps" / "api"))
sys.path.insert(0, str(ROOT / "packages" / "py_shared"))

from db import DynamoDbDatabaseAdapter, JsonDatabaseAdapter
from connector_auth import ConnectorService
from insync_shared.demo_documents import DemoDocument
from http.server import ThreadingHTTPServer


class DynamoSharingReadsTests(unittest.TestCase):
    def test_acl_reads_request_current_grants_and_collaborator_roles(self):
        adapter = object.__new__(DynamoDbDatabaseAdapter)
        adapter.table = Mock()
        adapter.table.query.return_value = {"Items": []}
        for resource_type in ("workspace", "folder", "document"):
            adapter.get_resource_grants(resource_type, "shared-resource")
        adapter.get_collaborators("doc-1")
        self.assertEqual(adapter.table.query.call_count, 4)
        for call in adapter.table.query.call_args_list:
            self.assertIs(call.kwargs["ConsistentRead"], True)

    def test_workspace_and_scoped_folder_use_consistent_point_reads(self):
        adapter = object.__new__(DynamoDbDatabaseAdapter)
        adapter.table = Mock()
        adapter.table.get_item.return_value = {}
        adapter.get_workspace_by_id("ws-1")
        workspace_query = adapter.table.get_item.call_args.kwargs
        self.assertEqual(workspace_query["Key"], {"PK": "WORKSPACE#ws-1", "SK": "METADATA"})
        self.assertIs(workspace_query["ConsistentRead"], True)
        adapter.get_folder_by_id("folder-1", "ws-1")
        folder_query = adapter.table.get_item.call_args.kwargs
        self.assertEqual(folder_query["Key"], {"PK": "WORKSPACE#ws-1", "SK": "FOLDER#folder-1"})
        self.assertIs(folder_query["ConsistentRead"], True)
        adapter.table.scan.assert_not_called()


class WorkspaceSharingTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.old_env = dict(os.environ)
        os.environ["INSYNC_METADATA_STORE"] = "local"
        os.environ["INSYNC_METADATA_FILE"] = str(Path(self.tempdir.name) / "metadata.json")
        os.environ["AUTH_PROVIDER"] = "dev"
        os.environ["INSYNC_ENABLE_DEV_AUTH"] = "true"

        self.db = JsonDatabaseAdapter(str(Path(self.tempdir.name) / "sharing.json"))
        self.db.data["workspaces"] = [
            {"workspaceId": "ws-owner", "ownerId": "usr-owner", "name": "Owner Workspace"},
        ]
        self.db.data["folders"] = [
            {"folderId": "folder-parent", "workspaceId": "ws-owner", "parentFolderId": None, "name": "Parent"},
            {"folderId": "folder-child", "workspaceId": "ws-owner", "parentFolderId": "folder-parent", "name": "Child"},
            {"folderId": "folder-private", "workspaceId": "ws-owner", "parentFolderId": None, "name": "Private"},
        ]
        self.db.data["documents"] = [
            DemoDocument("ws-owner", "doc-child", "Child Doc", "created", "updated", "", "folder-child"),
            DemoDocument("ws-owner", "doc-private", "Private Doc", "created", "updated", "", "folder-private"),
            DemoDocument("ws-owner", "doc-direct", "Direct Doc", "created", "updated", "", None),
        ]

        import main
        self.main = importlib.reload(main)
        self.main.db = self.db
        self.main.auth_svc.db = self.db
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

    def start_server(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), self.main.ApiHandler)
        self.server_thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.server_thread.start()
        return f"http://127.0.0.1:{self.server.server_address[1]}"

    def request_json(self, method: str, path: str, token: str, body: dict | None = None):
        data = json.dumps(body).encode("utf-8") if body is not None else None
        request = urllib.request.Request(
            f"{self.base_url}{path}",
            data=data,
            method=method,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "Connection": "close",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read().decode("utf-8") or "{}")
        except urllib.error.HTTPError as error:
            payload = error.read().decode("utf-8")
            return error.code, json.loads(payload or "{}")

    def test_workspace_grant_gives_document_access(self):
        self.db.set_resource_grant("workspace", "ws-owner", "usr-shared", {
            "userId": "usr-shared",
            "role": "viewer",
            "grantedAt": "now",
            "grantedByUserId": "usr-owner",
        })

        _, role = self.main._get_doc_access("usr-shared", "doc-private", "usr-shared")

        self.assertEqual(role, "viewer")

    def test_folder_grant_gives_descendant_document_access_without_sibling_access(self):
        self.db.set_resource_grant("folder", "folder-parent", "usr-shared", {
            "userId": "usr-shared",
            "role": "commenter",
            "grantedAt": "now",
            "grantedByUserId": "usr-owner",
        })

        _, child_role = self.main._get_doc_access("usr-shared", "doc-child", "usr-shared")
        _, private_role = self.main._get_doc_access("usr-shared", "doc-private", "usr-shared")
        visible_docs = self.main._visible_shared_documents("ws-owner", "usr-shared")
        renderable_folders, content_folders = self.main._visible_shared_folder_ids("ws-owner", "usr-shared")

        self.assertEqual(child_role, "commenter")
        self.assertIsNone(private_role)
        self.assertEqual([doc.document_id for doc in visible_docs], ["doc-child"])
        self.assertIn("folder-parent", renderable_folders)
        self.assertIn("folder-child", content_folders)
        self.assertNotIn("folder-private", renderable_folders)

    def test_document_cannot_inherit_a_folder_grant_from_another_workspace(self):
        self.db.data["folders"][0]["workspaceId"] = "ws-other"
        self.db.set_resource_grant("folder", "folder-parent", "usr-shared", {
            "userId": "usr-shared",
            "role": "editor",
        })
        _, role = self.main._get_doc_access("usr-shared", "doc-child", "usr-shared")
        self.assertIsNone(role)

    def test_shared_with_me_payload_separates_workspace_folder_and_document_shares(self):
        self.db.set_resource_grant("workspace", "ws-owner", "usr-shared", {
            "userId": "usr-shared",
            "role": "viewer",
            "grantedAt": "2026-01-01T00:00:00Z",
            "grantedByUserId": "usr-owner",
        })
        self.db.set_resource_grant("folder", "folder-parent", "usr-shared", {
            "userId": "usr-shared",
            "role": "commenter",
            "grantedAt": "2026-01-02T00:00:00Z",
            "grantedByUserId": "usr-owner",
        })
        self.db.set_resource_grant("document", "doc-direct", "usr-shared", {
            "userId": "usr-shared",
            "role": "editor",
            "grantedAt": "2026-01-03T00:00:00Z",
            "grantedByUserId": "usr-owner",
        })

        payload = self.main._shared_with_me_payload("usr-shared")

        self.assertEqual([workspace["workspaceId"] for workspace in payload["workspaces"]], ["ws-owner"])
        self.assertEqual([folder["folderId"] for folder in payload["folders"]], ["folder-parent"])
        self.assertEqual([document["documentId"] for document in payload["documents"]], ["doc-direct"])

    def test_shared_with_me_keeps_direct_folder_and_document_shares_with_workspace_share(self):
        self.db.set_resource_grant("workspace", "ws-owner", "usr-shared", {
            "userId": "usr-shared",
            "role": "viewer",
            "grantedAt": "2026-01-01T00:00:00Z",
            "grantedByUserId": "usr-owner",
        })
        self.db.set_resource_grant("folder", "folder-parent", "usr-shared", {
            "userId": "usr-shared",
            "role": "commenter",
            "grantedAt": "2026-01-02T00:00:00Z",
            "grantedByUserId": "usr-owner",
        })
        self.db.set_resource_grant("document", "doc-direct", "usr-shared", {
            "userId": "usr-shared",
            "role": "editor",
            "grantedAt": "2026-01-03T00:00:00Z",
            "grantedByUserId": "usr-owner",
        })

        payload = self.main._shared_with_me_payload("usr-shared")

        self.assertEqual([workspace["workspaceId"] for workspace in payload["workspaces"]], ["ws-owner"])
        self.assertEqual([folder["folderId"] for folder in payload["folders"]], ["folder-parent"])
        self.assertEqual([document["documentId"] for document in payload["documents"]], ["doc-direct"])

    def test_share_routes_are_owner_only(self):
        owner = self.main.auth_svc.authenticate_bearer("dev:owner")
        shared = self.main.auth_svc.authenticate_bearer("dev:shared")
        self.db.data["workspaces"][0]["ownerId"] = owner.user_id
        self.base_url = self.start_server()

        status, payload = self.request_json("POST", "/api/workspaces/ws-owner/shares", "dev:owner", {
            "userId": shared.user_id,
            "displayName": "Shared User",
            "role": "viewer",
        })
        self.assertEqual(status, 201, payload)

        status, payload = self.request_json("POST", "/api/workspaces/ws-owner/shares", "dev:shared", {
            "userId": "usr-third",
            "displayName": "Third User",
            "role": "viewer",
        })
        self.assertEqual(status, 403, payload)

        status, payload = self.request_json("PATCH", f"/api/workspaces/ws-owner/shares/{shared.user_id}", "dev:shared", {
            "role": "commenter",
        })
        self.assertEqual(status, 403, payload)

        status, payload = self.request_json("DELETE", f"/api/workspaces/ws-owner/shares/{shared.user_id}", "dev:shared")
        self.assertEqual(status, 403, payload)

    def test_legacy_document_collaborator_appears_in_shared_with_me(self):
        self.db.add_collaborator("doc-direct", {
            "userId": "usr-shared",
            "displayName": "Shared User",
            "role": "viewer",
            "addedAt": "2026-08-16T13:00:00+00:00",
            "addedByUserId": "usr-owner",
        })

        payload = self.main._shared_with_me_payload("usr-shared")

        self.assertEqual([document["documentId"] for document in payload["documents"]], ["doc-direct"])
        self.assertEqual(payload["documents"][0]["myRole"], "viewer")
        self.assertEqual(payload["documents"][0]["sharedByUserId"], "usr-owner")

    def test_resource_grants_survive_json_reload_with_reverse_index(self):
        self.db.set_resource_grant("workspace", "ws-owner", "usr-shared", {
            "userId": "usr-shared",
            "displayName": "Shared User",
            "role": "viewer",
            "grantedAt": "2026-08-16T14:00:00+00:00",
            "grantedByUserId": "usr-owner",
        })

        reloaded = JsonDatabaseAdapter(str(Path(self.tempdir.name) / "sharing.json"))

        self.assertEqual(reloaded.get_resource_grants("workspace", "ws-owner")[0]["userId"], "usr-shared")
        self.assertEqual(reloaded.get_shared_resources_for_user("usr-shared")[0]["resourceId"], "ws-owner")

    def test_access_roster_aggregates_shares_grants_and_unbound_connections(self):
        owner = self.main.auth_svc.authenticate_bearer("dev:owner")
        self.db.data["workspaces"][0]["ownerId"] = owner.user_id
        self.db.data["workspaces"].append({"workspaceId": "ws-other", "ownerId": "usr-other", "name": "Other"})
        self.db.data["folders"].append({"folderId": "other-folder", "workspaceId": "ws-other", "name": "Hidden"})
        self.db.data["documents"].append(DemoDocument("ws-other", "other-doc", "Hidden Doc", "now", "now", ""))
        for kind, resource_id in (("workspace", "ws-owner"), ("folder", "folder-parent"), ("document", "doc-direct"), ("document", "other-doc")):
            self.db.set_resource_grant(kind, resource_id, f"user-{resource_id}", {
                "displayName": f"User {resource_id}", "role": "viewer", "grantedAt": "2026-01-01T00:00:00Z",
            })
        self.db.add_collaborator("doc-child", {
            "userId": "legacy-user", "displayName": "Legacy", "role": "commenter", "addedAt": "2026-01-02T00:00:00Z",
        })
        connector = ConnectorService(self.db)
        bound, _ = connector.create_connection(owner.user_id, {
            "workspaceId": "ws-owner", "provider": "test", "externalSubject": "bound", "agentId": "agent-bound", "agentName": "Bound",
        })
        unbound, _ = connector.create_connection(owner.user_id, {
            "workspaceId": "ws-owner", "provider": "test", "externalSubject": "unbound", "agentId": "agent-unbound", "agentName": "Unbound",
        })
        grant = connector.grant_access(owner.user_id, bound["connectionId"], "folder", "folder-child", "comment")
        document_grant = connector.grant_access(owner.user_id, bound["connectionId"], "document", "doc-private", "read")
        other, _ = connector.create_connection("usr-other", {
            "workspaceId": "ws-other", "provider": "test", "externalSubject": "other", "agentId": "agent-other", "agentName": "Other",
        })
        connector.grant_access("usr-other", other["connectionId"], "document", "other-doc", "read")
        self.main.db = self.db
        self.base_url = self.start_server()

        status, payload = self.request_json("GET", "/api/workspaces/ws-owner/access-roster", "dev:owner")
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["workspaceId"], "ws-owner")
        humans = [entry for entry in payload["entries"] if entry["kind"] == "human"]
        self.assertEqual({(entry["resourceType"], entry["resourceId"]) for entry in humans}, {
            ("workspace", "ws-owner"), ("folder", "folder-parent"), ("document", "doc-direct"), ("document", "doc-child"),
        })
        self.assertEqual(next(entry for entry in humans if entry["userId"] == "legacy-user")["role"], "commenter")
        agents = [entry for entry in payload["entries"] if entry["kind"] == "agent"]
        self.assertEqual(len(agents), 3)
        bound_entry = next(entry for entry in agents if entry["grantId"] == grant["grantId"])
        self.assertEqual((bound_entry["resourceType"], bound_entry["resourceLabel"], bound_entry["capability"], bound_entry["grantId"]),
                         ("folder", "Child", "comment", grant["grantId"]))
        self.assertFalse(bound_entry["connectedOnly"])
        self.assertEqual(next(entry for entry in agents if entry["grantId"] == document_grant["grantId"])["resourceId"], "doc-private")
        unbound_entry = next(entry for entry in agents if entry["connectionId"] == unbound["connectionId"])
        self.assertEqual((unbound_entry["status"], unbound_entry["resourceId"], unbound_entry["grantId"]), ("unbound", None, None))
        self.assertTrue(unbound_entry["connectedOnly"])
        self.assertNotIn("other-doc", json.dumps(payload))
        self.assertNotIn(other["connectionId"], json.dumps(payload))

    def test_access_roster_requires_workspace_owner(self):
        owner = self.main.auth_svc.authenticate_bearer("dev:owner")
        self.db.data["workspaces"][0]["ownerId"] = owner.user_id
        self.base_url = self.start_server()
        for token, expected in (("dev:shared", 403), ("dev:owner", 200)):
            status, _ = self.request_json("GET", "/api/workspaces/ws-owner/access-roster", token)
            self.assertEqual(status, expected)
        status, _ = self.request_json("GET", "/api/workspaces/missing/access-roster", "dev:owner")
        self.assertEqual(status, 404)

    def test_agent_sessions_get_requires_document_access(self):
        owner = self.main.auth_svc.authenticate_bearer("dev:owner")
        self.db.data["workspaces"][0]["ownerId"] = owner.user_id
        self.db.record_agent_session("doc-direct", {
            "sessionId": "private-session", "documentId": "doc-direct",
            "connectedAt": "2026-10-30T00:00:00+00:00", "displayName": "Agent",
        })
        self.base_url = self.start_server()
        path = "/api/documents/doc-direct/agent-sessions?since=2026-01-01T00:00:00Z"
        denied, payload = self.request_json("GET", path, "dev:shared")
        self.assertEqual(denied, 403, payload)
        self.assertNotIn("private-session", json.dumps(payload))
        allowed, payload = self.request_json("GET", path, "dev:owner")
        self.assertEqual(allowed, 200, payload)
        self.assertEqual(payload["sessions"][0]["sessionId"], "private-session")

    def test_mentions_require_current_document_access_and_preserve_folder_isolation(self):
        owner = self.main.auth_svc.authenticate_bearer("dev:owner")
        shared = self.main.auth_svc.authenticate_bearer("dev:shared")
        self.db.data["workspaces"][0]["ownerId"] = owner.user_id
        for doc_id in ("doc-child", "doc-private"):
            self.db.add_comment(doc_id, {
                "commentId": f"secret-{doc_id}", "body": "private mention body",
                "createdAt": "2026-12-06T00:00:00Z",
                "actor": {"actorType": "human", "userId": owner.user_id},
                "mentions": [{"agentId": "agent-secret", "mentionedAt": "2026-12-06T00:00:00Z"}],
                "thread": [{"body": "private thread reply"}],
            })
        self.base_url = self.start_server()
        path = "/api/documents/doc-child/mentions?agentId=agent-secret"
        status, payload = self.request_json("GET", path, "dev:shared")
        self.assertEqual(status, 403, payload)
        self.assertNotIn("private", json.dumps(payload))
        status, payload = self.request_json("GET", path, "dev:owner")
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["mentions"][0]["body"], "private mention body")
        self.assertEqual(payload["mentions"][0]["thread"][0]["body"], "private thread reply")
        self.db.set_resource_grant("folder", "folder-parent", shared.user_id, {
            "userId": shared.user_id, "role": "viewer",
        })
        status, payload = self.request_json("GET", path, "dev:shared")
        self.assertEqual(status, 200, payload)
        self.assertEqual(payload["mentions"][0]["commentId"], "secret-doc-child")
        status, payload = self.request_json("GET", path.replace("doc-child", "doc-private"), "dev:shared")
        self.assertEqual(status, 403, payload)
        self.assertNotIn("private", json.dumps(payload))
        self.db.remove_resource_grant("folder", "folder-parent", shared.user_id)
        status, payload = self.request_json("GET", path, "dev:shared")
        self.assertEqual(status, 403, payload)
        self.assertNotIn("private", json.dumps(payload))
        status, payload = self.request_json("GET", path.replace("doc-child", "missing"), "dev:owner")
        self.assertEqual(status, 404, payload)
        status, payload = self.request_json("GET", path, "doclink:read:doc-child:invalid-token")
        self.assertEqual(status, 401, payload)
        self.assertNotIn("private", json.dumps(payload))


if __name__ == "__main__":
    unittest.main()
