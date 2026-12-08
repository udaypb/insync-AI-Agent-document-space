import unittest
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "apps" / "api"))
sys.path.insert(0, str(ROOT / "packages" / "py_shared"))

from db import JsonDatabaseAdapter
from insync_shared.demo_documents import DemoDocument


class ResourceMoveTests(unittest.TestCase):
    def setUp(self):
        self.db = JsonDatabaseAdapter("/tmp/insync-unused-resource-move-test.json")
        self.db.data["folders"] = [
            {"folderId": "parent", "workspaceId": "ws-a", "parentFolderId": None, "name": "Parent"},
            {"folderId": "child", "workspaceId": "ws-a", "parentFolderId": "parent", "name": "Child"},
        ]
        self.db.data["documents"] = [
            DemoDocument("ws-a", "doc-1", "Doc", "now", "now", "", "child"),
        ]

    def test_document_move_updates_workspace_and_folder(self):
        self.db.move_document("ws-a", "doc-1", "ws-b", None)

        document = self.db.get_document_by_id("doc-1")
        self.assertEqual(document.workspace_id, "ws-b")
        self.assertIsNone(document.folder_id)

    def test_folder_move_cascades_to_descendants_and_documents(self):
        self.db.move_folder_tree("ws-a", "parent", "ws-b", None)

        self.assertTrue(all(folder["workspaceId"] == "ws-b" for folder in self.db.data["folders"]))
        self.assertEqual(self.db.get_document_by_id("doc-1").workspace_id, "ws-b")
        self.assertEqual(self.db.get_document_by_id("doc-1").folder_id, "child")

    def test_workspace_document_and_review_state_survive_json_reload(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "metadata.json"
            db = JsonDatabaseAdapter(str(path))
            db.create_workspace({"workspaceId": "ws-new", "ownerId": "usr-demo", "name": "New Workspace"})
            db.create_folder({"folderId": "folder-1", "workspaceId": "ws-new", "parentFolderId": None, "name": "Specs"})
            db.create_document(DemoDocument("ws-new", "doc-new", "Launch Plan", "created", "updated", "# Launch Plan", "folder-1"))
            db.add_comment("doc-new", {"commentId": "comment-1", "body": "Add security review"})
            db.add_proposal("doc-new", {"proposalId": "proposal-1", "status": "pending"})
            db.add_collaborator("doc-new", {"userId": "usr-reviewer", "role": "commenter", "addedAt": "now"})
            db.set_acl("doc-new", "usr-reviewer", "commenter")

            reloaded = JsonDatabaseAdapter(str(path))

            self.assertEqual(reloaded.get_workspace_by_id("ws-new")["ownerId"], "usr-demo")
            self.assertEqual(reloaded.get_folders_by_workspace("ws-new")[0]["folderId"], "folder-1")
            document = reloaded.get_document_by_id("doc-new")
            self.assertEqual(document.title, "Launch Plan")
            self.assertEqual(document.workspace_id, "ws-new")
            self.assertEqual(document.folder_id, "folder-1")
            self.assertEqual(reloaded.get_comments("doc-new")[0]["commentId"], "comment-1")
            self.assertEqual(reloaded.get_proposals("doc-new")[0]["proposalId"], "proposal-1")
            self.assertEqual(reloaded.get_collaborators("doc-new")[0]["userId"], "usr-reviewer")
            self.assertEqual(reloaded.get_acl()["doc-new"]["usr-reviewer"], "commenter")


if __name__ == "__main__":
    unittest.main()
