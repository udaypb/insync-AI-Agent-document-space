"""Real HTTP actor-history authorization with server-issued human sessions."""
import copy
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "apps/api"))
sys.path.insert(0, str(ROOT / "packages/py_shared"))

import main


class ActorHistoryTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.old_env = dict(os.environ)
        self.old_db, self.old_auth_svc = main.db, main.auth_svc
        os.environ.update({"AUTH_PROVIDER": "auth0", "ENVIRONMENT": "production",
                           "AUTH0_DOMAIN": "example.auth0.com", "AUTH0_AUDIENCE": "https://api.example.test",
                           "INSYNC_METADATA_STORE": "local",
                           "INSYNC_METADATA_FILE": str(Path(self.tempdir.name) / "state.json")})
        from auth import AuthService
        from db import JsonDatabaseAdapter
        self.main = main
        self.db = JsonDatabaseAdapter(os.environ["INSYNC_METADATA_FILE"])
        main.db = self.db
        main.auth_svc = AuthService(self.db)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), main.ApiHandler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.owner_token, self.owner = self.human()
        self.reader_token, self.reader = self.human()
        self.db.data["workspaces"] = [{"workspaceId": "ws", "ownerId": self.owner}]
        self.db.data["folders"] = [
            {"folderId": "parent", "workspaceId": "ws"},
            {"folderId": "child", "workspaceId": "ws", "parentFolderId": "parent"}]
        from insync_shared.demo_documents import DemoDocument
        self.db.data["documents"] = [DemoDocument("ws", "doc", "Private", "now", "now", "", "child")]
        from audit_schema import HumanActor, make_audit_event
        self.actor_key = f"HUMAN#{self.owner}"
        for resource in ("doc", "workspace:ws", "folder:parent", "folder:child"):
            self.db.add_audit_log(resource, make_audit_event("document.created", resource,
                HumanActor(userId=self.owner), {}, event_id=resource))

    def tearDown(self):
        self.server.shutdown()
        self.thread.join(timeout=2)
        self.server.server_close()
        self.main.db, self.main.auth_svc = self.old_db, self.old_auth_svc
        os.environ.clear()
        os.environ.update(self.old_env)
        self.tempdir.cleanup()

    def request(self, path, token=None, method="GET"):
        request = urllib.request.Request(f"http://127.0.0.1:{self.server.server_port}{path}",
            method=method, data=b"" if method == "POST" else None,
            headers={"Authorization": f"Bearer {token}"} if token else {})
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def human(self):
        status, body = self.request("/api/auth/demo-session", method="POST")
        self.assertEqual(status, 201)
        token = body["token"]
        return token, self.request("/api/auth/me", token)[1]["user"]["userId"]

    def history(self, token, actor_key=None, query=""):
        return self.request("/api/audit/actor/" + urllib.parse.quote(actor_key or self.actor_key, safe="") + query, token)

    def ids(self, token):
        status, body = self.history(token)
        self.assertEqual(status, 200, body)
        return {e["eventId"] for e in body["auditLogs"]}

    def grant(self, kind, resource):
        self.db.set_resource_grant(kind, resource, self.reader, {"userId": self.reader, "role": "viewer"})

    def test_current_resource_acl_filters_other_and_own_actor_history(self):
        before = copy.deepcopy(self.db.data["audit_logs"])
        self.assertEqual(self.request("/api/documents/doc/audit", self.reader_token)[0], 403)
        self.assertEqual(self.ids(self.reader_token), set())
        self.assertEqual(self.ids(self.owner_token), {"doc", "workspace:ws", "folder:parent", "folder:child"})
        self.grant("document", "doc")
        self.assertEqual(self.ids(self.reader_token), {"doc"})
        self.db.remove_resource_grant("document", "doc", self.reader)
        self.assertEqual(self.ids(self.reader_token), set())
        self.grant("folder", "parent")
        self.assertEqual(self.ids(self.reader_token), {"doc", "folder:parent", "folder:child"})
        self.db.remove_resource_grant("folder", "parent", self.reader)
        self.grant("workspace", "ws")
        self.assertEqual(self.ids(self.reader_token), {"doc", "workspace:ws", "folder:parent", "folder:child"})
        self.db.remove_resource_grant("workspace", "ws", self.reader)
        self.assertEqual(self.ids(self.reader_token), set())
        # Authorship itself does not retain access after an ownership transfer.
        self.db.data["workspaces"][0]["ownerId"] = self.reader
        self.assertEqual(self.ids(self.owner_token), set())
        self.assertEqual(before, self.db.data["audit_logs"])

    def test_missing_malformed_deleted_and_conflicting_resources_fail_closed(self):
        from audit_schema import HumanActor, make_audit_event
        for resource in ("missing", "workspace:gone", "folder:gone", "workspace:", "folder:", None, 42):
            event = make_audit_event("document.created", resource, HumanActor(userId=self.owner), {})
            self.db.add_audit_log("legacy", event)
        event = make_audit_event("document.created", "doc", HumanActor(userId=self.owner), {}, event_id="conflict")
        event["workspaceId"] = "foreign"
        self.db.add_audit_log("doc", event)
        self.assertEqual(self.ids(self.owner_token), {"doc", "workspace:ws", "folder:parent", "folder:child"})
        self.db.data["documents"] = []
        self.assertEqual(self.ids(self.owner_token), {"workspace:ws", "folder:parent", "folder:child"})
        self.db.data["workspaces"] = []
        self.assertEqual(self.ids(self.owner_token), set())

    def test_foreign_folder_ancestor_grant_does_not_authorize_history(self):
        self.db.data["workspaces"].append({"workspaceId": "foreign", "ownerId": self.reader})
        self.db.data["folders"].append({"folderId": "foreign-parent", "workspaceId": "foreign"})
        self.db.data["folders"][0]["parentFolderId"] = "foreign-parent"
        self.grant("folder", "foreign-parent")
        self.assertEqual(self.ids(self.reader_token), set())
        # Cycles terminate and do not manufacture a role.
        self.db.data["folders"][0]["parentFolderId"] = "child"
        self.assertEqual(self.ids(self.reader_token), set())

    def test_agent_actor_history_uses_same_resource_visibility(self):
        from audit_schema import AgentActor, make_audit_event
        event = make_audit_event("comment.created", "doc", AgentActor(agentId="agent-private"), {})
        self.db.add_audit_log("doc", event)
        key = "AGENT#agent-private"
        self.assertEqual(self.history(self.reader_token, key), (200, {"auditLogs": []}))
        self.grant("document", "doc")
        self.assertEqual(self.history(self.reader_token, key)[1]["auditLogs"], [event])
        self.db.remove_resource_grant("document", "doc", self.reader)
        self.assertEqual(self.history(self.reader_token, key), (200, {"auditLogs": []}))

    def test_since_unknown_actor_and_unauthenticated_contract(self):
        self.assertEqual(len(self.history(self.owner_token, query="?since=2000-01-01T00:00:00Z")[1]["auditLogs"]), 4)
        self.assertEqual(self.history(None)[0], 401)
        self.assertEqual(self.history(self.owner_token, "HUMAN#unknown"), (200, {"auditLogs": []}))
        self.assertEqual(self.history(self.owner_token, query="?since=9999-01-01T00:00:00Z"), (200, {"auditLogs": []}))
