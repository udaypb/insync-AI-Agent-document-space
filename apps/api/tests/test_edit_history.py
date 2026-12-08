import sys
import tempfile
import unittest
from pathlib import Path


API_DIR = Path(__file__).resolve().parents[1]
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

from db import DynamoDbDatabaseAdapter, JsonDatabaseAdapter
from main import _actor_snapshot_for_edit, _audit_event_with_sync_diff, _line_changes_from_diff


class FakeAuditTable:
    def __init__(self):
        self.update_calls = []

    def update_item(self, **kwargs):
        self.update_calls.append(kwargs)
        return {
            "Attributes": {
                "id": "event-1",
                "createdAt": "2026-07-01T17:00:00+00:00",
                "bucketVersion": 2,
            }
        }


class EditHistoryPersistenceTests(unittest.TestCase):
    def test_dynamo_history_query_reads_all_pages(self):
        class PagedTable:
            def __init__(self): self.calls = []
            def query(self, **kwargs):
                self.calls.append(kwargs)
                if len(self.calls) == 1:
                    return {'Items': [{'PK': 'DOCUMENT#doc', 'SK': 'AUDIT#1', 'id': 'one'}],
                            'LastEvaluatedKey': {'PK': 'DOCUMENT#doc', 'SK': 'AUDIT#1'}}
                return {'Items': [{'PK': 'DOCUMENT#doc', 'SK': 'AUDIT#2', 'id': 'two'}]}
        adapter = object.__new__(DynamoDbDatabaseAdapter)
        adapter.table = PagedTable()
        self.assertEqual([item['id'] for item in adapter.get_audit_logs('doc')], ['one', 'two'])
        self.assertIn('ExclusiveStartKey', adapter.table.calls[1])

    def test_direct_agent_write_keeps_exact_sync_diff_and_actor(self):
        event = {
            "id": "event-1", "createdAt": "2026-07-01T17:00:00+00:00",
            "actor": {"actorType": "agent", "agentId": "agent-1", "displayName": "Research Agent"},
        }
        diff = [
            {"operation": "equal", "value": "# Title\n", "newIndex": 0, "oldIndex": 0},
            {"operation": "insert", "value": "new line\n", "newIndex": 1},
        ]
        result = _audit_event_with_sync_diff(event, {"projection": {"auditDiff": diff}})
        self.assertEqual(result["diff"], diff)
        self.assertEqual(result["actor"]["agentId"], "agent-1")
        self.assertEqual(result["diff"][1]["newIndex"], 1)
        self.assertEqual(result["diffDetail"], "complete")

    def test_missing_or_oversized_diff_never_claims_precise_highlights(self):
        event = {"id": "event-1", "createdAt": "2026-07-01T17:00:00+00:00", "actor": {"actorType": "agent", "agentId": "a"}}
        self.assertEqual(_audit_event_with_sync_diff(dict(event), {})["diffDetail"], "unavailable")
        oversized = {"auditDiff": [{"operation": "insert", "value": "x" * 130_000}]}
        result = _audit_event_with_sync_diff(dict(event), oversized)
        self.assertEqual(result["diffDetail"], "size_limit")
        self.assertNotIn("diff", result)

    def test_line_changes_split_diff_and_attach_actor_metadata(self):
        actor = _actor_snapshot_for_edit({
            "actorType": "agent",
            "actorId": "agent-1",
            "agentName": "Codex Agent",
            "modelName": "gpt-5.6",
        })
        line_changes = _line_changes_from_diff(
            [
                {"operation": "equal", "value": "same"},
                {"operation": "insert", "value": "first\nsecond", "newIndex": 4},
                {"operation": "delete", "value": "old", "oldIndex": 2},
            ],
            actor,
            "2026-07-01T17:00:05+00:00",
            "bucket-1",
            "event-1",
        )

        self.assertEqual([line["text"] for line in line_changes], ["first", "second", "old"])
        self.assertEqual([line["operation"] for line in line_changes], ["insert", "insert", "delete"])
        self.assertEqual(line_changes[0]["actorDisplayName"], "Codex Agent")
        self.assertEqual(line_changes[0]["actor"]["displayName"], "Codex Agent")
        self.assertEqual(line_changes[0]["actor"]["agentName"], "Codex Agent")
        self.assertEqual(line_changes[0]["changedAt"], "2026-07-01T17:00:05+00:00")
        self.assertEqual(line_changes[0]["bucketId"], "bucket-1")
        self.assertEqual(line_changes[0]["eventId"], "event-1")

    def test_dynamo_edit_bucket_uses_one_direct_conditional_key(self):
        adapter = object.__new__(DynamoDbDatabaseAdapter)
        adapter.table = FakeAuditTable()
        result = adapter.upsert_edit_audit(
            "doc-1",
            "bucket-1",
            {
                "id": "event-1",
                "createdAt": "2026-07-01T17:00:00+00:00",
                "bucketVersion": 2,
                "action": "Edited",
            },
        )
        self.assertEqual(result["id"], "event-1")
        call = adapter.table.update_calls[0]
        self.assertEqual(
            call["Key"],
            {"PK": "DOCUMENT#doc-1", "SK": "AUDIT#EDIT#bucket-1"},
        )
        self.assertIn("bucketVersion <=", call["ConditionExpression"])

    def test_audit_history_survives_adapter_reload_and_bucket_update(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "metadata.json"
            adapter = JsonDatabaseAdapter(str(path))
            event = {
                "id": "event-1",
                "sessionId": "bucket-1",
                "bucketId": "bucket-1",
                "actorId": "user-1",
                "name": "User One",
                "action": "Added: \"first\"",
                "status": "done",
                "createdAt": "2026-07-01T17:00:00+00:00",
                "lastEditedAt": "2026-07-01T17:00:05+00:00",
                "diff": [{"operation": "insert", "value": "first"}],
            }
            created = adapter.upsert_edit_audit("doc-1", "bucket-1", event)
            updated = adapter.upsert_edit_audit(
                "doc-1", "bucket-1", {
                    **created,
                    "action": "Added: \"second\"",
                    "diff": [],
                    "lineChanges": [],
                    "lastEditedAt": "2026-07-01T17:00:15+00:00",
                    "bucketVersion": 2,
                }
            )
            self.assertEqual(created["id"], updated["id"])
            self.assertEqual(created["createdAt"], updated["createdAt"])
            self.assertEqual(updated["diff"], [])
            self.assertEqual(updated["lineChanges"], [])
            stale = adapter.upsert_edit_audit(
                "doc-1", "bucket-1", {**updated, "action": "stale", "bucketVersion": 1}
            )
            self.assertEqual(stale["action"], 'Added: "second"')

            reloaded = JsonDatabaseAdapter(str(path))
            events = reloaded.get_audit_logs("doc-1")
            self.assertEqual(len(events), 1)
            self.assertEqual(events[0]["id"], "event-1")
            self.assertEqual(events[0]["action"], 'Added: "second"')
            self.assertEqual(events[0]["bucketVersion"], 2)
            self.assertEqual(
                reloaded.get_audit_event_by_session("doc-1", "bucket-1")["id"],
                "event-1",
            )

    def test_delete_is_persisted(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "metadata.json"
            adapter = JsonDatabaseAdapter(str(path))
            adapter.add_audit_log(
                "doc-1",
                {"id": "event-1", "sessionId": "bucket-1", "createdAt": "now"},
            )
            adapter.delete_audit_event("doc-1", "event-1")

            reloaded = JsonDatabaseAdapter(str(path))
            self.assertEqual(reloaded.get_audit_logs("doc-1"), [])


if __name__ == "__main__":
    unittest.main()
