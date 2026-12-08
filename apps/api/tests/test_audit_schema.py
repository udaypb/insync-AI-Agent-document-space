import sys
import unittest
from pathlib import Path


API_DIR = Path(__file__).resolve().parents[1]
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

from audit_schema import AgentActor, HumanActor, agent_actor_from_context, make_audit_event


class AuditSchemaTests(unittest.TestCase):
    def test_mcp_token_events_are_canonical_and_redactable_by_id(self):
        actor = HumanActor(userId="usr-owner", displayName="Owner")
        event = make_audit_event(
            "mcp.token.created",
            "doc-1",
            actor,
            {
                "tokenId": "temp_agt_secret-token-value",
                "workspaceId": "ws-1",
                "expiresAt": "2026-08-14T12:00:00+00:00",
            },
            event_id="event-1",
        )

        self.assertEqual(event["eventType"], "mcp.token.created")
        self.assertEqual(event["actorKey"], "HUMAN#usr-owner")
        self.assertEqual(event["action"], "Created MCP token.")
        self.assertEqual(event["payload"]["workspaceId"], "ws-1")

    def test_direct_mcp_write_keeps_agent_identity_separate(self):
        actor = AgentActor(
            agentId="agent-1",
            agentType="codex",
            modelName="gpt-5.6",
            displayName="Codex Agent",
            cap="edit",
        )
        event = make_audit_event(
            "mcp.direct_write",
            "doc-1",
            actor,
            {"operation": "apply_markdown", "appliedCount": 1},
            event_id="event-2",
        )

        self.assertEqual(event["actorType"], "agent")
        self.assertEqual(event["actor"]["agentId"], "agent-1")
        self.assertEqual(event["actor"]["displayName"], "Codex Agent")
        self.assertEqual(event["actorKey"], "AGENT#agent-1")
        self.assertEqual(event["action"], "Agent wrote directly.")

    def test_agent_event_snapshots_persona_and_connection_provenance(self):
        actor = agent_actor_from_context({
            "agentId": "prof-123", "displayName": "Research persona",
            "connectionId": "conn-456", "connectionCreatedAt": "2026-11-01T10:00:00Z",
            "agentProfileId": "prof-123", "personaName": "Research persona",
        })
        event = make_audit_event("comment.created", "doc-1", actor, {"commentId": "comment-1"})
        self.assertEqual(event["actor"]["connectionId"], "conn-456")
        self.assertEqual(event["actor"]["connectionCreatedAt"], "2026-11-01T10:00:00Z")
        self.assertEqual(event["actor"]["agentProfileId"], "prof-123")
        self.assertEqual(event["actor"]["personaName"], "Research persona")
        self.assertEqual(event["actor"]["integrationType"], "connector")

    def test_quick_link_audit_does_not_invent_a_connected_persona(self):
        actor = agent_actor_from_context({"agentId": "doclink:read:doc-1", "displayName": "Quick link"})
        event = make_audit_event("comment.created", "doc-1", actor, {})
        self.assertEqual(event["actor"]["integrationType"], "quick_link")
        self.assertIsNone(event["actor"]["connectionId"])
        self.assertIsNone(event["actor"]["agentProfileId"])


if __name__ == "__main__":
    unittest.main()
