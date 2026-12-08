import os
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "apps" / "api"))
sys.path.insert(0, str(ROOT / "packages" / "py_shared"))

from auth import CurrentUser
from db import JsonDatabaseAdapter


class BrowserMarkdownCommitTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.old_env = dict(os.environ)
        os.environ["INSYNC_METADATA_STORE"] = "local"
        os.environ["INSYNC_METADATA_FILE"] = str(Path(self.tempdir.name) / "browser-markdown.json")

        import main

        self.main = main
        self.db = JsonDatabaseAdapter(str(Path(self.tempdir.name) / "browser-markdown-state.json"))
        main.db = self.db
        self.user = CurrentUser(
            user_id="human-editor",
            email="editor@example.com",
            display_name="Human Editor",
            provider="dev",
            provider_subject="editor",
            issuer="dev://insync",
            email_verified=True,
        )

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.old_env)
        self.tempdir.cleanup()

    def test_commit_fetches_live_projection_applies_proposal_and_audits(self):
        calls = []

        def fake_get_projection(doc_id):
            calls.append(("get", doc_id))
            return 200, {"markdown": "# Launch Plan", "markdownHash": "hash-current"}

        def fake_post(url, payload):
            calls.append(("post", url, payload))
            return 200, {
                "projection": {
                    "markdown": "# Launch Plan\n\nUpdated",
                    "markdownHash": "hash-result",
                    "preservationReport": {"strategy": "top_level_merge"},
                }
            }

        self.main._get_sync_markdown_projection = fake_get_projection
        self.main._post_json = fake_post

        status, response = self.main._apply_browser_markdown_commit(
            "doc-1",
            self.user,
            {"nextMarkdown": "# Launch Plan\n\nUpdated", "baseMarkdownHash": "hash-current"},
        )

        self.assertEqual(status, 200)
        self.assertEqual(calls[0], ("get", "doc-1"))
        self.assertEqual(calls[1][2]["baseMarkdownHash"], "hash-current")
        self.assertEqual(calls[1][2]["nextMarkdown"], "# Launch Plan\n\nUpdated")
        self.assertEqual(calls[1][2]["actor"]["actorType"], "human")
        self.assertEqual(response["resultMarkdownHash"], "hash-result")
        self.assertEqual(response["preservationReport"], {"strategy": "top_level_merge"})

        audit_events = self.db.get_audit_logs("doc-1")
        self.assertEqual(len(audit_events), 1)
        self.assertEqual(audit_events[0]["eventType"], "block.edited")
        self.assertEqual(audit_events[0]["actorType"], "human")
        self.assertEqual(audit_events[0]["payload"]["operation"], "browser_markdown_commit")
        self.assertEqual(audit_events[0]["payload"]["baseMarkdownHash"], "hash-current")
        self.assertEqual(audit_events[0]["payload"]["resultMarkdownHash"], "hash-result")

    def test_commit_rejects_stale_browser_base_hash_before_apply(self):
        calls = []

        def fake_get_projection(doc_id):
            calls.append(("get", doc_id))
            return 200, {"markdown": "# Current", "markdownHash": "hash-current"}

        def fake_post(url, payload):
            calls.append(("post", url, payload))
            return 200, {}

        self.main._get_sync_markdown_projection = fake_get_projection
        self.main._post_json = fake_post

        status, response = self.main._apply_browser_markdown_commit(
            "doc-1",
            self.user,
            {"nextMarkdown": "# Mine", "baseMarkdownHash": "hash-stale"},
        )

        self.assertEqual(status, 409)
        self.assertEqual(response["error"], "stale_markdown_commit")
        self.assertEqual(calls, [("get", "doc-1")])
        self.assertEqual(self.db.get_audit_logs("doc-1"), [])

    def test_commit_rejects_empty_markdown_before_sync(self):
        def fake_get_projection(doc_id):
            raise AssertionError("sync projection should not be fetched for invalid payload")

        self.main._get_sync_markdown_projection = fake_get_projection

        status, response = self.main._apply_browser_markdown_commit(
            "doc-1",
            self.user,
            {"nextMarkdown": "   "},
        )

        self.assertEqual(status, 400)
        self.assertEqual(response["error"], "nextMarkdown_required")


if __name__ == "__main__":
    unittest.main()
