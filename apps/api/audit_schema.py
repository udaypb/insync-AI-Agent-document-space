from __future__ import annotations
from dataclasses import dataclass, asdict
from typing import Literal, Optional
import uuid
from datetime import datetime, timezone


@dataclass
class HumanActor:
    actorType: Literal["human"] = "human"
    userId: str = ""
    displayName: str = "Unknown"
    email: Optional[str] = None
    sessionId: str = ""


@dataclass
class AgentActor:
    actorType: Literal["agent"] = "agent"
    agentId: str = ""
    agentType: str = "unknown"
    modelName: Optional[str] = None
    displayName: str = "Agent"
    cap: str = "read"
    sessionId: Optional[str] = None
    humanOwner: Optional[str] = None
    # Immutable provenance snapshot. Missing values are explicit for legacy or
    # quick-link access, which has no registered integration/persona identity.
    connectionId: Optional[str] = None
    connectionCreatedAt: Optional[str] = None
    agentProfileId: Optional[str] = None
    personaName: Optional[str] = None
    integrationType: Literal["connector", "quick_link", "legacy"] = "legacy"


def actor_to_dict(actor: HumanActor | AgentActor) -> dict:
    provenance_fields = {"connectionId", "connectionCreatedAt", "agentProfileId", "personaName"}
    return {k: v for k, v in asdict(actor).items() if v is not None or k in provenance_fields}


_EVENT_TYPE_TO_ACTION = {
    "agent.connected": "Agent connected.",
    "block.edited": "Edited the document.",
    "block.proposed": "Proposed an edit.",
    "block.proposal.accepted": "Accepted an agent proposal.",
    "block.proposal.rejected": "Rejected an agent proposal.",
    "comment.created": "Added a comment.",
    "comment.reply": "Replied to comment.",
    "comment.resolved": "Resolved a comment.",
    "document.created": "Created the document.",
    "document.deleted": "Deleted the document.",
    "document.shared": "Shared the document.",
    "document.access.revoked": "Revoked access.",
    "workspace.shared": "Shared the workspace.",
    "workspace.access.revoked": "Revoked workspace access.",
    "folder.shared": "Shared the folder.",
    "folder.access.revoked": "Revoked folder access.",
    "grant.created": "Granted access.",
    "grant.revoked": "Revoked access.",
    "mcp.direct_write": "Agent wrote directly.",
    "mcp.token.created": "Created MCP token.",
    "mcp.token.reused": "Reused MCP token.",
    "mcp.token.revoked": "Revoked MCP token.",
    "permission.changed": "Changed permissions.",
}


def make_audit_event(
    event_type: str,
    document_id: str,
    actor: HumanActor | AgentActor,
    payload: dict,
    event_id: str | None = None,
) -> dict:
    """Create a canonical audit event dict ready for db.add_audit_log."""
    now = datetime.now(timezone.utc).isoformat()
    eid = event_id or str(uuid.uuid4())
    actor_dict = actor_to_dict(actor)
    legacy_actor_id = actor.userId if actor.actorType == "human" else actor.agentId
    return {
        # Canonical new fields
        "eventId": eid,
        "eventType": event_type,
        "documentId": document_id,
        "actor": actor_dict,
        "timestamp": now,
        "payload": payload,
        # actorKey for ActorAuditIndex GSI
        "actorKey": f"HUMAN#{actor.userId}" if actor.actorType == "human" else f"AGENT#{actor.agentId}",
        # Legacy flat fields — keep for backward compat with frontend history-model.ts
        "id": eid,
        "actorType": actor.actorType,
        "actorId": legacy_actor_id,
        "name": actor.displayName,
        "createdAt": now,
        "action": _EVENT_TYPE_TO_ACTION.get(event_type, event_type),
        "type": "agent" if actor.actorType == "agent" else "human",
    }


def agent_actor_from_context(actor_ctx: dict) -> AgentActor:
    """Build an AgentActor from an _agent_context_from_request result dict."""
    agent_id = actor_ctx.get("agentId", actor_ctx.get("actorId", ""))
    integration_type = actor_ctx.get("integrationType") or (
        "connector" if actor_ctx.get("connectionId") else
        "quick_link" if str(agent_id).startswith("doclink:") else "legacy"
    )
    return AgentActor(
        agentId=agent_id,
        agentType=actor_ctx.get("agentType", "unknown"),
        modelName=actor_ctx.get("modelName"),
        displayName=actor_ctx.get("displayName", actor_ctx.get("agentName", "Agent")),
        cap=actor_ctx.get("cap", "read"),
        sessionId=actor_ctx.get("sessionId"),
        humanOwner=actor_ctx.get("humanOwnerUserId", actor_ctx.get("humanOwner")),
        connectionId=actor_ctx.get("connectionId"),
        connectionCreatedAt=actor_ctx.get("connectionCreatedAt"),
        agentProfileId=actor_ctx.get("agentProfileId"),
        personaName=actor_ctx.get("personaName"),
        integrationType=integration_type,
    )
