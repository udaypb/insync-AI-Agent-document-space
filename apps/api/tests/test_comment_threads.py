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


class CommentThreadApiTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.old_env = dict(os.environ)
        os.environ["AUTH_PROVIDER"] = "dev"
        os.environ["INSYNC_ENABLE_DEV_AUTH"] = "true"
        os.environ["INSYNC_METADATA_STORE"] = "local"
        os.environ["INSYNC_METADATA_FILE"] = str(Path(self.tempdir.name) / "comments.json")

        import main
        from auth import AuthService
        from connector_auth import ConnectorService
        from db import JsonDatabaseAdapter
        from insync_shared.demo_documents import DemoDocument

        self.main = main
        self.db = JsonDatabaseAdapter(str(Path(self.tempdir.name) / "state.json"))
        main.db = self.db
        main.auth_svc = AuthService(self.db)
        main.connector_svc = ConnectorService(self.db)

        self.user = main.auth_svc.authenticate_bearer("dev:owner")
        self.db.data["workspaces"] = [
            {"workspaceId": "ws-1", "ownerId": self.user.user_id, "name": "Workspace"},
        ]
        self.db.data["documents"] = [
            DemoDocument("ws-1", "doc-1", "Launch Plan", "now", "now", "# Launch Plan"),
        ]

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

    def request_json(self, method, path, payload=None):
        return self.request_json_as("dev:owner", method, path, payload)

    def request_json_as(self, token, method, path, payload=None):
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        request = urllib.request.Request(
            f"{self.base_url}{path}",
            data=data,
            method=method,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read().decode("utf-8") or "{}")

    def test_comment_is_thread_root_and_replies_are_audited_messages(self):
        status, created = self.request_json("POST", "/api/documents/doc-1/comments", {
            "body": "Can another agent review this?",
            "actor": {"actorType": "human", "userId": self.user.user_id},
        })
        self.assertEqual(status, 201)
        comment = created["comment"]
        self.assertEqual(comment["threadId"], comment["commentId"])

        status, reply_created = self.request_json(
            "POST",
            f"/api/documents/doc-1/comments/{comment['commentId']}/replies",
            {
                "body": "I can review this section.",
                "actor": {"actorType": "human", "userId": self.user.user_id},
            },
        )
        self.assertEqual(status, 201)
        reply = reply_created["reply"]
        self.assertEqual(reply["messageId"], reply["replyId"])
        self.assertEqual(reply_created["threadId"], comment["commentId"])

        status, listed = self.request_json("GET", "/api/documents/doc-1/comments")
        self.assertEqual(status, 200)
        listed_comment = listed["comments"][0]
        self.assertEqual(listed_comment["threadId"], comment["commentId"])
        self.assertEqual(listed_comment["thread"][0]["messageId"], reply["replyId"])

        audit_events = self.db.get_audit_logs("doc-1")
        reply_events = [event for event in audit_events if event.get("eventType") == "comment.reply"]
        self.assertEqual(len(reply_events), 1)
        self.assertEqual(reply_events[0]["payload"]["threadId"], comment["commentId"])
        self.assertEqual(reply_events[0]["payload"]["messageId"], reply["replyId"])

    def test_comment_captures_quoted_text_and_starts_active(self):
        status, created = self.request_json("POST", "/api/documents/doc-1/comments", {
            "body": "This needs a rewrite.",
            "actor": {"actorType": "human", "userId": self.user.user_id},
            "selectedText": "The original sentence.",
            "anchor": {"nodeId": "block-42"},
        })
        self.assertEqual(status, 201)
        comment = created["comment"]
        self.assertEqual(comment["quotedText"], "The original sentence.")
        self.assertEqual(comment["quotedNodeId"], "block-42")
        self.assertEqual(comment["anchorState"], "active")

    def test_comment_delete_requires_author_or_editor_and_audits_deleter(self):
        shared_user = self.main.auth_svc.authenticate_bearer("dev:commenter")
        self.db.set_resource_grant("document", "doc-1", shared_user.user_id, {
            "userId": shared_user.user_id,
            "role": "commenter",
            "grantedAt": "now",
            "grantedByUserId": self.user.user_id,
        })

        status, created = self.request_json("POST", "/api/documents/doc-1/comments", {
            "body": "Owner comment.",
            "actor": {"actorType": "human", "userId": self.user.user_id},
        })
        self.assertEqual(status, 201)
        comment_id = created["comment"]["commentId"]

        status, payload = self.request_json_as(
            "dev:commenter",
            "DELETE",
            f"/api/documents/doc-1/comments/{comment_id}",
        )
        self.assertEqual(status, 403)
        self.assertEqual(payload["error"], "forbidden")
        self.assertIsNotNone(self.db.get_comment("doc-1", comment_id))

        status, payload = self.request_json(
            "DELETE",
            f"/api/documents/doc-1/comments/{comment_id}",
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload["commentId"], comment_id)
        self.assertIsNone(self.db.get_comment("doc-1", comment_id))

        delete_events = [
            event for event in self.db.get_audit_logs("doc-1")
            if event.get("eventType") == "comment.deleted"
        ]
        self.assertEqual(len(delete_events), 1)
        self.assertEqual(delete_events[0]["actor"]["userId"], self.user.user_id)

    def test_orphan_report_requires_service_token(self):
        status, created = self.request_json("POST", "/api/documents/doc-1/comments", {
            "body": "Anchor me.",
            "actor": {"actorType": "human", "userId": self.user.user_id},
            "selectedText": "quoted range",
        })
        comment_id = created["comment"]["commentId"]

        os.environ["INTERNAL_SERVICE_TOKEN"] = "svc-secret"
        request = urllib.request.Request(
            f"{self.base_url}/internal/documents/doc-1/comments/{comment_id}/orphan",
            data=json.dumps({}).encode("utf-8"),
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(request, timeout=5)
        self.assertEqual(ctx.exception.code, 401)

    def test_orphan_report_transitions_comment_and_emits_audit_event(self):
        status, created = self.request_json("POST", "/api/documents/doc-1/comments", {
            "body": "Anchor me.",
            "actor": {"actorType": "human", "userId": self.user.user_id},
            "selectedText": "quoted range",
        })
        comment_id = created["comment"]["commentId"]

        os.environ["INTERNAL_SERVICE_TOKEN"] = "svc-secret"
        request = urllib.request.Request(
            f"{self.base_url}/internal/documents/doc-1/comments/{comment_id}/orphan",
            data=json.dumps({
                "orphanedByActorId": "agent-99",
                "orphanedByActorType": "agent",
                "orphanedByEventId": "evt-1",
            }).encode("utf-8"),
            method="POST",
            headers={
                "Content-Type": "application/json",
                "x-insync-service-token": "svc-secret",
            },
        )
        with urllib.request.urlopen(request, timeout=5) as response:
            self.assertEqual(response.status, 200)
            body = json.loads(response.read().decode("utf-8"))
        self.assertEqual(body["comment"]["anchorState"], "orphaned")

        status, listed = self.request_json("GET", "/api/documents/doc-1/comments")
        self.assertEqual(status, 200)
        self.assertEqual(listed["comments"], [])

        status, listed_with_orphans = self.request_json(
            "GET", "/api/documents/doc-1/comments?include_orphaned=true"
        )
        self.assertEqual(status, 200)
        self.assertEqual(len(listed_with_orphans["comments"]), 1)
        self.assertEqual(listed_with_orphans["comments"][0]["orphanedByActorId"], "agent-99")

        audit_events = self.db.get_audit_logs("doc-1")
        orphan_events = [e for e in audit_events if e.get("eventType") == "comment.anchor_deleted"]
        self.assertEqual(len(orphan_events), 1)
        self.assertEqual(orphan_events[0]["payload"]["commentId"], comment_id)
        self.assertEqual(orphan_events[0]["payload"]["quotedText"], "quoted range")


if __name__ == "__main__":
    unittest.main()
