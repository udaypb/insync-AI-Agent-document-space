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


class ProposalAcceptApiTests(unittest.TestCase):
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

        self.agent_token = "token-test-agent"
        main.active_agent_tokens[self.agent_token] = {
            "tokenId": self.agent_token,
            "agentId": "agent-1",
            "agentName": "Test Agent",
            "humanOwnerUserId": self.user.user_id,
            "scopes": {"documents:propose_edit"},
        }

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), main.ApiHandler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base_url = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self):
        self.server.shutdown()
        self.thread.join(timeout=2)
        self.server.server_close()
        self.main.active_agent_tokens.pop(self.agent_token, None)
        os.environ.clear()
        os.environ.update(self.old_env)
        self.tempdir.cleanup()

    def request_json(self, method, path, payload=None, token=None):
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        request = urllib.request.Request(
            f"{self.base_url}{path}",
            data=data,
            method=method,
            headers={
                "Authorization": f"Bearer {token or 'dev:owner'}",
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read().decode("utf-8"))

    def create_proposal(self, patches):
        return self.request_json(
            "POST",
            "/api/documents/doc-1/proposals",
            {"patches": patches},
            token=self.agent_token,
        )

    def test_create_proposal_rejects_missing_block_id(self):
        status, body = self.create_proposal([
            {"beforeMarkdown": "old", "afterMarkdown": "new", "fingerprint": "fp-1"}
        ])
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], "patch.blockId is required")

    def test_create_proposal_rejects_missing_fingerprint(self):
        status, body = self.create_proposal([
            {"blockId": "block-1", "beforeMarkdown": "old", "afterMarkdown": "new"}
        ])
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], "patch.fingerprint is required")

    def test_accept_applies_via_stable_block_id_endpoint(self):
        status, created = self.create_proposal([
            {"blockId": "block-1", "beforeMarkdown": "old", "afterMarkdown": "new", "fingerprint": "fp-1"}
        ])
        self.assertEqual(status, 201)
        proposal_id = created["proposal"]["proposalId"]

        captured = {}

        def fake_put_json(url, body):
            captured["url"] = url
            captured["body"] = body
            return 200, {"projection": {"markdownHash": "sha256:abc"}}

        self.main._put_json = fake_put_json

        status, result = self.request_json(
            "POST", f"/api/documents/doc-1/proposals/{proposal_id}/accept"
        )
        self.assertEqual(status, 200)
        self.assertTrue(captured["url"].endswith("/blocks/by-id/block-1"))
        self.assertEqual(captured["body"]["expectedFingerprint"], "fp-1")
        self.assertEqual(result["proposal"]["status"], "accepted")

        audit_events = self.db.get_audit_logs("doc-1")
        accepted_events = [e for e in audit_events if e.get("eventType") == "block.proposal.accepted"]
        self.assertEqual(len(accepted_events), 1)
        self.assertEqual(accepted_events[0]["payload"]["proposerActor"]["integrationType"], "legacy")
        self.assertIsNone(accepted_events[0]["payload"]["proposerActor"]["connectionId"])

    def test_stale_fingerprint_keeps_proposal_pending(self):
        status, created = self.create_proposal([
            {"blockId": "block-1", "beforeMarkdown": "old", "afterMarkdown": "new", "fingerprint": "fp-stale"}
        ])
        proposal_id = created["proposal"]["proposalId"]

        self.main._put_json = lambda url, body: (409, {"error": "block_changed"})

        status, result = self.request_json(
            "POST", f"/api/documents/doc-1/proposals/{proposal_id}/accept"
        )
        self.assertEqual(status, 409)
        self.assertEqual(result["reviewState"], "apply_conflict")

        proposal = self.db.get_proposal("doc-1", proposal_id)
        self.assertEqual(proposal["status"], "pending")

    def test_multi_patch_accept_does_not_partially_apply(self):
        status, created = self.create_proposal([
            {"blockId": "block-1", "beforeMarkdown": "one", "afterMarkdown": "ONE", "fingerprint": "fp-1"},
            {"blockId": "block-2", "beforeMarkdown": "two", "afterMarkdown": "TWO", "fingerprint": "fp-2"},
        ])
        self.assertEqual(status, 201)
        proposal_id = created["proposal"]["proposalId"]

        def fail_if_called(*args, **kwargs):
            raise AssertionError("multi-patch accept must not perform partial sync writes")

        self.main._put_json = fail_if_called
        status, result = self.request_json(
            "POST", f"/api/documents/doc-1/proposals/{proposal_id}/accept"
        )
        self.assertEqual(status, 409)
        self.assertEqual(result["error"], "atomic_multi_patch_apply_unavailable")
        self.assertEqual(self.db.get_proposal("doc-1", proposal_id)["status"], "pending")
        self.assertFalse(any(
            event.get("eventType") == "block.proposal.accepted"
            for event in self.db.get_audit_logs("doc-1")
        ))

    def test_full_replacement_stale_base_reaches_sync_and_stays_pending(self):
        status, created = self.request_json(
            "POST", "/api/documents/doc-1/proposals",
            {"nextMarkdown": "# Proposed", "baseMarkdownHash": "sha256:old"},
            token=self.agent_token,
        )
        self.assertEqual(status, 201)
        proposal_id = created["proposal"]["proposalId"]
        captured = {}

        def stale_sync_response(url, body):
            captured["url"] = url
            captured["body"] = body
            return 409, {"error": "proposal_stale", "currentMarkdownHash": "sha256:new"}

        self.main._post_json = stale_sync_response
        status, result = self.request_json(
            "POST", f"/api/documents/doc-1/proposals/{proposal_id}/accept"
        )
        self.assertEqual(status, 409)
        self.assertTrue(captured["url"].endswith("/apply-markdown-proposal"))
        self.assertEqual(captured["body"]["baseMarkdownHash"], "sha256:old")
        self.assertEqual(result["error"], "proposal_stale")
        proposal = self.db.get_proposal("doc-1", proposal_id)
        self.assertEqual(proposal["status"], "pending")
        self.assertEqual(proposal["reviewState"], "apply_conflict")

    def test_metadata_conflict_requires_destructive_confirmation(self):
        status, created = self.create_proposal([
            {"blockId": "block-1", "beforeMarkdown": "old", "afterMarkdown": "new", "fingerprint": "fp-1"}
        ])
        proposal_id = created["proposal"]["proposalId"]

        self.main._put_json = lambda url, body: (409, {"error": "metadata_affecting_change"})

        status, result = self.request_json(
            "POST", f"/api/documents/doc-1/proposals/{proposal_id}/accept"
        )
        self.assertEqual(status, 409)
        self.assertEqual(result["reviewState"], "metadata_review_required")

        proposal = self.db.get_proposal("doc-1", proposal_id)
        self.assertEqual(proposal["status"], "pending")
        self.assertEqual(proposal["reviewState"], "metadata_review_required")

        # accept-destructive on a block_patches proposal cannot succeed today —
        # the sync by-id block endpoint has no metadata override — but it must
        # fail closed (proposal stays pending) rather than silently applying.
        status, destructive_result = self.request_json(
            "POST", f"/api/documents/doc-1/proposals/{proposal_id}/accept-destructive"
        )
        self.assertEqual(status, 409)
        proposal = self.db.get_proposal("doc-1", proposal_id)
        self.assertEqual(proposal["status"], "pending")

        audit_events = self.db.get_audit_logs("doc-1")
        failed_events = [
            e for e in audit_events if e.get("eventType") == "block.proposal.accept_destructive_failed"
        ]
        self.assertEqual(len(failed_events), 1)

    def test_accept_destructive_rejected_without_prior_metadata_review(self):
        status, created = self.create_proposal([
            {"blockId": "block-1", "beforeMarkdown": "old", "afterMarkdown": "new", "fingerprint": "fp-1"}
        ])
        proposal_id = created["proposal"]["proposalId"]

        status, result = self.request_json(
            "POST", f"/api/documents/doc-1/proposals/{proposal_id}/accept-destructive"
        )
        self.assertEqual(status, 409)
        self.assertEqual(result["error"], "destructive_accept_requires_prior_metadata_review")

    def test_accept_destructive_succeeds_for_full_replacement_with_override(self):
        status, created = self.request_json(
            "POST",
            "/api/documents/doc-1/proposals",
            {"nextMarkdown": "# New content", "baseMarkdownHash": "sha256:base"},
            token=self.agent_token,
        )
        self.assertEqual(status, 201)
        proposal_id = created["proposal"]["proposalId"]

        self.main._post_json = lambda url, body: (409, {"error": "metadata_affecting_change"})
        status, result = self.request_json(
            "POST", f"/api/documents/doc-1/proposals/{proposal_id}/accept"
        )
        self.assertEqual(status, 409)
        self.assertEqual(result["reviewState"], "metadata_review_required")

        captured = {}

        def fake_post_json(url, body):
            captured["url"] = url
            captured["body"] = body
            return 200, {"projection": {"markdownHash": "sha256:new"}}

        self.main._post_json = fake_post_json
        status, result = self.request_json(
            "POST", f"/api/documents/doc-1/proposals/{proposal_id}/accept-destructive"
        )
        self.assertEqual(status, 200)
        self.assertTrue(captured["body"]["allowMetadataAffectingChange"])
        self.assertEqual(result["proposal"]["status"], "accepted")
        self.assertTrue(result["proposal"]["destructiveConfirmation"])

        audit_events = self.db.get_audit_logs("doc-1")
        destructive_events = [
            e for e in audit_events if e.get("eventType") == "block.proposal.accepted_destructive"
        ]
        self.assertEqual(len(destructive_events), 1)
        self.assertTrue(destructive_events[0]["payload"]["destructiveConfirmation"])

    def test_reject_only_changes_status_and_does_not_call_sync(self):
        status, created = self.create_proposal([
            {"blockId": "block-1", "beforeMarkdown": "old", "afterMarkdown": "new", "fingerprint": "fp-1"}
        ])
        proposal_id = created["proposal"]["proposalId"]

        def fail_if_called(*args, **kwargs):
            raise AssertionError("sync should not be called on reject")

        self.main._put_json = fail_if_called
        self.main._post_json = fail_if_called

        status, result = self.request_json(
            "POST", f"/api/documents/doc-1/proposals/{proposal_id}/reject"
        )
        self.assertEqual(status, 200)
        self.assertEqual(result["proposal"]["status"], "rejected")


if __name__ == "__main__":
    unittest.main()
