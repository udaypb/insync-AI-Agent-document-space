from __future__ import annotations

import os
import sys
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "packages" / "py_shared"))

import json
import re
import hashlib
from datetime import datetime, timezone, timedelta
import uuid
import urllib.parse
import urllib.request
import urllib.error
import secrets

from insync_shared.http import JsonHandler
from insync_shared.demo_documents import DemoDocument, DEMO_DOCUMENTS
from db import DynamoDbDatabaseAdapter, JsonDatabaseAdapter
from auth import AuthError, AuthService, CurrentUser
from audit_schema import (
    HumanActor, AgentActor, make_audit_event, actor_to_dict,
    agent_actor_from_context,
)
import os
table_name = os.environ.get("TABLE_NAME", "InsyncMetadataTable")
if os.environ.get("INSYNC_METADATA_STORE", "").lower() == "local":
    db = JsonDatabaseAdapter(os.environ.get("INSYNC_METADATA_FILE", "apps/api/.metadata-store.json"))
else:
    db = DynamoDbDatabaseAdapter(table_name)
import threading
import time

SYNC_URL = os.environ.get("SYNC_URL", "http://localhost:4001").rstrip("/")
BASE_URL = os.environ.get("BASE_URL", "http://localhost:4000").rstrip("/")
RESOURCE_URL = os.environ.get("MCP_URL", BASE_URL).rstrip("/")
WEB_URL = os.environ.get("WEB_URL", "http://localhost:3000").rstrip("/")
ALLOW_UNSIGNED_DOCLINKS = os.environ.get("INSYNC_ALLOW_UNSIGNED_DOCLINKS", "").lower() in {"1", "true", "yes"}

from connector_auth import (
    ConnectorError, ConnectorService, connection_display_name, connector_record_display_name,
)
from oauth import OAuthService, OAuthError

connector_svc = ConnectorService(db)
oauth_svc = OAuthService(connector_svc, BASE_URL, RESOURCE_URL, WEB_URL)
auth_svc = AuthService(db)

# Mutable list for the live application — seeded from demo fixtures


# In-memory workspaces store


# In-memory folders store


# In-memory comment store: documentId -> list of comment dicts


# In-memory proposals store: documentId -> list of proposal dicts


# In-memory audit log store: documentId -> list of audit event dicts


# In-memory ACL store: nodeId -> { actorId: permission }




def _legacy_event_type_for_message(message: str, actor_type: str) -> str:
    text = message.lower()
    if "created the document" in text:
        return "document.created"
    if "deleted the document" in text:
        return "document.deleted"
    if "changed" in text and " role to " in text:
        return "permission.changed"
    if "granted" in text and ("membership" in text or "access" in text):
        return "grant.created"
    if "revoked" in text and ("membership" in text or "access" in text):
        return "grant.revoked"
    if "deleted a comment" in text:
        return "comment.deleted"
    if "edited a comment" in text:
        return "comment.edited"
    if actor_type == "agent":
        return "mcp.direct_write"
    return "document.shared"


def log_audit_event(doc_id: str, actor_dict: dict, message: str, metadata: dict | None = None):
    """Legacy wrapper — builds a canonical event from the old flat actor dict."""
    if actor_dict.get("actorType") == "agent":
        actor = agent_actor_from_context(actor_dict)
        event_type = _legacy_event_type_for_message(message, "agent")
    else:
        actor = HumanActor(
            userId=actor_dict.get("userId", actor_dict.get("actorId", "demo-user")),
            displayName=actor_dict.get("displayName", actor_dict.get("name", "User")),
        )
        event_type = _legacy_event_type_for_message(message, "human")
    event = make_audit_event(event_type, doc_id, actor, {"legacy": True, "message": message, **(metadata or {})})
    event["action"] = message
    db.add_audit_log(doc_id, event)


_ROLE_RANK = {"viewer": 0, "commenter": 1, "editor": 2, "owner": 3}

# Roles each caller level is allowed to grant/change to (chain sharing)
_GRANTABLE_ROLES: dict[str, list[str]] = {
    "owner":     ["editor", "commenter", "viewer"],
    "editor":    ["commenter", "viewer"],
    "commenter": ["commenter", "viewer"],
    "viewer":    ["viewer"],
}

def _resource_display_name(resource_type: str, resource_id: str) -> str:
    if resource_type == "workspace":
        workspace = db.get_workspace_by_id(resource_id)
        return workspace.get("name", "Workspace") if workspace else "Workspace"
    if resource_type == "folder":
        folder = db.get_folder_by_id(resource_id)
        return folder.get("name", "Folder") if folder else "Folder"
    document = db.get_document_by_id(resource_id)
    return document.title if document else "Document"


def _resource_audit_doc_id(resource_type: str, resource_id: str) -> str:
    if resource_type == "document":
        return resource_id
    return f"{resource_type}:{resource_id}"


def _resource_actor(current_user: CurrentUser | None, session_token: str) -> HumanActor:
    if current_user:
        return HumanActor(userId=current_user.user_id, displayName=current_user.display_name, email=current_user.email)
    return HumanActor(userId=session_token, displayName=session_token)


def _direct_resource_role(resource_type: str, resource_id: str, user_id: str) -> str | None:
    grant = next((g for g in db.get_resource_grants(resource_type, resource_id) if g.get("userId") == user_id), None)
    return grant.get("role", "viewer") if grant else None


def _workspace_role(workspace_id: str, user_id: str) -> str | None:
    workspace = db.get_workspace_by_id(workspace_id)
    if not workspace:
        return None
    if workspace.get("ownerId") == user_id or workspace.get("workspaceId") == user_id:
        return "owner"
    return _direct_resource_role("workspace", workspace_id, user_id)


def _is_child_folder(parent_folder_id: str, candidate_folder_id: str) -> bool:
    if parent_folder_id == candidate_folder_id:
        return True
    folder = db.get_folder_by_id(candidate_folder_id)
    seen = set()
    while folder and folder.get("parentFolderId"):
        ancestor_id = folder.get("parentFolderId")
        if ancestor_id == parent_folder_id:
            return True
        if ancestor_id in seen:
            return False
        seen.add(ancestor_id)
        folder = db.get_folder_by_id(ancestor_id)
    return False


def _folder_role(folder_id: str, user_id: str) -> tuple[dict | None, str | None]:
    folder = db.get_folder_by_id(folder_id)
    if not folder:
        return None, None
    workspace_role = _workspace_role(folder.get("workspaceId", ""), user_id)
    if workspace_role:
        return folder, workspace_role
    role = _direct_resource_role("folder", folder_id, user_id)
    seen: set[str] = set()
    cursor = folder
    while cursor and cursor.get("parentFolderId"):
        ancestor_id = cursor.get("parentFolderId")
        if not ancestor_id or ancestor_id in seen:
            break
        seen.add(ancestor_id)
        cursor = db.get_folder_by_id(ancestor_id, folder.get("workspaceId", ""))
        if not cursor:
            break
        role = _best_role(role, _direct_resource_role("folder", ancestor_id, user_id))
    return folder, role


def _best_role(*roles: str | None) -> str | None:
    best = None
    for role in roles:
        if role and (best is None or _ROLE_RANK.get(role, -1) > _ROLE_RANK.get(best, -1)):
            best = role
    return best


def _get_doc_access(session_token: str, doc_id: str, user_id: str | None = None):
    """Returns (doc, role) where role is 'owner'|'editor'|'commenter'|'viewer'|None.
    session_token is a legacy parameter name; authenticated paths pass the internal userId.
    """
    d = db.get_document_by_id(doc_id)
    if not d:
        return None, None
    ws = db.get_workspace_by_id(d.workspace_id)
    if ws:
        owner_id = ws.get("ownerId")
        callers = {session_token, user_id} - {None, ""}
        if owner_id and owner_id in callers:
            return d, "owner"
        workspace_role = _best_role(*(_direct_resource_role("workspace", d.workspace_id, caller) for caller in callers))
    else:
        workspace_role = None
    collabs = db.get_collaborators(doc_id)
    callers = {session_token, user_id} - {None, ""}
    collab = next((c for c in collabs if c.get("userId") in callers), None)
    direct_role = next((_direct_resource_role("document", doc_id, caller) for caller in callers), None)
    folder_role = None
    folder_id = getattr(d, "folder_id", None)
    seen_folders: set[str] = set()
    while folder_id and folder_id not in seen_folders:
        folder = db.get_folder_by_id(folder_id, d.workspace_id)
        if not folder:
            break
        seen_folders.add(folder_id)
        folder_role = _best_role(folder_role, *(_direct_resource_role("folder", folder_id, caller) for caller in callers))
        folder_id = folder.get("parentFolderId")
    return d, _best_role(
        workspace_role,
        folder_role,
        direct_role,
        collab.get("role", "viewer") if collab else None,
    )


def _require_doc_access(handler, session_token, doc_id, min_role="viewer"):
    """Returns (doc, role) or sends 403/404 and returns (None, None)."""
    doc, role = _get_doc_access(session_token, doc_id, session_token)
    if doc is None:
        handler.send_json(404, {"error": "not_found"})
        return None, None
    if role is None or _ROLE_RANK.get(role, -1) < _ROLE_RANK[min_role]:
        handler.send_json(403, {"error": "forbidden"})
        return None, None
    return doc, role


def _require_proposal_decision_access(handler, current_user: CurrentUser, doc_id: str):
    """Proposal decisions resolve review state; accepting can also mutate CRDT content."""
    return _require_doc_access(handler, current_user.user_id, doc_id, "editor")


def _thread_message(reply: dict) -> dict:
    reply_id = reply.get("replyId") or reply.get("messageId") or f"reply-{uuid.uuid4().hex[:8]}"
    return {
        **reply,
        "replyId": reply_id,
        "messageId": reply.get("messageId") or reply_id,
    }


def _comment_thread_record(comment: dict) -> dict:
    thread_id = comment.get("threadId") or comment.get("commentId")
    return {
        **comment,
        "threadId": thread_id,
        "thread": [_thread_message(reply) for reply in comment.get("thread", [])],
    }


# Virtual User Pool: Pre-allocated Google Auth identities for Agents
virtual_user_pool = [
    {"userId": "vuser-1", "displayName": "Agent Identity (PM)", "role": "product_manager", "inUseBy": None},
    {"userId": "vuser-2", "displayName": "Agent Identity (Editor)", "role": "editor", "inUseBy": None},
    {"userId": "vuser-3", "displayName": "Agent Identity (Viewer)", "role": "viewer", "inUseBy": None},
]

# Pending auth leases awaiting human confirmation
pending_auth_leases = {}

# Active agent tokens
active_agent_tokens = {}

# Revoked doclink tokens — set of "doclink:{cap}:{docId}" strings.
# Populated when an owner removes an agent session from the collaborators table.
# Checked in _validate_agent_token before any doclink: token is honoured.
# In-memory only; survives for the lifetime of the process.
# For persistence across restarts, entries are also written to DynamoDB as
# DOCUMENT#{docId} / REVOKED_LINK#{cap} items.
revoked_doclinks: set[str] = set()

# Seed demo comments for immediate UI testing

DEFAULT_MCP_DEMO_SCOPES = {
    "documents:list",
    "documents:read",
    "documents:comment",
    "documents:propose_edit",
}

DOCLINK_CAP_RANK = {"read": 0, "comment": 1, "propose_edit": 2, "edit": 3}
DOCLINK_SCOPES_BY_CAP = {
    "read": ["documents:read"],
    "comment": ["documents:read", "documents:comment"],
    "propose_edit": ["documents:read", "documents:comment", "documents:propose_edit"],
    "edit": ["documents:read", "documents:comment", "documents:propose_edit", "documents:write"],
}
SAFE_DOCUMENT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")
QUICK_LINK_TOKEN_RE = re.compile(r"^temp_agt_[A-Za-z0-9_-]{16,128}$")
QUICK_LINK_CREDENTIAL_RE = re.compile(r"^temp_agt_(ql_[a-f0-9]{32})_[A-Za-z0-9_-]{32,}$")
SAFE_BLOCK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")


def _is_safe_document_id(value: str) -> bool:
    return bool(SAFE_DOCUMENT_ID_RE.fullmatch(value or ""))


def _is_safe_quick_link_token(value: str) -> bool:
    return bool(QUICK_LINK_TOKEN_RE.fullmatch(value or ""))


def _quick_link_public_id(token_id: str | None) -> str | None:
    if not token_id:
        return None
    # Old records used the bearer itself as tokenId and as the database key.
    return f"legacy-{hashlib.sha256(token_id.encode()).hexdigest()[:32]}" if token_id.startswith("temp_agt_") else token_id


def _quick_link_record_for_bearer(bearer: str) -> dict | None:
    if not _is_safe_quick_link_token(bearer):
        return None
    match = QUICK_LINK_CREDENTIAL_RE.fullmatch(bearer)
    if match:
        record = db.get_doc_token(match.group(1))
        if record and record.get("tokenHash") and secrets.compare_digest(
            record["tokenHash"], hashlib.sha256(bearer.encode()).hexdigest()
        ):
            return record
        return None
    # Existing quick links have no hash and must keep working until revoked.
    record = db.get_doc_token(bearer)
    return record if record and not record.get("tokenHash") else None


def _public_quick_link_audit_event(event: dict) -> dict:
    if not event.get("eventType", "").startswith("quick_link."):
        return event

    token_fields = {"tokenId", "oldTokenId", "activeTokenId", "credentialId", "secret", "bearer", "token"}

    def sanitize(value):
        if isinstance(value, dict):
            return {
                key: _quick_link_public_id(item)
                if key in token_fields and isinstance(item, str) and _is_safe_quick_link_token(item)
                else sanitize(item)
                for key, item in value.items()
            }
        if isinstance(value, list):
            return [sanitize(item) for item in value]
        return value

    return sanitize(event)


def _is_safe_block_id(value: str) -> bool:
    return bool(SAFE_BLOCK_ID_RE.fullmatch(value or ""))


def _doclink_get_document_id(parts: list[str]) -> str | None:
    """Return the scoped document id for GET routes that doclink agents may read."""
    if len(parts) == 4 and parts[1] == "api" and parts[2] == "documents":
        return parts[3]
    if (
        len(parts) == 5
        and parts[1] == "api"
        and parts[2] == "documents"
        and parts[4] in {"comments", "proposals", "collaborators"}
    ):
        return parts[3]
    return None


def _markdown_fingerprint(value: str) -> str:
    normalized = value.replace("\r\n", "\n").rstrip()
    return f"sha256:{hashlib.sha256(normalized.encode('utf-8')).hexdigest()}"


def _result_markdown_hash(sync_payload: dict) -> str | None:
    projection = sync_payload.get("projection")
    if isinstance(projection, dict) and isinstance(projection.get("markdownHash"), str):
        return projection.get("markdownHash")
    if isinstance(sync_payload.get("markdownHash"), str):
        return sync_payload.get("markdownHash")
    return None


def _audit_event_with_sync_diff(event: dict, sync_payload: dict) -> dict:
    """Attach only the trusted sync mutation's bounded document diff.

    The audit row remains present when an older sync process cannot provide
    detail or the result is too large for a single metadata-store item.
    """
    projection = sync_payload.get("projection")
    source = projection if isinstance(projection, dict) else sync_payload
    raw_diff = source.get("auditDiff")
    if not isinstance(raw_diff, list):
        event["diffDetail"] = "unavailable"
        return event
    diff = []
    for chunk in raw_diff:
        if not isinstance(chunk, dict) or chunk.get("operation") not in {"insert", "delete", "equal"} or not isinstance(chunk.get("value"), str):
            event["diffDetail"] = "unavailable"
            return event
        item = {"operation": chunk["operation"], "value": chunk["value"]}
        for key in ("oldIndex", "newIndex"):
            value = chunk.get(key, chunk.get("old_index" if key == "oldIndex" else "new_index"))
            if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
                item[key] = value
        diff.append(item)
    if len(json.dumps(diff, ensure_ascii=False).encode("utf-8")) > 120_000:
        event["diffDetail"] = "size_limit"
        return event
    event["diff"] = diff
    event["diffDetail"] = "complete"
    return event


def _preservation_report(sync_payload: dict) -> dict | None:
    projection = sync_payload.get("projection")
    if isinstance(projection, dict) and isinstance(projection.get("preservationReport"), dict):
        return projection.get("preservationReport")
    if isinstance(sync_payload.get("preservationReport"), dict):
        return sync_payload.get("preservationReport")
    return None


def _metadata_review_required(sync_payload: dict) -> bool:
    error = sync_payload.get("error")
    if error in {"metadata_affecting_change", "metadata_review_required"}:
        return True
    preservation = _preservation_report(sync_payload) or {}
    if preservation.get("metadataReviewRequired") is True:
        return True
    if preservation.get("blockedReason") == "metadata_affecting_change":
        return True
    warnings = preservation.get("metadataWarnings")
    return isinstance(warnings, list) and len(warnings) > 0


def _apply_block_patches(doc_id: str, patches: list, allow_destructive: bool) -> tuple:
    """Apply block_patches proposal patches via stable blockId + fingerprint.

    Returns (patch_errors, apply_results). The sync block-by-id endpoint has
    no metadata-affecting-change override today (only the full-document
    apply-markdown-proposal path does), so allow_destructive cannot actually
    unblock a metadata conflict here — it only changes the error reported so
    callers know the destructive-confirmation attempt was rejected for a
    reason distinct from an ordinary conflict.
    """
    patch_errors: list = []
    apply_results: list = []
    for patch in patches:
        block_id = patch["blockId"]
        put_body = {"nextMarkdown": patch["afterMarkdown"], "expectedFingerprint": patch["fingerprint"]}
        sync_status, sync_payload = _put_json(
            f"{SYNC_URL}/documents/{urllib.parse.quote(doc_id)}/blocks/by-id/{urllib.parse.quote(block_id)}",
            put_body,
        )
        if sync_status == 409:
            metadata_required = _metadata_review_required(sync_payload)
            patch_errors.append({
                "blockId": block_id,
                "error": (
                    "destructive_accept_unsupported_for_block_patches"
                    if metadata_required and allow_destructive
                    else "metadata_review_required" if metadata_required else "block_changed"
                ),
                "metadataReviewRequired": metadata_required,
                "detail": sync_payload,
            })
        elif sync_status < 200 or sync_status >= 300:
            patch_errors.append({"blockId": block_id, "error": "sync_apply_failed", "status": sync_status})
        else:
            apply_results.append(sync_payload)
    return patch_errors, apply_results


def _proposal_metadata_policy(payload: dict) -> dict:
    compiler_report = payload.get("compilerReport")
    semantic_intent = payload.get("semanticIntent")
    if isinstance(compiler_report, dict):
        return {
            "reviewState": "ready_for_review",
            "metadataPolicy": compiler_report.get("metadataPolicy") or "carry_forward_text_span_metadata",
            "compilerReport": compiler_report,
        }
    if isinstance(semantic_intent, dict) and semantic_intent.get("operation") == "replace_text":
        return {
            "reviewState": "ready_for_review",
            "metadataPolicy": "carry_forward_text_span_metadata",
            "semanticIntent": semantic_intent,
        }
    return {
        "reviewState": "ready_for_review",
        "metadataPolicy": "sync_compiler_enforced",
    }


def _quick_link_allowed_caps_for_role(role: str | None) -> list[str]:
    if role == "owner":
        return ["read", "comment", "propose_edit", "edit"]
    if role == "editor":
        return ["read", "comment", "propose_edit"]
    if role == "commenter":
        return ["read", "comment"]
    if role == "viewer":
        return ["read"]
    return []


def _public_quick_share_policy(policy: dict | None, token: dict | None = None) -> dict:
    if not policy:
        return {
            "enabled": False,
            "capability": None,
            "activeTokenId": None,
            "expiresAt": None,
            "token": None,
        }
    return {
        "enabled": bool(policy.get("enabled")),
        "documentId": policy.get("documentId"),
        "workspaceId": policy.get("workspaceId"),
        "capability": policy.get("capability"),
        "activeTokenId": _quick_link_public_id(policy.get("activeTokenId")),
        "createdAt": policy.get("createdAt"),
        "createdByUserId": policy.get("createdByUserId"),
        "updatedAt": policy.get("updatedAt"),
        "updatedByUserId": policy.get("updatedByUserId"),
        "expiresAt": policy.get("expiresAt") or (token or {}).get("expiresAt"),
        "rotatedAt": policy.get("rotatedAt"),
        "revokedAt": policy.get("revokedAt"),
        "revokedByUserId": policy.get("revokedByUserId"),
        "token": (
            {"credentialId": _quick_link_public_id(token.get("tokenId")), "tokenId": _quick_link_public_id(token.get("tokenId")), "expiresAt": token.get("expiresAt")}
            if token else None
        ),
    }


def _human_audit_actor(current_user: CurrentUser | None, fallback_user_id: str) -> HumanActor:
    if current_user:
        return HumanActor(
            userId=current_user.user_id,
            displayName=current_user.display_name,
            email=current_user.email,
        )
    return HumanActor(userId=fallback_user_id, displayName=fallback_user_id)


def _add_quick_link_audit(doc_id: str, event_type: str, current_user: CurrentUser | None, fallback_user_id: str, metadata: dict):
    db.add_audit_log(doc_id, make_audit_event(
        event_type,
        doc_id,
        _human_audit_actor(current_user, fallback_user_id),
        {**metadata, "agentActor": actor_to_dict(AgentActor(agentType="quick_link", integrationType="quick_link"))},
    ))


def _add_quick_link_agent_audit(doc_id: str, event_type: str, capability: str, metadata: dict):
    db.add_audit_log(doc_id, make_audit_event(
        event_type,
        doc_id,
        AgentActor(
            agentId=f"doclink:{capability}:{doc_id}",
            agentType="quick_link",
            displayName=f"Doc-link Agent ({capability})",
            cap=capability,
            integrationType="quick_link",
        ),
        metadata,
    ))


def _new_quick_link_token(doc_id: str, workspace_id: str, capability: str, expires_at: str, now_iso: str) -> tuple[dict, str]:
    token_id = f"ql_{uuid.uuid4().hex}"
    bearer = f"temp_agt_{token_id}_{secrets.token_urlsafe(24)}"
    return {
        "tokenId": token_id,
        "tokenHash": hashlib.sha256(bearer.encode()).hexdigest(),
        "documentId": doc_id,
        "workspaceId": workspace_id,
        "capability": capability,
        "scopes": DOCLINK_SCOPES_BY_CAP[capability],
        "accessType": "quick_link",
        "status": "active",
        "createdAt": now_iso,
        "expiresAt": expires_at,
    }, bearer

PRD_TEMPLATE_MARKDOWN = """# Product Requirements Document

## Summary
Briefly describe the product change, who it is for, and why it matters now.

## Problem
Describe the customer problem, current workflow, and the cost of not solving it.

## Goals
- [ ] Define the primary user outcome
- [ ] Identify the measurable business outcome
- [ ] Clarify what must be true for launch

## Non-Goals
- List work that is intentionally out of scope
- List adjacent requests that should not block this release

## Target Users
| Segment | Need | Current workaround |
| --- | --- | --- |
| Primary users |  |  |
| Secondary users |  |  |

## User Stories
1. As a user, I want to ...
2. As an admin, I want to ...
3. As an agent, I want to ...

## Requirements
### Functional Requirements
- Requirement 1
- Requirement 2
- Requirement 3

### Permission and Audit Requirements
- [ ] Define who can view, edit, comment, and approve
- [ ] Define agent token scopes required
- [ ] Define audit events that must be visible

## Success Metrics
| Metric | Baseline | Target | Measurement source |
| --- | --- | --- | --- |
| Activation |  |  |  |
| Completion rate |  |  |  |
| Support volume |  |  |  |

## Launch Plan
- Alpha:
- Beta:
- General availability:

## Open Questions
- Question 1
- Question 2
"""

DESIGN_TEMPLATE_MARKDOWN = """# Technical Design Document

## Overview
Describe the system change, the product requirement it supports, and the intended user experience.

## Architecture
Summarize the main components and how data moves through the system.

```mermaid
flowchart LR
  User[User] --> Web[Web App]
  Web --> API[API Service]
  Web --> Sync[Sync Service]
  API --> Store[(Metadata Store)]
  Sync --> Snapshot[(Snapshot Store)]
```

## Goals
- [ ] Preserve one canonical document state
- [ ] Keep browser and agent clients eventually convergent
- [ ] Maintain explicit permission checks and audit events

## Non-Goals
- List implementation details intentionally deferred
- List integrations not included in this version

## Data Model
| Entity | Key fields | Notes |
| --- | --- | --- |
| Workspace | workspaceId, ownerId |  |
| Document | documentId, workspaceId, title |  |
| AuditEvent | eventId, actor, eventType, createdAt |  |

## API Changes
| Route | Method | Auth | Purpose |
| --- | --- | --- | --- |
| /api/... | GET/POST | role/scope |  |

## Collaboration and Sync
- Describe how edits enter the CRDT.
- Describe how Markdown projection is generated.
- Describe reconnect and conflict behavior.

## Security and Permissions
- [ ] Viewer/commenter/editor/owner behavior is defined
- [ ] Agent scopes are explicit
- [ ] Sensitive actions emit audit events
- [ ] Cross-workspace access is denied by default

## Failure Modes
| Failure | User impact | Recovery |
| --- | --- | --- |
| Sync service unavailable |  |  |
| Stale proposal hash |  |  |
| Permission check fails |  |  |

## Rollout Plan
- Local verification:
- Staging/prod smoke test:
- Rollback:

## Test Plan
- Unit tests:
- Integration tests:
- E2E tests:
- Manual checks:

## Open Questions
- Question 1
- Question 2
"""


def _template_markdown(template: str | None) -> tuple[str | None, str]:
    if template == "prd":
        return "Product Requirements Document", PRD_TEMPLATE_MARKDOWN
    if template == "design":
        return "Technical Design Document", DESIGN_TEMPLATE_MARKDOWN
    return None, ""


def _seed_sync_markdown(document_id: str, markdown: str, actor: dict) -> bool:
    if not markdown.strip():
        return True
    service_token = os.environ.get("INTERNAL_SERVICE_TOKEN", "")
    if not service_token:
        return False
    headers = {"x-insync-service-token": service_token}
    try:
        read_req = urllib.request.Request(
            f"{SYNC_URL}/documents/{urllib.parse.quote(document_id)}/markdown",
            headers=headers,
        )
        with urllib.request.urlopen(read_req, timeout=3) as response:
            projection = json.loads(response.read().decode("utf-8"))

        payload = json.dumps({
            "proposalId": f"template-seed-{document_id}",
            "baseMarkdownHash": projection.get("markdownHash"),
            "nextMarkdown": markdown,
            "actor": actor,
        }).encode("utf-8")
        apply_req = urllib.request.Request(
            f"{SYNC_URL}/documents/{urllib.parse.quote(document_id)}/apply-markdown-proposal",
            data=payload,
            headers={**headers, "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(apply_req, timeout=5):
            return True
    except Exception as exc:
        print(f"template seed failed for {document_id}: {exc}")
        return False


def _display_name_from_headers(headers) -> str:
    display_name = headers.get("x-user-display-name") or ""
    user_id = headers.get("x-user-id") or ""
    if display_name.strip():
        return display_name.strip()
    if user_id.startswith("user-") or user_id == "demo-user":
        return "You"
    return user_id or "User"


def _human_actor_from_headers(headers, session_token: str | None = None) -> dict:
    return {
        "actorType": "human",
        "userId": session_token or "unknown-user",
        "displayName": session_token or "User",
    }


def _human_actor_from_user(user: CurrentUser) -> dict:
    return {
        "actorType": "human",
        "userId": user.user_id,
        "displayName": user.display_name,
        "email": user.email,
    }


def _actor_snapshot_for_edit(payload: dict) -> dict:
    actor_type = payload.get("actorType", "human")
    if actor_type == "agent":
        # The internal callback carries the actor authenticated by sync, never
        # client editor metadata. Preserve that snapshot through line history.
        source = payload.get("actor") if isinstance(payload.get("actor"), dict) else payload
        actor = actor_to_dict(agent_actor_from_context({**source, "agentId": payload.get("actorId", "")}))
        actor["agentName"] = actor["displayName"]
        return actor
    return {
        "actorType": "human",
        "userId": payload.get("actorId", ""),
        "displayName": payload.get("displayName") or "Unknown",
    }


def _proposal_actor_snapshot(proposal: dict) -> dict:
    actor = proposal.get("actor") or {}
    if actor.get("actorType") == "agent":
        return actor_to_dict(agent_actor_from_context(actor))
    return actor_to_dict(HumanActor(userId=actor.get("userId", ""), displayName=actor.get("displayName", "")))


def _line_changes_from_diff(diff: list[dict] | None, actor: dict, changed_at: str, bucket_id: str, event_id: str) -> list[dict]:
    line_changes: list[dict] = []
    if not diff:
        return line_changes
    actor_id = actor.get("agentId") or actor.get("userId") or ""
    actor_display_name = actor.get("displayName") or actor.get("agentName") or actor_id or "Unknown"
    for hunk_index, item in enumerate(diff):
        if item.get("operation") not in ("insert", "delete"):
            continue
        value = item.get("value")
        if not isinstance(value, str):
            continue
        lines = value.splitlines() or [value]
        for line_index, line in enumerate(lines):
            line_changes.append({
                "lineChangeId": f"{event_id}:{hunk_index}:{line_index}",
                "operation": item["operation"],
                "text": line,
                "oldLineIndex": item.get("oldIndex"),
                "newLineIndex": item.get("newIndex"),
                "actor": actor,
                "actorId": actor_id,
                "actorDisplayName": actor_display_name,
                "changedAt": changed_at,
                "bucketId": bucket_id,
                "eventId": event_id,
            })
    return line_changes


def _agent_context_from_request(handler: JsonHandler, required_scope: str, doc_id: str | None = None) -> tuple[dict | None, str | None]:
    auth_header = handler.headers.get("Authorization", "")
    if not auth_header.startswith("Bearer "):
        return None, "unauthorized_agent"

    token = auth_header.split("Bearer ", 1)[1]
    if token.startswith(("insync_at_", "insync_conn_")):
        try:
            connection = oauth_svc.validate_access_token(token)
            context, document = connector_svc.authorize_context(
                connection, handler.headers.get("x-insync-context-id", ""), required_scope,
                session_id=_required_mcp_document_session_id(handler),
            )
            if document.document_id != doc_id:
                return None, "forbidden"
            return connector_svc.actor(connection, context), None
        except ConnectorError as error:
            return None, error.code
    token_info = active_agent_tokens.get(token)
    if token_info:
        scopes = set(token_info.get("scopes") or DEFAULT_MCP_DEMO_SCOPES)
        if required_scope not in scopes:
            return None, "insufficient_scope"
        agent_name = token_info.get("agentName") or token_info.get("displayName") or token_info.get("agentId", "Unknown Agent")
        return {
            "actorType": "agent",
            "agentId": token_info.get("agentId", "unknown-agent"),
            "agentName": agent_name,
            "displayName": agent_name,
            "modelName": token_info.get("modelName"),
            "humanOwnerUserId": token_info.get("humanOwnerUserId"),
            "connectionId": None,
            "agentProfileId": None,
            "personaName": None,
            "integrationType": "legacy",
        }, None

    if token.startswith("doclink:"):
        # Token format: doclink:{cap}:{docId}:{quickLinkToken}.
        # Legacy unsigned formats are only accepted when explicitly enabled for
        # local demos with INSYNC_ALLOW_UNSIGNED_DOCLINKS=true.
        parts_token = token.split(":", 3)
        valid_caps = ("read", "comment", "propose_edit", "edit")
        quick_link_token = ""
        if len(parts_token) == 4 and parts_token[1] in valid_caps:
            linked_cap = parts_token[1]
            linked_doc_id = parts_token[2]
            quick_link_token = parts_token[3]
        elif ALLOW_UNSIGNED_DOCLINKS and len(parts_token) >= 3 and parts_token[1] in valid_caps:
            linked_cap = parts_token[1]
            linked_doc_id = parts_token[2]
        else:
            if not ALLOW_UNSIGNED_DOCLINKS:
                return None, "invalid_agent_token"
            linked_cap = "propose_edit"
            linked_doc_id = parts_token[1] if len(parts_token) >= 2 else ""

        if not linked_doc_id:
            return None, "invalid_agent_token"
        if not _is_safe_document_id(linked_doc_id):
            return None, "invalid_agent_token"

        if quick_link_token:
            if not _is_safe_quick_link_token(quick_link_token):
                return None, "invalid_agent_token"
            token_record = _quick_link_record_for_bearer(quick_link_token)
            if not token_record:
                return None, "invalid_agent_token"
            if token_record.get("status") == "revoked" or token_record.get("revokedAt"):
                return None, "forbidden"
            expires_at = datetime.fromisoformat(token_record["expiresAt"])
            if expires_at <= datetime.now(timezone.utc):
                return None, "forbidden"
            token_cap = token_record.get("capability") or token_record.get("cap")
            if token_record.get("documentId") != linked_doc_id or token_cap != linked_cap:
                return None, "forbidden"

        if not quick_link_token:
            # Legacy unsigned doclinks are revoked by document+capability. Signed
            # quick links use per-token status so rotation does not poison future
            # links with the same selected access level.
            revocation_key = f"doclink:{linked_cap}:{linked_doc_id}"
            if revocation_key in revoked_doclinks:
                return None, "forbidden"
            if db.is_doclink_revoked(linked_doc_id, linked_cap):
                revoked_doclinks.add(revocation_key)  # cache in-memory for next call
                return None, "forbidden"

        # Cap hierarchy: read ⊂ comment ⊂ propose_edit ⊂ edit. Edit is allowed
        # only when the opaque quick-link token was minted with edit capability.
        scope_min_cap = {
            "documents:read": "read",
            "comments:read": "comment",
            "comments:create": "comment",
            "documents:comment": "comment",
            "documents:propose_edit": "propose_edit",
            "proposals:create": "propose_edit",
            "documents:edit": "edit",
            "documents:write": "edit",
        }
        required_cap = scope_min_cap.get(required_scope, "propose_edit")
        if DOCLINK_CAP_RANK.get(linked_cap, 0) < DOCLINK_CAP_RANK.get(required_cap, 0):
            return None, "insufficient_scope"

        # Scope to this document only
        if doc_id and doc_id != linked_doc_id:
            return None, "forbidden"

        d = db.get_document_by_id(linked_doc_id)
        if not d:
            return None, "document_not_found"

        # A quick-link session label is self-reported, not a registered persona.
        # Match only the exact session; another session's label is not evidence.
        agent_display_name = f"Doc-link Agent ({linked_cap})"
        agent_session_id = handler.headers.get("x-agent-session-id")
        since_24h = (datetime.now(timezone.utc) - timedelta(hours=24)).isoformat()
        sessions = db.get_agent_sessions(linked_doc_id, since_24h)
        matched = next((s for s in sessions if agent_session_id and s.get("sessionId") == agent_session_id and s.get("cap") == linked_cap), None)
        if matched:
            agent_display_name = matched.get("displayName", agent_display_name)

        return {
            "actorType": "agent",
            "agentId": f"doclink:{linked_cap}:{linked_doc_id}",
            "agentName": agent_display_name,
            "displayName": agent_display_name,
            "modelName": None,
            "humanOwnerUserId": None,
            "sessionId": agent_session_id if matched else None,
            "connectionId": None,
            "agentProfileId": None,
            "personaName": None,
            "integrationType": "quick_link",
            "linkedDocumentId": linked_doc_id,
            "linkedCap": linked_cap,
            "cap": linked_cap,
        }, None

    return None, "invalid_agent_token"


def _connector_connection_from_bearer(token: str) -> tuple[dict | None, ConnectorError | None]:
    if not token.startswith(("insync_at_", "insync_conn_")):
        return None, ConnectorError(401, "connector_unauthorized")
    try:
        return oauth_svc.validate_access_token(token), None
    except ConnectorError as error:
        return None, error


def _public_connector_connection(connection: dict) -> dict:
    return {
        "connectionId": connection.get("connectionId"),
        "agentId": connection.get("agentId"),
        "agentName": connection_display_name(connection),
        "modelName": connection.get("modelName"),
        "workspaceId": connection.get("workspaceId"),
        "scopes": connection.get("scopes", []),
        "status": connection.get("status"),
        "expiresAt": connection.get("expiresAt"),
    }


def _required_mcp_document_session_id(handler: JsonHandler) -> str:
    # Only the MCP service may assert a transport session to the connector API.
    # The session id is not a secret; the separate service credential prevents
    # a holder of the OAuth bearer from forging the header through direct HTTP.
    expected = os.environ.get("MCP_PAIRING_SERVICE_TOKEN", "")
    supplied = handler.headers.get("x-insync-service-token", "")
    if not expected or not supplied or not secrets.compare_digest(expected, supplied):
        raise ConnectorError(401, "unauthorized_service")
    session_id = handler.headers.get("x-insync-mcp-session-id", "")
    if not session_id or len(session_id) > 200:
        raise ConnectorError(400, "mcp_session_id_required")
    return session_id


def _mcp_pairing_session_id(handler: JsonHandler) -> str | None:
    # Dedicated MCP credential limits which service can request/poll pairings.
    # The session ID is service-asserted; this endpoint does not prove transport liveness.
    expected = os.environ.get("MCP_PAIRING_SERVICE_TOKEN", "")
    supplied = handler.headers.get("x-insync-service-token", "")
    if not expected or not supplied or not secrets.compare_digest(expected, supplied):
        handler.send_json(401, {"error": "unauthorized_service"})
        return None
    session_id = handler.headers.get("x-insync-mcp-session-id", "")
    if not session_id or len(session_id) > 200:
        handler.send_json(400, {"error": "mcp_session_id_required"})
        return None
    return session_id


def _workspace_id_for_document(doc_id: str, fallback: str | None = None) -> str:
    document = db.get_document_by_id(doc_id)
    if document:
        return document.workspace_id
    return fallback or "unknown-workspace"


def _document_metadata(document, role: str | None = None, shared_ref: dict | None = None) -> dict:
    workspace = db.get_workspace_by_id(document.workspace_id)
    result = {
        "workspaceId": document.workspace_id,
        "workspaceName": workspace.get("name") if workspace else None,
        "workspaceOwnerId": workspace.get("ownerId") if workspace else None,
        "documentId": document.document_id,
        "title": document.title,
        "createdAt": document.created_at,
        "updatedAt": document.updated_at,
        "isArchived": getattr(document, "is_archived", False),
        "folderId": getattr(document, "folder_id", None),
        "myRole": role,
    }
    if shared_ref:
        result["sharedAt"] = shared_ref.get("grantedAt") or shared_ref.get("addedAt")
        result["sharedByUserId"] = shared_ref.get("grantedByUserId") or shared_ref.get("addedByUserId")
    return result


def _folder_metadata(folder: dict, role: str | None = None, shared_ref: dict | None = None) -> dict:
    workspace = db.get_workspace_by_id(folder.get("workspaceId", ""))
    result = {
        "workspaceId": folder.get("workspaceId"),
        "workspaceName": workspace.get("name") if workspace else None,
        "workspaceOwnerId": workspace.get("ownerId") if workspace else None,
        "folderId": folder.get("folderId"),
        "parentFolderId": folder.get("parentFolderId"),
        "name": folder.get("name", "Folder"),
        "createdAt": folder.get("createdAt"),
        "myRole": role,
    }
    if shared_ref:
        result["sharedAt"] = shared_ref.get("grantedAt")
        result["sharedByUserId"] = shared_ref.get("grantedByUserId")
    return result


def _workspace_metadata(workspace: dict, role: str | None = None, shared_ref: dict | None = None) -> dict:
    result = {
        "workspaceId": workspace.get("workspaceId"),
        "name": workspace.get("name", "Workspace"),
        "ownerId": workspace.get("ownerId"),
        "isPersonal": bool(workspace.get("isPersonal", False)),
        "createdAt": workspace.get("createdAt"),
        "updatedAt": workspace.get("updatedAt") or workspace.get("updated_at"),
        "myRole": role,
    }
    if shared_ref:
        result["sharedAt"] = shared_ref.get("grantedAt")
        result["sharedByUserId"] = shared_ref.get("grantedByUserId")
    return result


def _shared_with_me_payload(user_id: str) -> dict:
    owned_workspace_ids = {workspace.get("workspaceId") for workspace in db.get_workspaces(owner_id=user_id)}
    shared_refs = db.get_shared_resources_for_user(user_id)

    direct_workspace_ids: set[str] = {
        ref.get("resourceId", "")
        for ref in shared_refs
        if ref.get("resourceType") == "workspace" and ref.get("resourceId")
    }
    workspaces = []
    folders = []
    documents = []

    for ref in sorted(shared_refs, key=lambda item: item.get("grantedAt", ""), reverse=True):
        resource_type = ref.get("resourceType")
        resource_id = ref.get("resourceId")
        role = ref.get("role", "viewer")
        if not resource_type or not resource_id:
            continue
        if resource_type == "workspace":
            workspace = db.get_workspace_by_id(resource_id)
            if not workspace or workspace.get("ownerId") == user_id:
                continue
            workspaces.append(_workspace_metadata(workspace, role, ref))
        elif resource_type == "folder":
            folder = db.get_folder_by_id(resource_id)
            if not folder or folder.get("workspaceId") in owned_workspace_ids:
                continue
            folders.append(_folder_metadata(folder, role, ref))
        elif resource_type == "document":
            document = db.get_document_by_id(resource_id)
            if not document or document.workspace_id in owned_workspace_ids:
                continue
            documents.append(_document_metadata(document, role, ref))

    for ref in db.get_shared_docs_for_user(user_id):
        doc_id = ref.get("docId")
        if not doc_id:
            continue
        document = db.get_document_by_id(doc_id)
        if not document or document.workspace_id in owned_workspace_ids:
            continue
        if any(item["documentId"] == document.document_id for item in documents):
            continue
        documents.append(_document_metadata(document, ref.get("role", "viewer"), ref))

    return {
        "workspaces": workspaces,
        "folders": folders,
        "documents": documents,
    }


def _recent_documents_payload(user_id: str, limit: int = 20) -> dict:
    """Left-panel data: recently opened docs, recently shared docs, all workspaces."""
    recently_opened = []
    for view in db.get_recent_document_views(user_id, limit):
        doc_id = view.get("docId")
        document = db.get_document_by_id(doc_id) if doc_id else None
        if not document:
            continue
        _, role = _get_doc_access(user_id, document.document_id, user_id)
        if role is None:
            continue
        entry = _document_metadata(document, role)
        entry["lastViewedAt"] = view.get("lastViewedAt")
        recently_opened.append(entry)

    recently_shared = []
    for ref in sorted(
        db.get_shared_docs_for_user(user_id),
        key=lambda item: item.get("addedAt", ""),
        reverse=True,
    )[:limit]:
        doc_id = ref.get("docId")
        document = db.get_document_by_id(doc_id) if doc_id else None
        if not document:
            continue
        recently_shared.append(_document_metadata(document, ref.get("role", "viewer"), {
            "grantedAt": ref.get("addedAt"),
            "grantedByUserId": ref.get("addedByUserId"),
        }))

    workspaces = db.get_workspaces(owner_id=user_id)
    existing_workspace_ids = {workspace.get("workspaceId") for workspace in workspaces}
    for shared_ref in db.get_shared_resources_for_user(user_id):
        if shared_ref.get("resourceType") != "workspace":
            continue
        shared_workspace_id = shared_ref.get("resourceId")
        if not shared_workspace_id or shared_workspace_id in existing_workspace_ids:
            continue
        shared_workspace = db.get_workspace_by_id(shared_workspace_id)
        if not shared_workspace or shared_workspace.get("ownerId") == user_id:
            continue
        workspaces.append(_workspace_metadata(shared_workspace, shared_ref.get("role", "viewer"), shared_ref))
        existing_workspace_ids.add(shared_workspace_id)

    return {
        "recentlyOpened": recently_opened,
        "recentlyShared": recently_shared,
        "workspaces": workspaces,
    }


def _favorites_payload(user_id: str) -> dict:
    """Resolve per-user favorites through current resource permissions before disclosure."""
    documents = []
    workspaces = []
    for favorite in db.get_favorites(user_id):
        resource_type = favorite.get("resourceType")
        resource_id = favorite.get("resourceId")
        if resource_type not in {"document", "workspace"} or not resource_id:
            continue
        resource, role = _get_resource_access(resource_type, resource_id, user_id)
        if resource is None or role is None or _ROLE_RANK.get(role, -1) < _ROLE_RANK["viewer"]:
            continue
        if resource_type == "document":
            entry = _document_metadata(resource, role)
            documents.append({**entry, "favoritedAt": favorite.get("createdAt")})
        else:
            entry = _workspace_metadata(resource, role)
            workspaces.append({**entry, "favoritedAt": favorite.get("createdAt")})
    return {"documents": documents, "workspaces": workspaces}


def _visible_shared_folder_ids(workspace_id: str, user_id: str) -> tuple[set[str], set[str]]:
    """Return (renderable folder ids, content folder ids) for non-workspace shares."""
    folders = db.get_folders_by_workspace(workspace_id)
    by_id = {folder.get("folderId"): folder for folder in folders}
    renderable: set[str] = set()
    content: set[str] = set()

    def add_descendants(folder_id: str):
        content.add(folder_id)
        renderable.add(folder_id)
        changed = True
        while changed:
            changed = False
            for folder in folders:
                folder_id_candidate = folder.get("folderId")
                if folder.get("parentFolderId") in content and folder_id_candidate and folder_id_candidate not in content:
                    content.add(folder_id_candidate)
                    renderable.add(folder_id_candidate)
                    changed = True

    def add_ancestors(folder_id: str):
        folder = by_id.get(folder_id)
        seen: set[str] = set()
        while folder and folder.get("parentFolderId"):
            ancestor_id = folder.get("parentFolderId")
            if not ancestor_id or ancestor_id in seen:
                return
            seen.add(ancestor_id)
            renderable.add(ancestor_id)
            folder = by_id.get(ancestor_id)

    for ref in db.get_shared_resources_for_user(user_id):
        if ref.get("resourceType") != "folder":
            continue
        folder = by_id.get(ref.get("resourceId"))
        if not folder or folder.get("workspaceId") != workspace_id:
            continue
        folder_id = folder.get("folderId")
        if not folder_id:
            continue
        add_descendants(folder_id)
        add_ancestors(folder_id)
    return renderable, content


def _visible_shared_documents(workspace_id: str, user_id: str) -> list:
    _, content_folder_ids = _visible_shared_folder_ids(workspace_id, user_id)
    direct_doc_ids = {
        ref.get("resourceId") or ref.get("docId")
        for ref in db.get_shared_resources_for_user(user_id)
        if ref.get("resourceType") == "document"
    }
    direct_doc_ids.update(
        ref.get("docId")
        for ref in db.get_shared_docs_for_user(user_id)
        if ref.get("docId")
    )
    visible = []
    seen = set()
    for document in db.get_documents(workspace_id):
        if document.document_id in direct_doc_ids or getattr(document, "folder_id", None) in content_folder_ids:
            if document.document_id not in seen:
                visible.append(document)
                seen.add(document.document_id)
    return visible


def _resource_type_from_plural(plural: str) -> str | None:
    return {
        "workspaces": "workspace",
        "folders": "folder",
        "documents": "document",
    }.get(plural)


def _get_resource_access(resource_type: str, resource_id: str, user_id: str):
    if resource_type == "workspace":
        workspace = db.get_workspace_by_id(resource_id)
        return workspace, _workspace_role(resource_id, user_id)
    if resource_type == "folder":
        return _folder_role(resource_id, user_id)
    if resource_type == "document":
        return _get_doc_access(user_id, resource_id, user_id)
    return None, None


def _can_read_actor_audit_event(event: dict, user_id: str) -> bool:
    """Actor identity is a search key, never authorization to read its history."""
    document_id = event.get("documentId")
    if not isinstance(document_id, str) or not document_id:
        return False
    resource_type, resource_id = "document", document_id
    for prefix in ("workspace:", "folder:"):
        if document_id.startswith(prefix):
            resource_type, resource_id = prefix[:-1], document_id[len(prefix):]
            break
    if not resource_id:
        return False
    resource, role = _get_resource_access(resource_type, resource_id, user_id)
    if resource is None or role not in _ROLE_RANK:
        return False
    workspace_id = resource.workspace_id if resource_type == "document" else resource.get("workspaceId")
    # Deleted containers and conflicting legacy bindings must not expose history.
    if not workspace_id or not db.get_workspace_by_id(workspace_id):
        return False
    return not event.get("workspaceId") or event["workspaceId"] == workspace_id


def _grant_payload(resource_type: str, resource_id: str, user_id: str, display_name: str, role: str, granted_by_user_id: str, avatar_color: str | None = None) -> dict:
    return {
        "resourceType": resource_type,
        "resourceId": resource_id,
        "userId": user_id,
        "displayName": display_name or "Unknown User",
        "role": role,
        "grantedAt": datetime.now(timezone.utc).isoformat(),
        "grantedByUserId": granted_by_user_id,
        "avatarColor": avatar_color or "#6366f1",
    }


def _workspace_access_roster(workspace: dict) -> dict:
    """Read current shares and connector grants from their existing stores."""
    from connector_auth import ConnectorService

    workspace_id = workspace["workspaceId"]
    resources = [("workspace", workspace_id, workspace.get("name") or workspace_id)]
    resources.extend(
        ("folder", folder["folderId"], folder.get("name") or folder["folderId"])
        for folder in db.get_folders_by_workspace(workspace_id)
    )
    documents = db.get_documents(workspace_id)
    resources.extend(
        ("document", document.document_id, document.title or document.document_id)
        for document in documents
    )
    labels = {(kind, resource_id): label for kind, resource_id, label in resources}
    entries = []
    for kind, resource_id, label in resources:
        shares = list(db.get_resource_grants(kind, resource_id))
        if kind == "document":
            seen = {share.get("userId") for share in shares}
            shares.extend({
                "userId": collaborator.get("userId"),
                "displayName": collaborator.get("displayName"),
                "role": collaborator.get("role", "viewer"),
                "grantedAt": collaborator.get("addedAt"),
                "grantedByUserId": collaborator.get("addedByUserId"),
                "avatarColor": collaborator.get("avatarColor"),
            } for collaborator in db.get_collaborators(resource_id) if collaborator.get("userId") not in seen)
        for share in shares:
            entries.append({
                "kind": "human", "userId": share.get("userId"),
                "displayName": share.get("displayName"), "avatarColor": share.get("avatarColor"),
                "resourceType": kind, "resourceId": resource_id, "resourceLabel": label,
                "role": share.get("role", "viewer"), "capability": None, "grantId": None,
                "connectedOnly": False, "status": "active",
                "addedAt": share.get("grantedAt"), "grantedByUserId": share.get("grantedByUserId"),
            })

    connector = ConnectorService(db)
    connections = db.find_connector_records("connection", {"workspaceId": workspace_id})
    for connection in connections:
        if connection.get("ownerUserId") != workspace.get("ownerId"):
            continue
        if connection.get("status") != "active" or connector._expired(connection):
            continue
        connection_id = connection.get("connectionId")
        grants = db.find_connector_records("grant", {"connectionId": connection_id})
        active_count = 0
        for grant in grants:
            kind = grant.get("nodeType") or ("document" if grant.get("documentId") else None)
            resource_id = grant.get("nodeId") or grant.get("documentId")
            label = labels.get((kind, resource_id))
            if label is None or grant.get("workspaceId", workspace_id) != workspace_id:
                continue
            if grant.get("status") != "active" or connector._expired(grant):
                continue
            active_count += 1
            entries.append({
                "kind": "agent", "agentId": grant.get("agentId") or connection.get("agentId"),
                "agentProfileId": grant.get("agentProfileId"),
                "agentName": connector_record_display_name(grant, connection),
                "modelName": connection.get("modelName"), "provider": connection.get("provider"),
                "connectionId": connection_id, "clientId": connection.get("oauthClientId") or connection.get("externalSubject"),
                "connectionStatus": connection.get("status"),
                "resourceType": kind, "resourceId": resource_id, "resourceLabel": label,
                "role": None, "capability": grant.get("capability") or connector._capability_from_scopes(grant.get("scopes", [])),
                "grantId": grant.get("grantId"), "connectedOnly": False, "status": "active",
                "addedAt": grant.get("createdAt"), "expiresAt": grant.get("expiresAt"),
            })
        if active_count == 0:
            entries.append({
                "kind": "agent", "agentId": connection.get("agentId"),
                "agentProfileId": None, "agentName": connection_display_name(connection),
                "modelName": connection.get("modelName"), "provider": connection.get("provider"),
                "connectionId": connection_id, "clientId": connection.get("oauthClientId") or connection.get("externalSubject"),
                "connectionStatus": connection.get("status"),
                "resourceType": None, "resourceId": None, "resourceLabel": None,
                "role": None, "capability": None, "grantId": None,
                "connectedOnly": True, "status": "unbound",
                "addedAt": connection.get("createdAt"), "expiresAt": connection.get("expiresAt"),
            })
    return {"workspaceId": workspace_id, "entries": entries}


def _put_json(url: str, payload: dict) -> tuple[int, dict]:
    body = json.dumps(payload).encode("utf-8")
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    service_token = os.environ.get("INTERNAL_SERVICE_TOKEN", "")
    if service_token:
        headers["x-insync-service-token"] = service_token
    request = urllib.request.Request(
        url,
        data=body,
        headers=headers,
        method="PUT",
    )
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            data = response.read().decode("utf-8")
            return response.status, json.loads(data) if data else {}
    except urllib.error.HTTPError as error:
        data = error.read().decode("utf-8")
        return error.code, json.loads(data) if data else {"error": "sync_request_failed"}
    except urllib.error.URLError as error:
        return 502, {"error": "sync_unavailable", "message": str(error.reason)}


def _post_json(url: str, payload: dict) -> tuple[int, dict]:
    body = json.dumps(payload).encode("utf-8")
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    service_token = os.environ.get("INTERNAL_SERVICE_TOKEN", "")
    if service_token:
        headers["x-insync-service-token"] = service_token
    request = urllib.request.Request(
        url,
        data=body,
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            data = response.read().decode("utf-8")
            return response.status, json.loads(data) if data else {}
    except urllib.error.HTTPError as error:
        data = error.read().decode("utf-8")
        return error.code, json.loads(data) if data else {"error": "sync_request_failed"}
    except urllib.error.URLError as error:
        return 502, {"error": "sync_unavailable", "message": str(error.reason)}


def _get_sync_markdown_projection(doc_id: str) -> tuple[int, dict]:
    headers = {"Accept": "application/json"}
    service_token = os.environ.get("INTERNAL_SERVICE_TOKEN", "")
    if service_token:
        headers["x-insync-service-token"] = service_token
    request = urllib.request.Request(
        f"{SYNC_URL}/documents/{urllib.parse.quote(doc_id)}/markdown",
        headers=headers,
    )
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            data = response.read().decode("utf-8")
            return response.status, json.loads(data) if data else {}
    except urllib.error.HTTPError as error:
        data = error.read().decode("utf-8")
        return error.code, json.loads(data) if data else {"error": "sync_request_failed"}
    except urllib.error.URLError as error:
        return 502, {"error": "sync_unavailable", "message": str(error.reason)}


def _apply_browser_markdown_commit(doc_id: str, current_user: CurrentUser, payload: dict) -> tuple[int, dict]:
    next_markdown = payload.get("nextMarkdown")
    if not isinstance(next_markdown, str) or not next_markdown.strip():
        return 400, {"error": "nextMarkdown_required"}

    projection_status, projection = _get_sync_markdown_projection(doc_id)
    if projection_status < 200 or projection_status >= 300:
        return projection_status if projection_status in [400, 404, 409, 422] else 502, projection

    base_markdown_hash = projection.get("markdownHash")
    if not isinstance(base_markdown_hash, str) or not base_markdown_hash.strip():
        return 502, {"error": "sync_projection_missing_hash"}

    browser_base_hash = payload.get("baseMarkdownHash")
    if isinstance(browser_base_hash, str) and browser_base_hash.strip() and browser_base_hash != base_markdown_hash:
        return 409, {
            "error": "stale_markdown_commit",
            "baseMarkdownHash": browser_base_hash,
            "currentMarkdownHash": base_markdown_hash,
        }

    sync_status, sync_payload = _post_json(
        f"{SYNC_URL}/documents/{urllib.parse.quote(doc_id)}/apply-markdown-proposal",
        {
            "proposalId": payload.get("proposalId") or f"browser-markdown-{uuid.uuid4()}",
            "baseMarkdownHash": base_markdown_hash,
            "nextMarkdown": next_markdown,
            "actor": {
                "actorType": "human",
                "userId": current_user.user_id,
                "displayName": current_user.display_name,
            },
        },
    )
    if sync_status < 200 or sync_status >= 300:
        return sync_status if sync_status in [400, 404, 409, 422] else 502, sync_payload

    projection_payload = sync_payload.get("projection") if isinstance(sync_payload.get("projection"), dict) else {}
    response_payload = {
        **sync_payload,
        "baseMarkdownHash": base_markdown_hash,
        "resultMarkdownHash": projection_payload.get("markdownHash") or sync_payload.get("markdownHash"),
        "preservationReport": projection_payload.get("preservationReport") or sync_payload.get("preservationReport"),
    }
    db.add_audit_log(doc_id, make_audit_event(
        "block.edited",
        doc_id,
        HumanActor(userId=current_user.user_id, displayName=current_user.display_name, email=current_user.email),
        {
            "operation": "browser_markdown_commit",
            "baseMarkdownHash": base_markdown_hash,
            "resultMarkdownHash": response_payload.get("resultMarkdownHash"),
            "preservationReport": response_payload.get("preservationReport"),
        },
    ))
    return 200, response_payload



def _read_json_body(handler: JsonHandler) -> dict:
    content_length = int(handler.headers.get("Content-Length", 0))
    if content_length > 0:
        return json.loads(handler.rfile.read(content_length))
    return {}


def _read_oauth_body(handler: JsonHandler) -> dict:
    """Read OAuth POST parameters without assuming that clients send JSON."""
    if "Content-Length" not in handler.headers:
        raise OAuthError("invalid_request", "Missing Content-Length")
    try:
        content_length = int(handler.headers.get("Content-Length", "0"))
    except ValueError as exc:
        raise OAuthError("invalid_request", "Invalid Content-Length") from exc
    if content_length < 0 or content_length > 16384:
        raise OAuthError("invalid_request", "Invalid OAuth request size")

    body = handler.rfile.read(content_length)
    content_type = handler.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()

    def unique_parameters(pairs):
        values = {}
        for key, value in pairs:
            if key in values:
                raise OAuthError("invalid_request", "Duplicate OAuth parameter")
            if not isinstance(value, str):
                raise OAuthError("invalid_request", "OAuth parameters must be strings")
            values[key] = value
        return values

    try:
        if content_type == "application/x-www-form-urlencoded":
            form = body.decode("utf-8")
            if re.search(r"%(?![0-9a-fA-F]{2})", form):
                raise OAuthError("invalid_request", "Malformed OAuth request body")
            pairs = urllib.parse.parse_qsl(
                form, keep_blank_values=True,
                strict_parsing=True, encoding="utf-8", errors="strict",
            )
            return unique_parameters(pairs)
        if content_type == "application/json":
            values = json.loads(body.decode("utf-8"), object_pairs_hook=unique_parameters) if body else {}
            if not isinstance(values, dict):
                raise OAuthError("invalid_request", "Invalid OAuth request body")
            return values
    except (UnicodeDecodeError, ValueError) as exc:
        raise OAuthError("invalid_request", "Malformed OAuth request body") from exc
    raise OAuthError("invalid_request", "Unsupported OAuth Content-Type")


class ApiHandler(JsonHandler):
    def _send_oauth_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Pragma", "no-cache")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _get_session_token(self) -> str:
        auth_header = self.headers.get("Authorization", "")
        if auth_header.startswith("Bearer "):
            return auth_header.split(" ")[1]
        return ""

    def _authenticate_current_user(self) -> CurrentUser:
        return auth_svc.authenticate_headers(self.headers)

    def _send_auth_error(self, error: AuthError) -> None:
        self.send_json(error.status, {"error": error.code, "message": error.message})

    service_name = "api"

    def do_GET(self) -> None:
        session_token = self._get_session_token()
        parsed_url = urllib.parse.urlparse(self.path)
        path = parsed_url.path
        parts = path.split("/")
        query = urllib.parse.parse_qs(parsed_url.query)
        _PUBLIC_GET_PATHS = {
            "/health", "/api/health",
            "/.well-known/oauth-protected-resource",
            "/.well-known/oauth-authorization-server",
            "/api/agent-link/validate",
        }
        # doclink: tokens are synthetic MCP tokens — bypass human session checks
        is_doclink = session_token and session_token.startswith("doclink:")

        if not session_token and path not in _PUBLIC_GET_PATHS and path != "/oauth/authorize":
            self.send_json(401, {"error": "unauthorized"})
            return

        if path == "/health":
            self.send_health({"runtime": "python"})
            return

        if path == "/api/health":
            self.send_json(200, {"status": "ok", "runtime": "python"})
            return

        # MCP OAuth 2.1 discovery documents (no auth required)
        if path == "/.well-known/oauth-protected-resource":
            self.send_json(200, oauth_svc.protected_resource_metadata())
            return

        if path == "/.well-known/oauth-authorization-server":
            self.send_json(200, oauth_svc.authorization_server_metadata())
            return

        # GET /oauth/authorize — validate request, redirect to consent page (no auth required)
        if path == "/oauth/authorize":
            client_id = query.get("client_id", [None])[0]
            redirect_uri = query.get("redirect_uri", [None])[0]
            code_challenge = query.get("code_challenge", [None])[0]
            code_challenge_method = query.get("code_challenge_method", ["S256"])[0]
            scope = query.get("scope", [None])[0] or ""
            state = query.get("state", [None])[0]
            response_type = query.get("response_type", ["code"])[0]
            resource = query.get("resource", [None])[0] or RESOURCE_URL
            try:
                request_id = oauth_svc.begin_authorize(
                    client_id, redirect_uri, code_challenge, code_challenge_method,
                    scope, state, response_type, resource,
                )
                redirect_url = oauth_svc.authorization_redirect(request_id)
                self.send_response(302)
                self.send_header("Location", redirect_url)
                self.send_header("Content-Length", "0")
                self.end_headers()
            except OAuthError as e:
                self.send_json(e.status, {"error": e.error, "error_description": e.description})
            return

        # GET /oauth/requests/{requestId} — load request details for consent page
        if len(parts) == 3 and parts[1] == "oauth" and parts[2] == "requests":
            self.send_json(400, {"error": "request_id_required"})
            return
        if len(parts) == 4 and parts[1] == "oauth" and parts[2] == "requests":
            request_id = parts[3]
            record = connector_svc._get("oauth_request", request_id)
            if not record or record.get("status") != "pending":
                self.send_json(404, {"error": "request_not_found"})
                return
            self.send_json(200, {
                "requestId": request_id,
                "clientId": record.get("clientId"),
                "clientName": oauth_svc.client_display_name(record.get("clientId", "")),
                "scope": record.get("scope"),
                "resource": record.get("resource"),
                "expiresAt": record.get("expiresAt"),
            })
            return

        current_user: CurrentUser | None = None
        if session_token.startswith(("insync_at_", "insync_conn_")):
            connection, connector_error = _connector_connection_from_bearer(session_token)
            if connector_error:
                self.send_json(connector_error.status, {"error": connector_error.code, **connector_error.details})
                return

            if len(parts) == 6 and parts[1:5] == ["api", "connector", "v1", "session-pairings"]:
                session_id = _mcp_pairing_session_id(self)
                if session_id is None:
                    return
                try:
                    pairing = connector_svc.get_session_pairing(connection, session_id, parts[5])
                    self.send_json(200, {"pairing": pairing})
                except ConnectorError as e:
                    self.send_json(e.status, {"error": e.code, **e.details})
                return

            if path == "/api/connector/v1/session":
                self.send_json(200, {"connection": _public_connector_connection(connection)})
                return

            if path == "/api/connector/v1/identity":
                try:
                    mcp_session_id = _required_mcp_document_session_id(self)
                    profile = connector_svc.verified_profile_for_session(connection, mcp_session_id)
                    self.send_json(200, {
                        "connection": {
                            "connectionId": connection["connectionId"],
                            "clientName": connection_display_name(connection),
                            "workspaceId": connection["workspaceId"],
                            "status": connection["status"],
                        },
                        "persona": {
                            "agentProfileId": profile["agentProfileId"],
                            "displayName": profile["displayName"],
                            "isDefault": bool(profile.get("isDefault")),
                        },
                    })
                except ConnectorError as e:
                    self.send_json(e.status, {"error": e.code, **e.details})
                return

            if path == "/api/connector/v1/documents":
                try:
                    mcp_session_id = _required_mcp_document_session_id(self)
                    self.send_json(200, {
                        "documents": connector_svc.list_documents(
                            connection, query.get("agentProfileId", [None])[0], session_id=mcp_session_id
                        )
                    })
                except ConnectorError as e:
                    self.send_json(e.status, {"error": e.code, **e.details})
                return

            if (
                len(parts) == 6
                and parts[1] == "api"
                and parts[2] == "connector"
                and parts[3] == "v1"
                and parts[4] == "access-requests"
            ):
                try:
                    mcp_session_id = _required_mcp_document_session_id(self)
                    access_request = connector_svc.get_access_request(connection, parts[5])
                    connector_svc.verified_profile_for_session(
                        connection, mcp_session_id, access_request.get("agentProfileId")
                    )
                    self.send_json(200, {"accessRequest": access_request})
                except ConnectorError as e:
                    self.send_json(e.status, {"error": e.code, **e.details})
                return

            if (
                len(parts) == 7
                and parts[1] == "api"
                and parts[2] == "connector"
                and parts[3] == "v1"
                and parts[4] == "contexts"
                and parts[6] == "document"
            ):
                try:
                    context, document = connector_svc.authorize_context(
                        connection, parts[5], "documents:read",
                        session_id=_required_mcp_document_session_id(self),
                    )
                    headers = {}
                    service_token = os.environ.get("INTERNAL_SERVICE_TOKEN", "")
                    if service_token:
                        headers["x-insync-service-token"] = service_token
                    req = urllib.request.Request(
                        f"{SYNC_URL}/documents/{urllib.parse.quote(document.document_id)}/markdown",
                        headers=headers,
                    )
                    with urllib.request.urlopen(req) as response:
                        projection = json.loads(response.read().decode("utf-8"))
                    self.send_json(200, {"document": {
                        "documentId": document.document_id,
                        "workspaceId": document.workspace_id,
                        "title": document.title,
                        "updatedAt": document.updated_at,
                        "contextId": context["contextId"],
                        "markdown": projection.get("markdown", ""),
                        "markdownHash": projection.get("markdownHash", ""),
                    }})
                except ConnectorError as e:
                    self.send_json(e.status, {"error": e.code, **e.details})
                except urllib.error.HTTPError as e:
                    self.send_json(e.code, {"error": "sync_error"})
                except Exception as e:
                    self.send_json(500, {"error": str(e)})
                return

            if (
                len(parts) == 7
                and parts[1] == "api"
                and parts[2] == "connector"
                and parts[3] == "v1"
                and parts[4] == "contexts"
                and parts[6] == "comments"
            ):
                try:
                    context, document = connector_svc.authorize_context(
                        connection, parts[5], "documents:comment",
                        session_id=_required_mcp_document_session_id(self),
                    )
                    comments = sorted(
                        (_comment_thread_record(comment) for comment in db.get_comments(document.document_id)),
                        key=lambda c: c.get("createdAt", "")
                    )
                    self.send_json(200, {"comments": comments, "contextId": context["contextId"]})
                except ConnectorError as e:
                    self.send_json(e.status, {"error": e.code, **e.details})
                return

        if is_doclink and path != "/internal/validate-token" and path not in _PUBLIC_GET_PATHS:
            doclink_doc_id = _doclink_get_document_id(parts)
            if not doclink_doc_id:
                self.send_json(401, {"error": "invalid_agent_token"})
                return
            _, doclink_auth_error = _agent_context_from_request(self, "documents:read", doc_id=doclink_doc_id)
            if doclink_auth_error:
                status = 401 if doclink_auth_error in {"unauthorized_agent", "invalid_agent_token"} else 403
                self.send_json(status, {"error": doclink_auth_error})
                return
        elif path != "/internal/validate-token" and path not in _PUBLIC_GET_PATHS:
            try:
                current_user = self._authenticate_current_user()
                session_token = current_user.user_id
            except AuthError as error:
                self._send_auth_error(error)
                return

        if path == "/api/auth/me":
            self.send_json(200, {"user": current_user.public_dict() if current_user else None})
            return

        # GET /api/documents/{documentId}/agent-link — current quick-share policy
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "agent-link":
            doc_id = parts[3]
            if not _is_safe_document_id(doc_id):
                self.send_json(400, {"error": "invalid_document_id"})
                return
            doc, caller_role = _require_doc_access(self, session_token, doc_id, "viewer")
            if doc is None:
                return
            policy = db.get_quick_share_policy(doc_id)
            token = db.get_doc_token(policy.get("activeTokenId", "")) if policy and policy.get("activeTokenId") else None
            now_iso = datetime.now(timezone.utc).isoformat()
            if token and (
                token.get("status") == "revoked"
                or token.get("revokedAt")
                or token.get("expiresAt", "") <= now_iso
            ):
                token = None
            self.send_json(200, {
                "policy": _public_quick_share_policy(policy, token),
                "allowedCapabilities": _quick_link_allowed_caps_for_role(caller_role),
            })
            return

        # GET /api/connector/v1/connections
        if path == "/api/connector/v1/session-pairings":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            try:
                pairings = connector_svc.list_session_pairings(session_token, query.get("status", ["pending"])[0])
                self.send_json(200, {"pairings": pairings})
            except ConnectorError as e:
                self.send_json(e.status, {"error": e.code, **e.details})
            return

        # GET /api/connector/v1/connections
        if path == "/api/connector/v1/connections":
            try:
                connections = connector_svc.list_connections(session_token)
                self.send_json(200, {"connections": connections})
            except ConnectorError as e:
                self.send_json(e.status, {"error": e.code, **e.details})
            return

        # GET /api/connector/v1/profiles
        if path == "/api/connector/v1/profiles":
            try:
                profiles = connector_svc.list_profiles(
                    session_token,
                    query.get("connectionId", [None])[0],
                )
                self.send_json(200, {"agentProfiles": profiles})
            except ConnectorError as e:
                self.send_json(e.status, {"error": e.code, **e.details})
            return

        # GET /internal/validate-token — called by Rust sync service to authenticate WS connections
        if path == "/internal/validate-token":
            token = session_token
            if not token:
                self.send_json(401, {"error": "unauthorized"})
                return

            # An OAuth bearer identifies an integration, not its verified MCP
            # persona. Raw sockets cannot inherit the union of profile grants.
            # MCP document traffic uses authorized contexts + service transport.
            if token.startswith(("insync_at_", "insync_conn_")):
                self.send_json(403, {"error": "session_profile_required"})
                return

            # Doclink agent token path
            if token.startswith("doclink:"):
                parts_token = token.split(":", 3)
                valid_caps = ("read", "comment", "propose_edit", "edit")
                quick_link_token = ""
                if len(parts_token) == 4 and parts_token[1] in valid_caps:
                    linked_cap = parts_token[1]
                    linked_doc_id = parts_token[2]
                    quick_link_token = parts_token[3]
                elif ALLOW_UNSIGNED_DOCLINKS and len(parts_token) >= 3 and parts_token[1] in valid_caps:
                    linked_cap = parts_token[1]
                    linked_doc_id = parts_token[2]
                else:
                    if not ALLOW_UNSIGNED_DOCLINKS:
                        self.send_json(401, {"error": "invalid_doclink_token"})
                        return
                    linked_cap = "propose_edit"
                    linked_doc_id = parts_token[1] if len(parts_token) >= 2 else ""
                if not linked_doc_id:
                    self.send_json(401, {"error": "invalid_doclink_token"})
                    return
                if not _is_safe_document_id(linked_doc_id):
                    self.send_json(401, {"error": "invalid_doclink_token"})
                    return
                if quick_link_token:
                    if not _is_safe_quick_link_token(quick_link_token):
                        self.send_json(401, {"error": "invalid_doclink_token"})
                        return
                    token_record = _quick_link_record_for_bearer(quick_link_token)
                    if not token_record:
                        self.send_json(401, {"error": "invalid_doclink_token"})
                        return
                    if token_record.get("status") == "revoked" or token_record.get("revokedAt"):
                        self.send_json(403, {"error": "token_revoked"})
                        return
                    expires_at = datetime.fromisoformat(token_record["expiresAt"])
                    if expires_at <= datetime.now(timezone.utc):
                        self.send_json(403, {"error": "token_expired"})
                        return
                    token_cap = token_record.get("capability") or token_record.get("cap")
                    if token_record.get("documentId") != linked_doc_id or token_cap != linked_cap:
                        self.send_json(403, {"error": "forbidden"})
                        return
                document_id = query.get("documentId", [None])[0]
                if document_id and document_id != linked_doc_id:
                    self.send_json(403, {"error": "forbidden"})
                    return
                if not quick_link_token:
                    revocation_key = f"doclink:{linked_cap}:{linked_doc_id}"
                    if revocation_key in revoked_doclinks or db.is_doclink_revoked(linked_doc_id, linked_cap):
                        revoked_doclinks.add(revocation_key)
                        self.send_json(403, {"error": "forbidden"})
                        return
                response_obj = {
                    "actorType": "agent",
                    "displayName": f"Doc-link Agent ({linked_cap})",
                    "userId": f"doclink:{linked_cap}:{linked_doc_id}",
                    "cap": linked_cap,
                    "documentId": linked_doc_id,
                    "canRead": True,
                    "canWrite": linked_cap == "edit",
                    "scopes": DOCLINK_SCOPES_BY_CAP.get(linked_cap, []),
                }
                response_obj["actor"] = actor_to_dict(AgentActor(
                    agentId=response_obj["userId"],
                    displayName=response_obj["displayName"],
                    agentType="quick_link",
                    cap=linked_cap,
                    integrationType="quick_link",
                ))
                self.send_json(200, response_obj)
                return

            try:
                user = auth_svc.authenticate_bearer(token)
            except AuthError as error:
                self._send_auth_error(error)
                return
            document_id = query.get("documentId", [None])[0]
            response = {
                "actorType": "human",
                "displayName": user.display_name,
                "userId": user.user_id,
                "email": user.email,
                "provider": user.provider,
                "providerSubject": user.provider_subject,
                "documentId": document_id,
            }
            if document_id:
                doc, role = _get_doc_access(user.user_id, document_id, user.user_id)
                response["role"] = role
                response["workspaceId"] = doc.workspace_id if doc else None
                response["canRead"] = role is not None and _ROLE_RANK.get(role, -1) >= _ROLE_RANK["viewer"]
                response["canWrite"] = role in {"owner", "editor"}
                if role is None or _ROLE_RANK.get(role, -1) < _ROLE_RANK["viewer"]:
                    self.send_json(403, {"error": "document_access_forbidden"})
                    return
            else:
                response["canRead"] = True
                response["canWrite"] = False
            self.send_json(200, response)
            return

        # GET /api/workspaces
        if path == "/api/workspaces":
            current_user_id = session_token
            workspaces = db.get_workspaces(owner_id=current_user_id)

            # Ensure Personal Workspace exists and is correctly marked
            personal_ws = next((w for w in workspaces if w.get("workspaceId") == session_token), None)

            if not personal_ws or not personal_ws.get("isPersonal"):
                fixed_ws = {
                    "workspaceId": session_token,
                    "name": "Personal Workspace",
                    "ownerId": current_user_id,
                    "isPersonal": True,
                    "createdAt": personal_ws.get("createdAt") if personal_ws else datetime.now(timezone.utc).isoformat()
                }
                db.create_workspace(fixed_ws)
                if personal_ws:
                    personal_ws.update(fixed_ws)
                else:
                    workspaces.append(fixed_ws)

            existing_workspace_ids = {workspace.get("workspaceId") for workspace in workspaces}
            for shared_ref in db.get_shared_resources_for_user(current_user_id):
                if shared_ref.get("resourceType") != "workspace":
                    continue
                shared_workspace_id = shared_ref.get("resourceId")
                if not shared_workspace_id or shared_workspace_id in existing_workspace_ids:
                    continue
                shared_workspace = db.get_workspace_by_id(shared_workspace_id)
                if not shared_workspace or shared_workspace.get("ownerId") == current_user_id:
                    continue
                workspaces.append(_workspace_metadata(shared_workspace, shared_ref.get("role", "viewer"), shared_ref))
                existing_workspace_ids.add(shared_workspace_id)

            self.send_json(200, {"workspaces": workspaces})
            return

        # GET /api/shared-with-me
        if path == "/api/shared-with-me":
            self.send_json(200, _shared_with_me_payload(session_token))
            return

        # GET /api/favorites — only resources the current human can still read.
        if path == "/api/favorites":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            self.send_json(200, _favorites_payload(current_user.user_id))
            return

        # GET /api/documents/recent — left-panel "Recently opened" / "Recently shared"
        if path == "/api/documents/recent":
            self.send_json(200, _recent_documents_payload(session_token))
            return

        # GET /api/acl
        if path == "/api/acl":
            self.send_json(200, {"acl": db.get_acl()})
            return

        if path == "/api/documents":
            workspace_id = query.get("workspaceId", [None])[0]
            if workspace_id:
                ws = db.get_workspace_by_id(workspace_id)
                role = _workspace_role(workspace_id, session_token)
                if not ws:
                    self.send_json(403, {"error": "forbidden"})
                    return
                if role is None or _ROLE_RANK.get(role, -1) < _ROLE_RANK["viewer"]:
                    docs = _visible_shared_documents(workspace_id, session_token)
                    if not docs:
                        self.send_json(403, {"error": "forbidden"})
                        return
                else:
                    docs = db.get_documents(workspace_id)
            else:
                docs = db.get_documents(session_token)
                role = "owner"

            data = [
                _document_metadata(d, role or _get_doc_access(session_token, d.document_id, session_token)[1])
                for d in docs
            ]

            # Include docs shared with this user from other workspaces
            owned_ids = {d.document_id for d in docs}
            shared_refs = db.get_shared_docs_for_user(session_token)
            for ref in shared_refs:
                doc_id = ref.get("docId")
                if not doc_id or doc_id in owned_ids:
                    continue
                shared_doc = db.get_document_by_id(doc_id)
                if shared_doc:
                    data.append(_document_metadata(shared_doc, ref.get("role", "viewer"), ref))

            self.send_json(200, {"documents": data})
            return

        # GET /api/workspaces/{workspaceId}/access-roster — owner-only aggregate view.
        if len(parts) == 5 and parts[1:3] == ["api", "workspaces"] and parts[4] == "access-roster":
            ws = db.get_workspace_by_id(parts[3])
            if not ws:
                self.send_json(404, {"error": "not_found"})
            elif current_user is None or ws.get("ownerId") != current_user.user_id:
                self.send_json(403, {"error": "forbidden"})
            else:
                self.send_json(200, _workspace_access_roster(ws))
            return

        # GET /api/workspaces/{workspaceId}
        if len(parts) == 4 and parts[1] == "api" and parts[2] == "workspaces":
            ws_id = parts[3]
            ws = db.get_workspace_by_id(ws_id)
            if ws:
                current_user_id = session_token
                role = _workspace_role(ws_id, current_user_id)
                if role is None or _ROLE_RANK.get(role, -1) < _ROLE_RANK["viewer"]:
                    self.send_json(403, {"error": "forbidden"})
                    return
                self.send_json(200, {"workspace": _workspace_metadata(ws, role)})
            else:
                self.send_json(404, {"error": "not_found"})
            return

        # GET /api/workspaces/{workspaceId}/folders
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "workspaces" and parts[4] == "folders":
            ws_id = parts[3]
            ws = db.get_workspace_by_id(ws_id)
            current_user_id = session_token
            role = _workspace_role(ws_id, current_user_id)
            if not ws:
                self.send_json(403, {"error": "forbidden"})
                return
            if role is None or _ROLE_RANK.get(role, -1) < _ROLE_RANK["viewer"]:
                renderable_folder_ids, _ = _visible_shared_folder_ids(ws_id, current_user_id)
                folders = [
                    folder for folder in db.get_folders_by_workspace(ws_id)
                    if folder.get("folderId") in renderable_folder_ids
                ]
                if not folders and not _visible_shared_documents(ws_id, current_user_id):
                    self.send_json(403, {"error": "forbidden"})
                    return
            else:
                folders = db.get_folders_by_workspace(ws_id)
            self.send_json(200, {"folders": folders})
            return

        # GET /api/documents/{documentId}/comments
        if (
            len(parts) == 5
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "comments"
        ):
            doc_id = parts[3]
            if not is_doclink:
                doc, _ = _require_doc_access(self, session_token, doc_id, "viewer")
                if doc is None:
                    return
            include_orphaned = query.get("include_orphaned", ["false"])[0].lower() == "true"
            raw_comments = db.get_comments(doc_id)
            if not include_orphaned:
                raw_comments = [c for c in raw_comments if c.get("anchorState", "active") != "orphaned"]
            comments = sorted(
                (_comment_thread_record(comment) for comment in raw_comments),
                key=lambda c: c.get("createdAt", "")
            )
            self.send_json(200, {"comments": comments})
            return

        # GET /api/documents/{documentId}/audit
        if (
            len(parts) == 5
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "audit"
        ):
            doc_id = parts[3]
            doc, _ = _require_doc_access(self, session_token, doc_id, "viewer")
            if doc is None:
                return
            audit = sorted(
                db.get_audit_logs(doc_id),
                key=lambda event: event.get("lastEditedAt") or event.get("createdAt", ""),
                reverse=True,
            )
            self.send_json(200, {"audit": [_public_quick_link_audit_event(event) for event in audit]})
            return

        # GET /api/audit/actor/{actorKey}?since=ISO
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "audit" and parts[3] == "actor":
            actor_key = urllib.parse.unquote(parts[4])
            since_iso = query.get("since", [""])[0]
            logs = db.get_audit_logs_by_actor(actor_key, since_iso)
            self.send_json(200, {"auditLogs": [_public_quick_link_audit_event(event) for event in logs if _can_read_actor_audit_event(event, session_token)]})
            return

        # GET /api/documents/{documentId}/agent-sessions?since=ISO
        if (
            len(parts) == 5
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "agent-sessions"
        ):
            doc_id = parts[3]
            if not is_doclink:
                doc, _ = _require_doc_access(self, session_token, doc_id, "viewer")
                if doc is None:
                    return
            default_since = (datetime.now(timezone.utc) - timedelta(hours=24)).isoformat()
            since = query.get("since", [default_since])[0]
            sessions = db.get_agent_sessions(doc_id, since)
            self.send_json(200, {"sessions": sessions})
            return

        # GET /api/documents/{documentId}/mentions?agentId=&since=
        if (
            len(parts) == 5
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "mentions"
        ):
            doc_id = parts[3]
            if not is_doclink:
                doc, _ = _require_doc_access(self, session_token, doc_id, "viewer")
                if doc is None:
                    return
            agent_id = query.get("agentId", [None])[0]
            since = query.get("since", [None])[0]
            if not agent_id:
                self.send_json(400, {"error": "agentId required"})
                return
            all_comments = db.get_comments(doc_id)
            result = []
            for c in all_comments:
                ment_list = c.get("mentions", [])
                matching = [m for m in ment_list if m.get("agentId") == agent_id]
                if not matching:
                    continue
                if since and c.get("createdAt", "") <= since:
                    continue
                result.append({
                    "commentId": c.get("commentId"),
                    "body": c.get("body"),
                    "mentionedAt": matching[0].get("mentionedAt"),
                    "mentionedBy": c.get("actor"),
                    "thread": c.get("thread", []),
                })
            self.send_json(200, {"mentions": result})
            return

        # GET /api/documents/{documentId}/proposals
        if (
            len(parts) == 5
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "proposals"
        ):
            doc_id = parts[3]
            if not is_doclink:
                doc, _ = _require_doc_access(self, session_token, doc_id, "viewer")
                if doc is None:
                    return
            self.send_json(200, {"proposals": db.get_proposals(doc_id)})
            return

        # GET /api/documents/{documentId}/diff?eventId={id}
        # Computes on-demand diff between the snapshot for eventId and the one before it.
        if (
            len(parts) == 5
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "diff"
        ):
            doc_id = parts[3]
            doc, _ = _require_doc_access(self, session_token, doc_id, "viewer")
            if doc is None:
                return
            event_id = query.get("eventId", [None])[0]
            if not event_id:
                self.send_json(400, {"error": "eventId required"})
                return

            logs = db.get_audit_logs(doc_id)
            # Sort ascending by createdAt so we can find the previous event
            logs_asc = sorted(logs, key=lambda e: e.get("createdAt", ""))
            target = next((e for e in logs_asc if e.get("id") == event_id), None)
            if not target:
                self.send_json(404, {"error": "event_not_found"})
                return

            if target.get("diff"):
                effective_time = target.get("lastEditedAt") or target.get("timestamp") or target.get("createdAt")
                actor = target.get("actor") or {
                    "actorType": target.get("actorType", "human"),
                    "displayName": target.get("name", "Unknown"),
                    **({"agentId": target.get("actorId")} if target.get("actorType") == "agent" else {"userId": target.get("actorId", "")}),
                }
                self.send_json(200, {
                    "eventId": event_id,
                    "actor": actor,
                    "changedAt": effective_time,
                    "location": target.get("location"),
                    "diff": target["diff"],
                    "lineChanges": target.get("lineChanges") or _line_changes_from_diff(
                        target.get("diff"),
                        actor,
                        effective_time,
                        target.get("bucketId", target.get("sessionId", "")),
                        event_id,
                    ),
                })
                return

            snapshot_key = target.get("snapshotKey")
            if not snapshot_key:
                self.send_json(422, {"error": "no_snapshot_for_event",
                                     "message": "This event has no snapshot yet. Try again shortly."})
                return

            # Find the snapshot key of the event immediately before this one
            target_idx = logs_asc.index(target)
            prev_key = None
            for e in reversed(logs_asc[:target_idx]):
                if e.get("snapshotKey"):
                    prev_key = e["snapshotKey"]
                    break

            # Delegate diff computation to the Rust sync service
            qs = f"to={urllib.parse.quote(snapshot_key)}"
            if prev_key:
                qs += f"&from={urllib.parse.quote(prev_key)}"
            sync_url = f"{SYNC_URL}/documents/{urllib.parse.quote(doc_id)}/diff?{qs}"
            try:
                headers = {}
                service_token = os.environ.get("INTERNAL_SERVICE_TOKEN", "")
                if service_token:
                    headers["x-insync-service-token"] = service_token
                req = urllib.request.Request(sync_url, headers=headers)
                with urllib.request.urlopen(req, timeout=10) as resp:
                    diff_data = json.loads(resp.read())
                # Annotate diff lines with actor info from the target event
                actor = {
                    "actorType": target.get("actorType", "human"),
                    "displayName": target.get("name", "Unknown"),
                }
                effective_time = target.get("lastEditedAt") or target.get("timestamp") or target.get("createdAt")
                enriched_diff = diff_data.get("diff", [])
                self.send_json(200, {
                    "eventId": event_id,
                    "actor": actor,
                    "changedAt": effective_time,
                    "location": target.get("location"),
                    "diff": enriched_diff,
                    "lineChanges": target.get("lineChanges") or _line_changes_from_diff(
                        enriched_diff,
                        actor,
                        effective_time,
                        target.get("bucketId", target.get("sessionId", "")),
                        event_id,
                    ),
                    "fromMarkdown": diff_data.get("fromMarkdown", ""),
                    "toMarkdown": diff_data.get("toMarkdown", ""),
                })
            except Exception as e:
                self.send_json(503, {"error": "diff_unavailable", "message": str(e)})
            return

        # Search registered humans for the share picker. Organization filtering
        # will be applied here once workspaces have organization membership.
        if path == "/api/users/search":
            if is_doclink or current_user is None:
                self.send_json(403, {"error": "human_auth_required"})
                return
            term = query.get("q", [""])[0].strip()[:80]
            if len(term) < 2:
                self.send_json(200, {"users": []})
                return
            users = db.search_users(term, 10)
            self.send_json(200, {"users": [
                {"userId": user.get("userId"), "displayName": user.get("displayName") or user.get("name") or user.get("primaryEmail") or user.get("email") or "Human", "email": user.get("primaryEmail") or user.get("email")}
                for user in users if user.get("userId") != session_token
            ]})
            return

        # GET /api/auth/pool
        if path == "/api/auth/pool":
            self.send_json(200, {"pool": virtual_user_pool})
            return

        # GET /api/auth/leases/pending
        if path == "/api/auth/leases/pending":
            self.send_json(200, {"pendingLeases": list(pending_auth_leases.values())})
            return

        # GET /api/documents/{documentId}/collaborators
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "collaborators":
            doc_id = parts[3]
            if not is_doclink:
                doc, _ = _require_doc_access(self, session_token, doc_id, "viewer")
                if doc is None:
                    return
            collaborators = db.get_collaborators(doc_id)
            self.send_json(200, {"collaborators": collaborators})
            return

        # GET /api/{workspaces|folders|documents}/{id}/shares
        if len(parts) == 5 and parts[1] == "api" and parts[4] == "shares":
            resource_type = _resource_type_from_plural(parts[2])
            resource_id = parts[3]
            if resource_type:
                _, role = _get_resource_access(resource_type, resource_id, session_token)
                if role is None or _ROLE_RANK.get(role, -1) < _ROLE_RANK["owner"]:
                    self.send_json(403, {"error": "forbidden"})
                    return
                shares = db.get_resource_grants(resource_type, resource_id)
                if resource_type == "document":
                    seen = {share.get("userId") for share in shares}
                    for collaborator in db.get_collaborators(resource_id):
                        if collaborator.get("userId") not in seen:
                            shares.append({
                                "resourceType": "document",
                                "resourceId": resource_id,
                                "userId": collaborator.get("userId"),
                                "displayName": collaborator.get("displayName"),
                                "role": collaborator.get("role", "viewer"),
                                "grantedAt": collaborator.get("addedAt"),
                                "grantedByUserId": collaborator.get("addedByUserId"),
                                "avatarColor": collaborator.get("avatarColor"),
                            })
                self.send_json(200, {"shares": shares})
                return

        # GET /api/documents/{documentId} (Fallback for single document)
        if len(parts) == 4 and parts[1] == "api" and parts[2] == "documents":
            doc_id = parts[3]
            if not is_doclink:
                d, role = _require_doc_access(self, session_token, doc_id, "viewer")
                if d is None:
                    return
            else:
                d = db.get_document_by_id(doc_id)
                role = None
            if d:
                document_response = {
                    "workspaceId": d.workspace_id,
                    "documentId": d.document_id,
                    "title": d.title,
                    "createdAt": d.created_at,
                    "updatedAt": d.updated_at,
                    "myRole": role,
                }
                if getattr(d, "markdown", ""):
                    document_response["initialMarkdown"] = d.markdown
                self.send_json(200, {"document": document_response})
            else:
                self.send_json(404, {"error": "not_found"})
            return

        # GET /api/agents
        if path == "/api/agents":
            workspace_id = query.get("workspaceId", [None])[0]
            current_user_id = session_token
            agents = db.get_agents(workspace_id=workspace_id, owner_id=current_user_id)
            self.send_json(200, {"agents": agents})
            return

        # GET /api/agents/{agentId}
        if len(parts) == 4 and parts[1] == "api" and parts[2] == "agents":
            agent_id = parts[3]
            agent = db.get_agent_by_id(agent_id)
            if agent:
                self.send_json(200, {"agent": agent})
            else:
                self.send_json(404, {"error": "not_found"})
            return

        # GET /api/workspaces/{workspaceId}/agents
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "workspaces" and parts[4] == "agents":
            ws_id = parts[3]
            ws = db.get_workspace_by_id(ws_id)
            current_user_id = session_token
            if ws and ws.get("ownerId") != current_user_id:
                self.send_json(403, {"error": "forbidden"})
                return
            memberships = db.get_agent_memberships(workspace_id=ws_id)
            self.send_json(200, {"agentMemberships": memberships})
            return

        # GET /api/documents/{documentId}/agents
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "agents":
            doc_id = parts[3]
            memberships = db.get_agent_memberships(document_id=doc_id)
            self.send_json(200, {"agentMemberships": memberships})
            return

        # GET /api/documents/{documentId}/markdown
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "markdown":
            doc_id = parts[3]
            doc, _ = _require_doc_access(self, session_token, doc_id, "viewer")
            if doc is None:
                return
            try:
                headers = {}
                service_token = os.environ.get("INTERNAL_SERVICE_TOKEN", "")
                if service_token:
                    headers["x-insync-service-token"] = service_token
                req = urllib.request.Request(
                    f"{SYNC_URL}/documents/{urllib.parse.quote(doc_id)}/markdown",
                    headers=headers,
                )
                with urllib.request.urlopen(req) as response:
                    self.send_json(200, json.loads(response.read().decode("utf-8")))
            except urllib.error.HTTPError as e:
                self.send_json(e.code, {"error": "sync_error"})
            except Exception as e:
                self.send_json(500, {"error": str(e)})
            return

        # GET /api/connector/v1/access-requests?status=pending
        if path == "/api/connector/v1/access-requests":
            status_filter = query.get("status", [None])[0]
            try:
                from connector_auth import ConnectorService
                svc = ConnectorService(db)
                requests = svc.list_access_requests(session_token, status=status_filter)
                self.send_json(200, {"accessRequests": requests})
            except Exception as e:
                self.send_json(500, {"error": str(e)})
            return

        # GET /api/connector/v1/grants
        if path == "/api/connector/v1/grants":
            try:
                from connector_auth import ConnectorService
                svc = ConnectorService(db)
                grants = svc.list_grants_for_human(session_token)
                self.send_json(200, {"grants": grants})
            except Exception as e:
                self.send_json(500, {"error": str(e)})
            return

        # GET /api/agent-link/validate
        if path == "/api/agent-link/validate":
            # A quick-link Bearer takes precedence. Other Authorization headers
            # may accompany legacy links, so use their query token instead.
            token_id = session_token if session_token.startswith("temp_agt_") else query.get("token", [None])[0]
            if not token_id:
                self.send_json(400, {"error": "token_required"})
                return
            if not _is_safe_quick_link_token(token_id):
                self.send_json(400, {"error": "invalid_token_format"})
                return
            token = _quick_link_record_for_bearer(token_id)
            if not token:
                self.send_json(404, {"error": "token_not_found"})
                return
            if token.get("status") == "revoked" or token.get("revokedAt"):
                self.send_json(403, {"error": "token_revoked"})
                return
            expires_at = datetime.fromisoformat(token["expiresAt"])
            if expires_at <= datetime.now(timezone.utc):
                self.send_json(403, {"error": "token_expired"})
                return
            cap = token.get("capability") or token.get("cap") or "propose_edit"
            if cap not in DOCLINK_CAP_RANK:
                self.send_json(403, {"error": "invalid_token_capability"})
                return
            expected_service_token = os.environ.get("INTERNAL_SERVICE_TOKEN", "")
            provided_service_token = self.headers.get("x-insync-service-token", "")
            include_policy = (
                bool(expected_service_token)
                and bool(provided_service_token)
                and secrets.compare_digest(expected_service_token, provided_service_token)
            )
            public_token = {
                "credentialId": _quick_link_public_id(token.get("tokenId")),
                "tokenId": _quick_link_public_id(token.get("tokenId")),
                "documentId": token.get("documentId"),
                "workspaceId": token.get("workspaceId"),
                "accessType": token.get("accessType", "quick_link"),
                "createdAt": token.get("createdAt"),
                "expiresAt": token.get("expiresAt"),
            }
            if include_policy:
                public_token["capability"] = cap
                public_token["scopes"] = DOCLINK_SCOPES_BY_CAP[cap]
                _add_quick_link_agent_audit(token.get("documentId"), "quick_link.used", cap, {
                    "tokenId": _quick_link_public_id(token.get("tokenId")),
                    "workspaceId": token.get("workspaceId"),
                    "validationSurface": "mcp_service",
                })
            self.send_json(200, {"token": public_token})
            return

        self.send_json(404, {"error": "not_found"})

    def do_POST(self) -> None:
        parsed_url = urllib.parse.urlparse(self.path)
        path = parsed_url.path
        parts = path.split("/")

        # POST /internal/documents/{documentId}/edit-event — service-to-service from Rust sync
        if len(parts) == 5 and parts[1] == "internal" and parts[2] == "documents" and parts[4] == "edit-event":
            expected_service_token = os.environ.get("INTERNAL_SERVICE_TOKEN", "")
            provided_service_token = self.headers.get("x-insync-service-token", "")
            if (
                not expected_service_token
                or not provided_service_token
                or not secrets.compare_digest(expected_service_token, provided_service_token)
            ):
                self.send_json(401, {"error": "unauthorized_service"})
                return
            doc_id = parts[3]
            payload = _read_json_body(self)
            bucket_id = payload.get("bucketId") or payload.get("sessionId")
            if not bucket_id:
                self.send_json(400, {"error": "bucket_id_required"})
                return
            actor_id = payload.get("actorId")
            if not isinstance(actor_id, str) or not actor_id:
                self.send_json(400, {"error": "actor_id_required"})
                return
            bucket_version = payload.get("bucketVersion", 0)
            if not isinstance(bucket_version, int) or bucket_version < 0:
                self.send_json(400, {"error": "invalid_bucket_version"})
                return

            raw_diff = payload.get("diff")
            compact_diff = None
            if raw_diff is not None:
                if not isinstance(raw_diff, list):
                    self.send_json(400, {"error": "invalid_diff"})
                    return
                compact_diff = []
                for item in raw_diff:
                    if not isinstance(item, dict) or item.get("operation") not in ("insert", "delete", "equal"):
                        self.send_json(400, {"error": "invalid_diff"})
                        return
                    if item.get("operation") == "equal":
                        continue
                    if not isinstance(item.get("value"), str):
                        self.send_json(400, {"error": "invalid_diff"})
                        return
                    compact_diff.append({
                        "operation": item["operation"],
                        "value": item["value"],
                        "oldIndex": item.get("old_index", item.get("oldIndex")),
                        "newIndex": item.get("new_index", item.get("newIndex")),
                    })
            now = datetime.now(timezone.utc)
            now_iso = now.isoformat()

            # A bucket is stable for one actor + page instance + inactivity window.
            # Repeated final writes update the same durable history row.
            existing = db.get_audit_event_by_session(doc_id, bucket_id)
            if existing and actor_id and existing.get("actorId") and actor_id != existing.get("actorId"):
                self.send_json(409, {"error": "bucket_actor_mismatch"})
                return
            if existing and existing.get("bucketVersion", 0) > bucket_version:
                self.send_json(200, {
                    "ok": True,
                    "eventId": existing["id"],
                    "updated": False,
                    "stale": True,
                })
                return

            if payload.get("status") == "cancelled":
                if existing:
                    db.delete_audit_event(doc_id, existing["id"])
                self.send_json(200, {"ok": True, "cancelled": True})
                return

            if existing:
                is_content_update = payload.get("action") is not None or compact_diff is not None
                existing_event_id = existing.get("id", "")
                actor = existing.get("actor") or _actor_snapshot_for_edit(payload)
                changed_at = now_iso if is_content_update else existing.get("lastEditedAt") or existing.get("createdAt") or now_iso
                if compact_diff is not None:
                    diff_update = compact_diff
                    line_changes = _line_changes_from_diff(compact_diff, actor, changed_at, bucket_id, existing_event_id)
                elif payload.get("action") is not None:
                    # A content update without diff details must clear prior diff
                    # metadata so old edit snippets are not shown for the new edit.
                    diff_update = []
                    line_changes = []
                else:
                    diff_update = None
                    line_changes = None
                updates = {k: v for k, v in {
                    "action": payload.get("action"),
                    "actor": actor,
                    "location": payload.get("location"),
                    "diff": diff_update,
                    "lineChanges": line_changes,
                    "snapshotKey": payload.get("snapshotKey"),
                    "status": payload.get("status"),
                    "bucketVersion": bucket_version,
                    "lastEditedAt": now_iso if is_content_update else None,
                }.items() if v is not None}
                updated = db.upsert_edit_audit(doc_id, bucket_id, {**existing, **updates})
                self.send_json(200, {"ok": True, "eventId": updated["id"], "updated": True})
            else:
                if payload.get("action") is None:
                    self.send_json(404, {"error": "edit_bucket_not_found"})
                    return
                event_id = str(uuid.uuid4())
                actor = _actor_snapshot_for_edit(payload)
                event = {
                    "id": event_id,
                    "actorType": payload.get("actorType", "human"),
                    "name": payload.get("displayName", "Unknown"),
                    "actorId": actor_id,
                    "actor": actor,
                    "action": payload.get("action"),
                    "diff": compact_diff or [],
                    "lineChanges": _line_changes_from_diff(compact_diff or [], actor, now_iso, bucket_id, event_id),
                    "location": payload.get("location"),
                    "snapshotKey": payload.get("snapshotKey"),
                    "bucketId": bucket_id,
                    "sessionId": bucket_id,
                    "bucketVersion": bucket_version,
                    "status": payload.get("status", "done"),
                    "createdAt": now_iso,
                    "lastEditedAt": now_iso,
                }
                created = db.upsert_edit_audit(doc_id, bucket_id, event)
                self.send_json(201, {"ok": True, "eventId": created["id"]})
            return

        # POST /internal/documents/{documentId}/comments/{commentId}/orphan
        # service-to-service from Rust sync — reports that a comment's anchor
        # range was deleted or collapsed to zero width by an edit.
        if (
            len(parts) == 7
            and parts[1] == "internal"
            and parts[2] == "documents"
            and parts[4] == "comments"
            and parts[6] == "orphan"
        ):
            expected_service_token = os.environ.get("INTERNAL_SERVICE_TOKEN", "")
            provided_service_token = self.headers.get("x-insync-service-token", "")
            if (
                not expected_service_token
                or not provided_service_token
                or not secrets.compare_digest(expected_service_token, provided_service_token)
            ):
                self.send_json(401, {"error": "unauthorized_service"})
                return
            doc_id = parts[3]
            comment_id = parts[5]
            payload = _read_json_body(self)

            comment = db.get_comment(doc_id, comment_id)
            if not comment:
                self.send_json(404, {"error": "comment_not_found"})
                return
            if comment.get("anchorState") == "orphaned":
                self.send_json(200, {"ok": True, "alreadyOrphaned": True})
                return

            orphaned_by_actor_id = payload.get("orphanedByActorId") or "system"
            orphaned_by_actor_type = payload.get("orphanedByActorType")
            orphaned_by_event_id = payload.get("orphanedByEventId")
            orphaned_at = datetime.now(timezone.utc).isoformat()

            if orphaned_by_actor_type == "agent":
                source_actor = payload.get("orphanedByActor")
                if not isinstance(source_actor, dict) and orphaned_by_event_id:
                    source_event = next((event for event in db.get_audit_logs(doc_id)
                                         if (event.get("eventId") or event.get("id")) == orphaned_by_event_id), {})
                    source_actor = source_event.get("actor")
                if not isinstance(source_actor, dict) or source_actor.get("actorType") != "agent" or source_actor.get("agentId") != orphaned_by_actor_id:
                    source_actor = {"agentId": orphaned_by_actor_id}
                audit_actor = agent_actor_from_context(source_actor)
            else:
                audit_actor = HumanActor(userId=orphaned_by_actor_id, displayName=orphaned_by_actor_id)

            updates = {
                "anchorState": "orphaned",
                "orphanedAt": orphaned_at,
                "orphanedByActorId": orphaned_by_actor_id,
                "orphanedByActorType": orphaned_by_actor_type,
                "orphanedByEventId": orphaned_by_event_id,
                "orphanedByActor": actor_to_dict(audit_actor),
            }
            db.update_comment(doc_id, comment_id, updates)

            db.add_audit_log(doc_id, make_audit_event(
                "comment.anchor_deleted", doc_id, audit_actor,
                {
                    "commentId": comment_id,
                    "quotedText": comment.get("quotedText", ""),
                    "anchorState": "orphaned",
                    "orphanedAt": orphaned_at,
                    "orphanedByActorId": orphaned_by_actor_id,
                    "orphanedByActorType": orphaned_by_actor_type,
                    "orphanedByEventId": orphaned_by_event_id,
                }
            ))

            self.send_json(200, {"ok": True, "comment": {**comment, **updates}})
            return

        # POST /oauth/register — RFC 7591 Dynamic Client Registration (no auth required)
        if path == "/oauth/register":
            payload = _read_json_body(self)
            try:
                result = oauth_svc.register_client(payload)
                self.send_json(201, result)
            except OAuthError as e:
                self.send_json(e.status, {"error": e.error, "error_description": e.description})
            return

        # POST /oauth/token — authorization_code exchange or refresh_token rotation (no auth required)
        if path == "/oauth/token":
            try:
                payload = _read_oauth_body(self)
                grant_type = payload.get("grant_type")
                if not grant_type:
                    raise OAuthError("invalid_request", "Missing grant_type")
                if grant_type == "authorization_code":
                    result = oauth_svc.exchange_code(
                        code=payload.get("code", ""),
                        code_verifier=payload.get("code_verifier", ""),
                        client_id=payload.get("client_id", ""),
                        redirect_uri=payload.get("redirect_uri", ""),
                    )
                elif grant_type == "refresh_token":
                    result = oauth_svc.refresh(payload.get("refresh_token", ""))
                else:
                    self._send_oauth_json(400, {"error": "unsupported_grant_type"})
                    return
                self._send_oauth_json(200, result)
            except OAuthError as e:
                self._send_oauth_json(e.status, {"error": e.error, "error_description": e.description})
            return

        # POST /oauth/revoke — RFC 7009 token revocation (no auth required)
        if path == "/oauth/revoke":
            try:
                payload = _read_oauth_body(self)
                oauth_svc.revoke(payload.get("token", ""))
                self._send_oauth_json(200, {})
            except OAuthError as e:
                self._send_oauth_json(e.status, {"error": e.error, "error_description": e.description})
            return

        # Public bootstrap for a server-issued, revocable demo identity.
        if path == "/api/auth/demo-session":
            body = json.dumps(auth_svc.issue_demo_session()).encode("utf-8")
            self.send_response(201)
            self._send_cors_headers()
            self.send_header("content-type", "application/json")
            self.send_header("cache-control", "no-store")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return

        session_token = self._get_session_token()
        if not session_token:
            self.send_json(401, {"error": "unauthorized"})
            return

        current_user: CurrentUser | None = None
        is_agent_bearer = session_token.startswith(("insync_at_", "insync_conn_", "doclink:"))
        if not is_agent_bearer:
            try:
                current_user = self._authenticate_current_user()
                session_token = current_user.user_id
            except AuthError as error:
                self._send_auth_error(error)
                return

        if session_token.startswith(("insync_at_", "insync_conn_")):
            connection, connector_error = _connector_connection_from_bearer(session_token)
            if connector_error:
                self.send_json(connector_error.status, {"error": connector_error.code, **connector_error.details})
                return

            if path == "/api/connector/v1/session-pairings":
                session_id = _mcp_pairing_session_id(self)
                if session_id is None:
                    return
                try:
                    pairing, code = connector_svc.create_session_pairing(connection, session_id)
                    self.send_json(201, {"pairing": pairing, "code": code})
                except ConnectorError as e:
                    self.send_json(e.status, {"error": e.code, **e.details})
                return

            if path == "/api/connector/v1/access-requests":
                payload = _read_json_body(self)
                try:
                    mcp_session_id = _required_mcp_document_session_id(self)
                    self.send_json(202, {
                        "accessRequest": connector_svc.request_access(connection, payload, session_id=mcp_session_id)
                    })
                except ConnectorError as e:
                    self.send_json(e.status, {"error": e.code, **e.details})
                return

            if (
                len(parts) == 7
                and parts[1] == "api"
                and parts[2] == "connector"
                and parts[3] == "v1"
                and parts[4] == "documents"
                and parts[6] == "connect"
            ):
                payload = _read_json_body(self)
                try:
                    mcp_session_id = _required_mcp_document_session_id(self)
                    self.send_json(201, {
                        "context": connector_svc.connect_document(
                            connection, parts[5], payload, session_id=mcp_session_id
                        )
                    })
                except ConnectorError as e:
                    self.send_json(e.status, {"error": e.code, **e.details})
                return

            if (
                len(parts) == 7
                and parts[1] == "api"
                and parts[2] == "connector"
                and parts[3] == "v1"
                and parts[4] == "contexts"
                and parts[6] == "comments"
            ):
                payload = _read_json_body(self)
                try:
                    context, document = connector_svc.authorize_context(
                        connection, parts[5], "documents:comment",
                        session_id=_required_mcp_document_session_id(self),
                    )
                    actor = connector_svc.actor(connection, context)
                    comment = {
                        "commentId": f"comment-{uuid.uuid4().hex[:8]}",
                        "workspaceId": document.workspace_id,
                        "documentId": document.document_id,
                        "actor": actor,
                        "body": payload.get("body", ""),
                        "status": "open",
                        "createdAt": datetime.now(timezone.utc).isoformat(),
                    }
                    if "selectedText" in payload:
                        comment["selectedText"] = payload["selectedText"]
                    if "anchor" in payload:
                        comment["anchor"] = payload["anchor"]
                    db.add_comment(document.document_id, comment)
                    db.add_audit_log(document.document_id, make_audit_event(
                        "comment.created",
                        document.document_id,
                        agent_actor_from_context(actor),
                        {"commentId": comment["commentId"], "contextId": context["contextId"]},
                    ))
                    self.send_json(201, {"comment": _comment_thread_record(comment)})
                except ConnectorError as e:
                    self.send_json(e.status, {"error": e.code, **e.details})
                return

            if (
                len(parts) == 9
                and parts[1] == "api"
                and parts[2] == "connector"
                and parts[3] == "v1"
                and parts[4] == "contexts"
                and parts[6] == "comments"
                and parts[8] == "replies"
            ):
                payload = _read_json_body(self)
                try:
                    context, document = connector_svc.authorize_context(
                        connection, parts[5], "documents:comment",
                        session_id=_required_mcp_document_session_id(self),
                    )
                    comment_id = parts[7]
                    comment = db.get_comment(document.document_id, comment_id)
                    if not comment:
                        self.send_json(404, {"error": "comment_not_found"})
                        return
                    body = payload.get("body", "")
                    if not isinstance(body, str) or not body.strip():
                        self.send_json(400, {"error": "body_required"})
                        return
                    actor = connector_svc.actor(connection, context)
                    reply = _thread_message({
                        "replyId": payload.get("replyId", f"reply-{uuid.uuid4().hex[:8]}"),
                        "actor": actor,
                        "body": body.strip(),
                        "createdAt": datetime.now(timezone.utc).isoformat(),
                    })
                    db.append_reply(document.document_id, comment_id, reply)
                    db.add_audit_log(document.document_id, make_audit_event(
                        "comment.reply",
                        document.document_id,
                        agent_actor_from_context(actor),
                        {
                            "commentId": comment_id,
                            "threadId": comment.get("threadId") or comment_id,
                            "replyId": reply["replyId"],
                            "messageId": reply["messageId"],
                            "contextId": context["contextId"],
                            "replyBody": reply["body"][:120],
                        },
                    ))
                    self.send_json(201, {"reply": reply, "commentId": comment_id, "threadId": comment.get("threadId") or comment_id})
                except ConnectorError as e:
                    self.send_json(e.status, {"error": e.code, **e.details})
                return

            if (
                len(parts) == 7
                and parts[1] == "api"
                and parts[2] == "connector"
                and parts[3] == "v1"
                and parts[4] == "contexts"
                and parts[6] == "proposals"
            ):
                payload = _read_json_body(self)
                try:
                    context, document = connector_svc.authorize_context(
                        connection, parts[5], "documents:propose_edit",
                        session_id=_required_mcp_document_session_id(self),
                    )
                    actor = connector_svc.actor(connection, context)
                    next_markdown = payload.get("nextMarkdown") or payload.get("markdownPatch") or payload.get("patch")
                    if not next_markdown:
                        self.send_json(400, {"error": "nextMarkdown_required"})
                        return
                    proposal = {
                        "proposalId": f"prop-{uuid.uuid4().hex[:8]}",
                        "workspaceId": document.workspace_id,
                        "documentId": document.document_id,
                        "actor": actor,
                        "agentId": actor["agentId"],
                        "proposalType": "full_replacement",
                        "baseMarkdownHash": payload.get("baseMarkdownHash"),
                        "nextMarkdown": next_markdown,
                        "markdownPatch": next_markdown,
                        "patch": next_markdown,
                        "status": "pending",
                        "createdAt": datetime.now(timezone.utc).isoformat(),
                    }
                    db.add_proposal(document.document_id, proposal)
                    db.add_audit_log(document.document_id, make_audit_event(
                        "block.proposed",
                        document.document_id,
                        agent_actor_from_context(actor),
                        {"proposalId": proposal["proposalId"], "contextId": context["contextId"], "patchCount": 1},
                    ))
                    self.send_json(201, {"proposal": proposal})
                except ConnectorError as e:
                    self.send_json(e.status, {"error": e.code, **e.details})
                return

        # POST /oauth/approve — human approves or denies an OAuth authorization request
        if path == "/oauth/approve":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            payload = _read_json_body(self)
            current_user_id = current_user.user_id
            workspace_id = payload.get("workspaceId") or session_token
            try:
                redirect_url, _ = oauth_svc.approve_request(
                    request_id=payload.get("requestId", ""),
                    human_user_id=current_user_id,
                    workspace_id=workspace_id,
                    decision=payload.get("decision", "deny"),
                    confirmed_direct_edit=payload.get("confirmedDirectEdit") is True,
                )
                self.send_json(200, {"redirectUrl": redirect_url})
            except OAuthError as e:
                self.send_json(e.status, {"error": e.error, "error_description": e.description})
            return

        # POST /api/connector/v1/connections/{connectionId}/revoke
        if len(parts) == 7 and parts[1:5] == ["api", "connector", "v1", "session-pairings"] and parts[6] == "approve":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            payload = _read_json_body(self)
            try:
                pairing = connector_svc.approve_session_pairing(
                    session_token, parts[5], payload.get("code"), payload.get("agentProfileId")
                )
                self.send_json(200, {"pairing": pairing})
            except ConnectorError as e:
                self.send_json(e.status, {"error": e.code, **e.details})
            return

        # POST /api/connector/v1/connections/{connectionId}/revoke
        if (
            len(parts) == 7
            and parts[1] == "api" and parts[2] == "connector" and parts[3] == "v1"
            and parts[4] == "connections" and parts[6] == "revoke"
        ):
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            connection_id = parts[5]
            try:
                result = connector_svc.revoke_connection(session_token, connection_id)
                self.send_json(200, {"connection": result})
            except ConnectorError as e:
                self.send_json(e.status, {"error": e.code, **e.details})
            return

        # POST /api/connector/v1/profiles — human creates a registered agent persona
        if path == "/api/connector/v1/profiles":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            payload = _read_json_body(self)
            try:
                profile = connector_svc.create_profile(
                    human_user_id=session_token,
                    connection_id=payload.get("connectionId", ""),
                    display_name=payload.get("displayName", ""),
                    description=payload.get("description"),
                    model_name=payload.get("modelName"),
                )
                self.send_json(201, {"agentProfile": profile})
            except ConnectorError as e:
                self.send_json(e.status, {"error": e.code, **e.details})
            return

        # POST /api/connector/v1/profiles/{agentProfileId}/revoke
        if (
            len(parts) == 7
            and parts[1] == "api" and parts[2] == "connector" and parts[3] == "v1"
            and parts[4] == "profiles" and parts[6] == "revoke"
        ):
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            try:
                profile = connector_svc.revoke_profile(session_token, parts[5])
                self.send_json(200, {"agentProfile": profile})
            except ConnectorError as e:
                self.send_json(e.status, {"error": e.code, **e.details})
            return

        # POST /api/connector/v1/grants — direct grant from human (no prior access request)
        if path == "/api/connector/v1/grants":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            payload = _read_json_body(self)
            try:
                if payload.get("capability") == "edit" and payload.get("confirmDirectEdit") is not True:
                    raise ConnectorError(400, "direct_edit_confirmation_required")
                grant = connector_svc.grant_access(
                    human_user_id=session_token,
                    connection_id=payload.get("connectionId", ""),
                    node_type=payload.get("nodeType", "document"),
                    node_id=payload.get("nodeId", ""),
                    capability=payload.get("capability", "read"),
                    expires_in_seconds=int(payload.get("expiresInSeconds", 28800)),
                    agent_profile_id=payload.get("agentProfileId"),
                )
                self.send_json(201, {"grant": grant})
            except ConnectorError as e:
                self.send_json(e.status, {"error": e.code, **e.details})
            return

        # POST /api/connector/v1/grants/{grantId}/revoke
        if (
            len(parts) == 7
            and parts[1] == "api" and parts[2] == "connector" and parts[3] == "v1"
            and parts[4] == "grants" and parts[6] == "revoke"
        ):
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            grant_id = parts[5]
            try:
                grant = connector_svc.revoke_grant(session_token, grant_id)
                self.send_json(200, {"grant": grant})
            except ConnectorError as e:
                self.send_json(e.status, {"error": e.code, **e.details})
            return

        # POST /api/connector/v1/access-requests/{requestId}/approve or /deny
        if (
            len(parts) == 7
            and parts[1] == "api" and parts[2] == "connector" and parts[3] == "v1"
            and parts[4] == "access-requests" and parts[6] in ("approve", "deny")
        ):
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            request_id = parts[5]
            decision = "approved" if parts[6] == "approve" else "denied"
            payload = _read_json_body(self)
            try:
                if "documents:write" in payload.get("scopes", []) and payload.get("confirmDirectEdit") is not True:
                    raise ConnectorError(400, "direct_edit_confirmation_required")
                decided, grant = connector_svc.decide_access_request(
                    session_token, request_id, decision, payload
                )
                self.send_json(200, {"accessRequest": decided, "grant": grant})
            except ConnectorError as e:
                self.send_json(e.status, {"error": e.code, **e.details})
            return

        # POST /api/favorites — idempotent personal bookmark, not a permission grant.
        if path == "/api/favorites":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            payload = _read_json_body(self)
            resource_type = payload.get("resourceType")
            resource_id = payload.get("resourceId")
            if resource_type not in {"document", "workspace"} or not isinstance(resource_id, str) or not resource_id or "/" in resource_id:
                self.send_json(400, {"error": "invalid_favorite"})
                return
            resource, role = _get_resource_access(resource_type, resource_id, current_user.user_id)
            if resource is None:
                self.send_json(404, {"error": "not_found"})
                return
            if role is None or _ROLE_RANK.get(role, -1) < _ROLE_RANK["viewer"]:
                self.send_json(403, {"error": "forbidden"})
                return
            favorite = db.add_favorite(
                current_user.user_id, resource_type, resource_id,
                datetime.now(timezone.utc).isoformat(),
            )
            self.send_json(200, {"favorite": favorite})
            return

        # POST /api/workspaces
        if path == "/api/workspaces":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            payload = _read_json_body(self)
            new_id = f"ws-{uuid.uuid4().hex[:8]}"
            ws = {
                "workspaceId": new_id,
                "name": payload.get("name", "Untitled Workspace"),
                "ownerId": current_user.user_id,
                "isPersonal": False,
                "settings": payload.get("settings", {
                    "allowLinkSharing": True,
                    "agentAutoApprove": False,
                }),
                "createdAt": datetime.now(timezone.utc).isoformat(),
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }
            db.create_workspace(ws)
            self.send_json(201, ws)
            return

        # POST /api/workspaces/{workspaceId}/folders
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "workspaces" and parts[4] == "folders":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            ws_id = parts[3]
            ws = db.get_workspace_by_id(ws_id)
            role = _workspace_role(ws_id, current_user.user_id)
            if not ws or role is None or _ROLE_RANK.get(role, -1) < _ROLE_RANK["editor"]:
                self.send_json(403, {"error": "forbidden"})
                return
            payload = _read_json_body(self)
            new_id = f"folder-{uuid.uuid4().hex[:8]}"
            folder = {
                "folderId": new_id,
                "workspaceId": ws_id,
                "parentFolderId": payload.get("parentFolderId"),
                "name": payload.get("name", "New Folder"),
                "createdAt": datetime.now(timezone.utc).isoformat()
            }
            db.create_folder(folder)
            self.send_json(201, folder)
            return

        # POST /api/auth/lease
        if path == "/api/auth/lease":
            payload = _read_json_body(self)
            requested_role = payload.get("role")
            agent_id = payload.get("agentId")
            
            # Find available identity
            available_identity = next((u for u in virtual_user_pool if u["role"] == requested_role ), None)
            if not available_identity:
                self.send_json(400, {"error": "no_identity_available_for_role"})
                return
                
            lease_id = f"lease-{uuid.uuid4().hex[:8]}"
            pending_auth_leases[lease_id] = {
                "leaseId": lease_id,
                "agentId": agent_id,
                "userId": available_identity["userId"],
                "displayName": available_identity["displayName"],
                "role": requested_role,
                "status": "pending"
            }
            
            self.send_json(202, {"leaseId": lease_id, "status": "pending_human_approval"})
            return
            
        # POST /api/auth/lease/{leaseId}/confirm
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "auth" and parts[3] == "lease" and parts[4] == "confirm":
            # Wait, path split logic: /api/auth/lease/{leaseId}/confirm -> ['', 'api', 'auth', 'lease', '{leaseId}', 'confirm'] -> length 6
            pass

        if len(parts) == 6 and parts[1] == "api" and parts[2] == "auth" and parts[3] == "lease" and parts[5] == "confirm":
            lease_id = parts[4]
            
            # Check if already confirmed
            for token_id, token_info in active_agent_tokens.items():
                if token_info.get("leaseId") == lease_id:
                    self.send_json(200, {"tokenId": token_id, "status": "confirmed"})
                    return
                    
            if lease_id not in pending_auth_leases:
                self.send_json(404, {"error": "lease_not_found"})
                return
                
            lease = pending_auth_leases.pop(lease_id)
            user_id = lease["userId"]
            
            # Mark identity as in use
            for u in virtual_user_pool:
                if u["userId"] == user_id:
                    u["inUseBy"] = lease["agentId"]
                    break
                    
            token_id = f"token-{uuid.uuid4().hex[:12]}"
            active_agent_tokens[token_id] = {
                "tokenId": token_id,
                "agentId": lease["agentId"],
                "agentName": lease.get("displayName") or lease["agentId"],
                "humanOwnerUserId": user_id,
                "role": lease["role"],
                "leaseId": lease_id,
                "scopes": list(DEFAULT_MCP_DEMO_SCOPES),
            }
            
            self.send_json(200, {"tokenId": token_id, "status": "confirmed"})
            return

        # POST /api/documents
        if path == "/api/documents":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            payload = _read_json_body(self)
            title = payload.get("title", "Untitled Document")
            new_id = f"doc-{uuid.uuid4().hex[:8]}"
            now = datetime.now(timezone.utc).isoformat()

            template = payload.get("template")
            template_title, seed_markdown = _template_markdown(template)
            if template_title:
                title = template_title

            new_doc = DemoDocument(
                workspace_id=payload.get("workspaceId", current_user.user_id),
                document_id=new_id,
                title=title,
                created_at=now,
                updated_at=now,
                markdown=seed_markdown,
                folder_id=payload.get("folderId")
            )
            workspace = db.get_workspace_by_id(new_doc.workspace_id)
            workspace_role = _workspace_role(new_doc.workspace_id, current_user.user_id)
            if not workspace or workspace_role is None or _ROLE_RANK.get(workspace_role, -1) < _ROLE_RANK["editor"]:
                self.send_json(403, {"error": "forbidden"})
                return
            db.create_document(new_doc)
            _seed_sync_markdown(new_id, seed_markdown, _human_actor_from_user(current_user))
            
            # Log audit event for creation
            log_audit_event(new_id, _human_actor_from_user(current_user), "Created the document.")

            self.send_json(201, {
                "documentId": new_id,
                "title": title,
                "template": template,
            })
            return

        # POST /api/documents/{documentId}/view — record a "recently opened" hit for the current user
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "view":
            doc_id = parts[3]
            doc, _ = _require_doc_access(self, session_token, doc_id, "viewer")
            if doc is None:
                return
            db.record_document_view(session_token, doc_id, doc.workspace_id, datetime.now(timezone.utc).isoformat())
            self.send_json(200, {"success": True})
            return

        # POST /api/documents/{documentId}/collaborators
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "collaborators":
            doc_id = parts[3]
            payload = _read_json_body(self)

            doc, caller_role = _require_doc_access(self, session_token, doc_id, "owner")
            if doc is None:
                return

            target_user_id = payload.get("userId")
            if not target_user_id:
                self.send_json(400, {"error": "userId_required"})
                return

            # Block adding the workspace owner — they're already owner
            ws = db.get_workspace_by_id(doc.workspace_id)
            owner_id = ws.get("ownerId") if ws else doc.workspace_id
            if target_user_id == owner_id or target_user_id == doc.workspace_id:
                self.send_json(400, {"error": "user_is_already_owner"})
                return

            role = payload.get("role", "viewer")
            allowed = _GRANTABLE_ROLES.get(caller_role, [])
            if role not in allowed:
                self.send_json(403, {"error": "cannot_grant_role", "allowed": allowed})
                return

            collaborator = {
                "userId": target_user_id,
                "displayName": payload.get("displayName", "Unknown User"),
                "role": role,
                "addedAt": datetime.now(timezone.utc).isoformat(),
                "addedByUserId": session_token,
                "avatarColor": payload.get("avatarColor", "#6366f1"),
            }
            db.add_collaborator(doc_id, collaborator)
            db.set_resource_grant("document", doc_id, target_user_id, {
                "resourceType": "document",
                "resourceId": doc_id,
                "userId": target_user_id,
                "displayName": collaborator["displayName"],
                "role": role,
                "grantedAt": collaborator["addedAt"],
                "grantedByUserId": session_token,
                "avatarColor": collaborator["avatarColor"],
            })

            actor_dict = _human_actor_from_user(current_user) if current_user else _human_actor_from_headers(self.headers, session_token)
            human_act = HumanActor(
                userId=actor_dict["userId"],
                displayName=actor_dict["displayName"],
                email=actor_dict.get("email"),
            )
            db.add_audit_log(doc_id, make_audit_event(
                "document.shared", doc_id, human_act,
                {
                    "targetUserId": payload.get("userId"),
                    "role": payload.get("role"),
                    "grantedByUserId": session_token,
                }
            ))

            self.send_json(201, {"collaborator": collaborator})
            return

        # POST /api/{workspaces|folders|documents}/{id}/shares
        if len(parts) == 5 and parts[1] == "api" and parts[4] == "shares":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            resource_type = _resource_type_from_plural(parts[2])
            resource_id = parts[3]
            if not resource_type:
                self.send_json(404, {"error": "not_found"})
                return
            payload = _read_json_body(self)
            _, caller_role = _get_resource_access(resource_type, resource_id, session_token)
            if caller_role is None or _ROLE_RANK.get(caller_role, -1) < _ROLE_RANK["owner"]:
                self.send_json(403, {"error": "forbidden"})
                return
            target_user_id = payload.get("userId")
            if not target_user_id:
                self.send_json(400, {"error": "userId_required"})
                return
            role = payload.get("role", "viewer")
            allowed = _GRANTABLE_ROLES["owner"]
            if role not in allowed:
                self.send_json(403, {"error": "cannot_grant_role", "allowed": allowed})
                return
            resource, _ = _get_resource_access(resource_type, resource_id, target_user_id)
            if resource_type == "workspace":
                workspace = db.get_workspace_by_id(resource_id)
                if not workspace:
                    self.send_json(404, {"error": "workspace_not_found"})
                    return
                if target_user_id == workspace.get("ownerId") or target_user_id == resource_id:
                    self.send_json(400, {"error": "user_is_already_owner"})
                    return
            elif resource_type == "folder":
                folder = db.get_folder_by_id(resource_id)
                if not folder:
                    self.send_json(404, {"error": "folder_not_found"})
                    return
                workspace = db.get_workspace_by_id(folder.get("workspaceId", ""))
                if workspace and target_user_id == workspace.get("ownerId"):
                    self.send_json(400, {"error": "user_is_already_owner"})
                    return
            elif resource_type == "document":
                document = db.get_document_by_id(resource_id)
                if not document:
                    self.send_json(404, {"error": "document_not_found"})
                    return
                workspace = db.get_workspace_by_id(document.workspace_id)
                if workspace and target_user_id == workspace.get("ownerId"):
                    self.send_json(400, {"error": "user_is_already_owner"})
                    return

            grant = _grant_payload(
                resource_type,
                resource_id,
                target_user_id,
                payload.get("displayName", "Unknown User"),
                role,
                session_token,
                payload.get("avatarColor"),
            )
            db.set_resource_grant(resource_type, resource_id, target_user_id, grant)
            if resource_type == "document":
                db.add_collaborator(resource_id, {
                    "userId": target_user_id,
                    "displayName": grant["displayName"],
                    "role": role,
                    "addedAt": grant["grantedAt"],
                    "addedByUserId": session_token,
                    "avatarColor": grant["avatarColor"],
                })
            db.add_audit_log(_resource_audit_doc_id(resource_type, resource_id), make_audit_event(
                f"{resource_type}.shared", _resource_audit_doc_id(resource_type, resource_id), _resource_actor(current_user, session_token),
                {
                    "resourceType": resource_type,
                    "resourceId": resource_id,
                    "resourceName": _resource_display_name(resource_type, resource_id),
                    "targetUserId": target_user_id,
                    "role": role,
                    "grantedByUserId": session_token,
                }
            ))
            self.send_json(201, {"share": grant})
            return

        # POST /api/documents/{documentId}/agent-link
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "agent-link":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            doc_id = parts[3]
            if not _is_safe_document_id(doc_id):
                self.send_json(400, {"error": "invalid_document_id"})
                return
            d = db.get_document_by_id(doc_id)
            if not d:
                self.send_json(404, {"error": "not_found"})
                return
            _, caller_role = _require_doc_access(self, session_token, doc_id, "viewer")
            if caller_role is None:
                return
            payload = _read_json_body(self)
            capability = payload.get("capability") or payload.get("cap") or "propose_edit"
            if capability not in DOCLINK_CAP_RANK:
                self.send_json(400, {
                    "error": "invalid_capability",
                    "allowed": list(DOCLINK_CAP_RANK.keys()),
                })
                return
            allowed_caps = _quick_link_allowed_caps_for_role(caller_role)
            if capability not in allowed_caps:
                self.send_json(403, {
                    "error": "quick_link_capability_not_allowed",
                    "allowed": allowed_caps,
                })
                return

            now = datetime.now(timezone.utc)
            now_iso = now.isoformat()
            requested_expiry = payload.get("expiresAt")
            if isinstance(requested_expiry, str) and requested_expiry:
                try:
                    expires_at_dt = datetime.fromisoformat(requested_expiry)
                except ValueError:
                    self.send_json(400, {"error": "invalid_expires_at"})
                    return
            else:
                expires_at_dt = now + timedelta(hours=24)
            if expires_at_dt <= now:
                self.send_json(400, {"error": "invalid_expiry"})
                return
            if expires_at_dt > now + timedelta(hours=24):
                self.send_json(400, {"error": "quick_link_expiry_exceeds_maximum"})
                return
            expires_at = expires_at_dt.isoformat()

            previous_policy = db.get_quick_share_policy(doc_id)
            token = None
            bearer = None
            if (
                previous_policy
                and previous_policy.get("enabled")
                and previous_policy.get("capability") == capability
                and previous_policy.get("activeTokenId")
            ):
                existing_token = db.get_doc_token(previous_policy["activeTokenId"])
                if (
                    existing_token
                    and existing_token.get("expiresAt", "") > now_iso
                    and existing_token.get("status", "active") != "revoked"
                    and not existing_token.get("revokedAt")
                ):
                    token = existing_token
                    expires_at = token.get("expiresAt", expires_at)

            if token is None:
                if (
                    previous_policy
                    and previous_policy.get("enabled")
                    and previous_policy.get("capability") != capability
                    and previous_policy.get("activeTokenId")
                ):
                    old_token = db.get_doc_token(previous_policy["activeTokenId"])
                    if old_token and old_token.get("status") != "revoked":
                        old_token["status"] = "revoked"
                        old_token["revokedAt"] = now_iso
                        old_token["revokedByUserId"] = session_token
                        db.create_doc_token(old_token)
                token, bearer = _new_quick_link_token(doc_id, d.workspace_id, capability, expires_at, now_iso)
                db.create_doc_token(token)

            policy = {
                "documentId": doc_id,
                "workspaceId": d.workspace_id,
                "enabled": True,
                "capability": capability,
                "activeTokenId": token["tokenId"],
                "expiresAt": token["expiresAt"],
                "createdAt": previous_policy.get("createdAt") if previous_policy else now_iso,
                "createdByUserId": previous_policy.get("createdByUserId") if previous_policy else session_token,
                "updatedAt": now_iso,
                "updatedByUserId": session_token,
            }
            db.put_quick_share_policy(doc_id, policy)

            if not previous_policy or not previous_policy.get("enabled"):
                event_type = "quick_link.created"
            elif previous_policy.get("capability") != capability:
                event_type = "quick_link.capability_changed"
            else:
                event_type = "quick_link.updated"
            _add_quick_link_audit(doc_id, event_type, current_user, session_token, {
                "capability": capability,
                "previousCapability": previous_policy.get("capability") if previous_policy else None,
                "tokenId": _quick_link_public_id(token["tokenId"]),
                "expiresAt": token["expiresAt"],
            })

            self.send_json(201 if event_type == "quick_link.created" else 200, {
                "token": {"credentialId": _quick_link_public_id(token["tokenId"]), "tokenId": _quick_link_public_id(token["tokenId"]), "expiresAt": token["expiresAt"], **({"secret": bearer} if bearer else {})},
                "policy": _public_quick_share_policy(policy, token),
            })
            return

        # POST /api/documents/{documentId}/agent-link/rotate
        if len(parts) == 6 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "agent-link" and parts[5] == "rotate":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            doc_id = parts[3]
            if not _is_safe_document_id(doc_id):
                self.send_json(400, {"error": "invalid_document_id"})
                return
            d = db.get_document_by_id(doc_id)
            if not d:
                self.send_json(404, {"error": "not_found"})
                return
            _, caller_role = _require_doc_access(self, session_token, doc_id, "viewer")
            if caller_role is None:
                return
            policy = db.get_quick_share_policy(doc_id)
            capability = (policy or {}).get("capability") or "propose_edit"
            allowed_caps = _quick_link_allowed_caps_for_role(caller_role)
            if capability not in allowed_caps:
                self.send_json(403, {"error": "quick_link_capability_not_allowed", "allowed": allowed_caps})
                return
            payload = _read_json_body(self)
            now = datetime.now(timezone.utc)
            now_iso = now.isoformat()
            expires_at = (now + timedelta(hours=24)).isoformat()
            if isinstance(payload.get("expiresAt"), str) and payload.get("expiresAt"):
                try:
                    requested = datetime.fromisoformat(payload["expiresAt"])
                except ValueError:
                    self.send_json(400, {"error": "invalid_expires_at"})
                    return
                if requested <= now or requested > now + timedelta(hours=24):
                    self.send_json(400, {"error": "invalid_expiry"})
                    return
                expires_at = requested.isoformat()
            old_token_id = (policy or {}).get("activeTokenId")
            if old_token_id:
                old_token = db.get_doc_token(old_token_id)
                if old_token:
                    old_token["status"] = "revoked"
                    old_token["revokedAt"] = now_iso
                    old_token["revokedByUserId"] = session_token
                    db.create_doc_token(old_token)
            token, bearer = _new_quick_link_token(doc_id, d.workspace_id, capability, expires_at, now_iso)
            db.create_doc_token(token)
            next_policy = {
                "documentId": doc_id,
                "workspaceId": d.workspace_id,
                "enabled": True,
                "capability": capability,
                "activeTokenId": token["tokenId"],
                "expiresAt": token["expiresAt"],
                "createdAt": (policy or {}).get("createdAt") or now_iso,
                "createdByUserId": (policy or {}).get("createdByUserId") or session_token,
                "updatedAt": now_iso,
                "updatedByUserId": session_token,
                "rotatedAt": now_iso,
            }
            db.put_quick_share_policy(doc_id, next_policy)
            _add_quick_link_audit(doc_id, "quick_link.rotated", current_user, session_token, {
                "capability": capability,
                "oldTokenId": _quick_link_public_id(old_token_id),
                "tokenId": _quick_link_public_id(token["tokenId"]),
                "expiresAt": token["expiresAt"],
            })
            self.send_json(200, {
                "token": {"credentialId": token["tokenId"], "tokenId": token["tokenId"], "secret": bearer, "expiresAt": token["expiresAt"]},
                "policy": _public_quick_share_policy(next_policy, token),
            })
            return

        # POST /api/documents/{documentId}/markdown — human browser Markdown commit gateway
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "markdown":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            doc_id = parts[3]
            if not _is_safe_document_id(doc_id):
                self.send_json(400, {"error": "invalid_document_id"})
                return
            doc, _ = _require_doc_access(self, current_user.user_id, doc_id, "editor")
            if doc is None:
                return
            status, response_payload = _apply_browser_markdown_commit(doc_id, current_user, _read_json_body(self))
            self.send_json(status, response_payload)
            return

        # POST /api/documents/{documentId}/markdown/commit — compatibility shim for old clients.
        if (
            len(parts) == 6
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "markdown"
            and parts[5] == "commit"
        ):
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            doc_id = parts[3]
            if not _is_safe_document_id(doc_id):
                self.send_json(400, {"error": "invalid_document_id"})
                return
            doc, _ = _require_doc_access(self, current_user.user_id, doc_id, "editor")
            if doc is None:
                return
            status, response_payload = _apply_browser_markdown_commit(doc_id, current_user, _read_json_body(self))
            self.send_json(status, response_payload)
            return

        # POST /api/documents/{documentId}/agent-rewrite — permissioned direct agent full-document rewrite gateway
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "agent-rewrite":
            doc_id = parts[3]
            if not _is_safe_document_id(doc_id):
                self.send_json(400, {"error": "invalid_document_id"})
                return
            actor, auth_error = _agent_context_from_request(self, "documents:write", doc_id=doc_id)
            if auth_error:
                status = 401 if auth_error == "unauthorized_agent" else 403
                self.send_json(status, {"error": auth_error})
                return
            payload = _read_json_body(self)
            next_markdown = payload.get("nextMarkdown")
            base_markdown_hash = payload.get("baseMarkdownHash")
            if not isinstance(next_markdown, str) or not next_markdown.strip():
                self.send_json(400, {"error": "nextMarkdown_required"})
                return
            if not isinstance(base_markdown_hash, str) or not base_markdown_hash.strip():
                self.send_json(400, {"error": "baseMarkdownHash_required"})
                return
            sync_status, sync_payload = _post_json(
                f"{SYNC_URL}/documents/{urllib.parse.quote(doc_id)}/apply-markdown-proposal",
                {
                    "proposalId": payload.get("proposalId") or f"agent-rewrite-{uuid.uuid4()}",
                    "baseMarkdownHash": base_markdown_hash,
                    "nextMarkdown": next_markdown,
                    "actor": {
                        "actorType": "agent",
                        "agentId": actor.get("agentId"),
                        "displayName": actor.get("displayName") or actor.get("agentName"),
                    },
                },
            )
            if sync_status < 200 or sync_status >= 300:
                self.send_json(sync_status if sync_status in [400, 404, 409, 422] else 502, sync_payload)
                return
            apply_report = {
                "status": "applied",
                "appliedPatchCount": 1,
                "conflictCount": 0,
                "metadataReviewRequired": False,
                "resultMarkdownHash": _result_markdown_hash(sync_payload),
                "preservationReport": _preservation_report(sync_payload),
            }
            db.add_audit_log(doc_id, _audit_event_with_sync_diff(make_audit_event(
                "mcp.direct_write", doc_id, agent_actor_from_context(actor),
                {
                    "operation": "rewrite",
                    "baseMarkdownHash": base_markdown_hash,
                    "resultMarkdownHash": apply_report.get("resultMarkdownHash"),
                    "preservationReport": apply_report.get("preservationReport"),
                    "applyReport": apply_report,
                },
            ), sync_payload))
            self.send_json(200, {**sync_payload, "applyReport": apply_report})
            return

        # POST /api/documents/{documentId}/agent-blocks/by-id/{blockId}/edit — permissioned direct agent stable-block edit gateway
        if (
            len(parts) == 8
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "agent-blocks"
            and parts[5] == "by-id"
            and parts[7] == "edit"
        ):
            doc_id = parts[3]
            block_id = urllib.parse.unquote(parts[6])
            if not _is_safe_document_id(doc_id):
                self.send_json(400, {"error": "invalid_document_id"})
                return
            if not _is_safe_block_id(block_id):
                self.send_json(400, {"error": "invalid_block_id"})
                return
            actor, auth_error = _agent_context_from_request(self, "documents:write", doc_id=doc_id)
            if auth_error:
                status = 401 if auth_error == "unauthorized_agent" else 403
                self.send_json(status, {"error": auth_error})
                return
            payload = _read_json_body(self)
            next_markdown = payload.get("nextMarkdown")
            expected_fingerprint = payload.get("expectedFingerprint")
            compiler_report = payload.get("compilerReport") if isinstance(payload.get("compilerReport"), dict) else None
            if not isinstance(next_markdown, str) or not next_markdown.strip():
                self.send_json(400, {"error": "nextMarkdown_required"})
                return
            if not isinstance(expected_fingerprint, str) or not expected_fingerprint.strip():
                self.send_json(400, {"error": "expectedFingerprint_required"})
                return
            sync_status, sync_payload = _put_json(
                f"{SYNC_URL}/documents/{urllib.parse.quote(doc_id)}/blocks/by-id/{urllib.parse.quote(block_id)}",
                {"nextMarkdown": next_markdown, "expectedFingerprint": expected_fingerprint},
            )
            if sync_status < 200 or sync_status >= 300:
                status = sync_status if sync_status in [400, 404, 409, 422] else 502
                if sync_status == 409 and _metadata_review_required(sync_payload):
                    self.send_json(status, {
                        **sync_payload,
                        "reviewState": "metadata_review_required",
                        "applyReport": {
                            "status": "not_applied",
                            "appliedPatchCount": 0,
                            "conflictCount": 1,
                            "metadataReviewRequired": True,
                            "preservationReport": _preservation_report(sync_payload),
                            "compilerReport": compiler_report,
                            "conflicts": [sync_payload],
                        },
                    })
                    return
                self.send_json(status, sync_payload)
                return
            apply_report = {
                "status": "applied",
                "appliedPatchCount": 1,
                "conflictCount": 0,
                "metadataReviewRequired": False,
                "resultMarkdownHash": _result_markdown_hash(sync_payload),
                "preservationReport": _preservation_report(sync_payload),
                "compilerReport": compiler_report,
            }
            db.add_audit_log(doc_id, _audit_event_with_sync_diff(make_audit_event(
                "mcp.direct_write", doc_id, agent_actor_from_context(actor),
                {
                    "operation": "edit_block",
                    "blockId": block_id,
                    "expectedFingerprint": expected_fingerprint,
                    "semanticIntent": payload.get("semanticIntent"),
                    "compilerReport": compiler_report,
                    "preservationReport": apply_report.get("preservationReport"),
                    "resultMarkdownHash": apply_report.get("resultMarkdownHash"),
                    "applyReport": apply_report,
                },
            ), sync_payload))
            self.send_json(200, {**sync_payload, "applyReport": apply_report})
            return

        # POST /api/documents/{documentId}/agent-blocks/{blockIndex}/edit — legacy direct block edit path, intentionally disabled.
        if len(parts) == 7 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "agent-blocks" and parts[6] == "edit":
            doc_id = parts[3]
            if not _is_safe_document_id(doc_id):
                self.send_json(400, {"error": "invalid_document_id"})
                return
            actor, auth_error = _agent_context_from_request(self, "documents:write", doc_id=doc_id)
            if auth_error:
                status = 401 if auth_error == "unauthorized_agent" else 403
                self.send_json(status, {"error": auth_error})
                return
            self.send_json(400, {
                "error": "stable_block_id_required",
                "message": "Direct agent block edits must use /agent-blocks/by-id/{blockId}/edit.",
            })
            return

        # POST /api/documents/{documentId}/agent-blocks — permissioned direct agent append gateway
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "agent-blocks":
            doc_id = parts[3]
            if not _is_safe_document_id(doc_id):
                self.send_json(400, {"error": "invalid_document_id"})
                return
            actor, auth_error = _agent_context_from_request(self, "documents:write", doc_id=doc_id)
            if auth_error:
                status = 401 if auth_error == "unauthorized_agent" else 403
                self.send_json(status, {"error": auth_error})
                return
            payload = _read_json_body(self)
            content = payload.get("nextMarkdown") or payload.get("content")
            if not isinstance(content, str) or not content.strip():
                self.send_json(400, {"error": "nextMarkdown_required"})
                return
            sync_status, sync_payload = _post_json(
                f"{SYNC_URL}/documents/{urllib.parse.quote(doc_id)}/blocks",
                {"nextMarkdown": content},
            )
            if sync_status < 200 or sync_status >= 300:
                self.send_json(sync_status if sync_status in [400, 404, 409, 422] else 502, sync_payload)
                return
            apply_report = {
                "status": "applied",
                "appliedPatchCount": 1,
                "conflictCount": 0,
                "metadataReviewRequired": False,
                "resultMarkdownHash": _result_markdown_hash(sync_payload),
                "preservationReport": _preservation_report(sync_payload),
            }
            db.add_audit_log(doc_id, _audit_event_with_sync_diff(make_audit_event(
                "mcp.direct_write", doc_id, agent_actor_from_context(actor),
                {
                    "operation": "append_block",
                    "resultMarkdownHash": apply_report.get("resultMarkdownHash"),
                    "applyReport": apply_report,
                },
            ), sync_payload))
            self.send_json(200, {**sync_payload, "applyReport": apply_report})
            return

        # POST /api/documents/{documentId}/comments
        if (
            len(parts) == 5
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "comments"
        ):
            doc_id = parts[3]
            payload = _read_json_body(self)

            actor = payload.get("actor", {})
            if payload.get("actor", {}).get("actorType") == "agent":
                actor, auth_error = _agent_context_from_request(self, "documents:comment", doc_id=doc_id)
                if auth_error:
                    status = 401 if auth_error == "unauthorized_agent" else 403
                    self.send_json(status, {"error": auth_error})
                    return
            else:
                if current_user is None:
                    self.send_json(401, {"error": "human_auth_required"})
                    return
                doc, _ = _require_doc_access(self, current_user.user_id, doc_id, "commenter")
                if doc is None:
                    return
                actor = _human_actor_from_user(current_user)

            # Validate required fields (commentId is optional — generated server-side if absent)
            missing = [f for f in ("body", "actor") if f not in payload]
            if missing:
                self.send_json(400, {"error": "missing_fields", "fields": missing})
                return

            comment_id = payload.get("commentId") or f"comment-{uuid.uuid4().hex[:8]}"

            raw_quoted_text = payload.get("selectedText") or payload.get("quotedText") or ""
            quoted_text = raw_quoted_text[:500] + "…" if len(raw_quoted_text) > 500 else raw_quoted_text
            quoted_node_id = payload.get("quotedNodeId") or (payload.get("anchor") or {}).get("nodeId")

            comment = {
                "commentId": comment_id,
                "workspaceId": payload.get("workspaceId") or _workspace_id_for_document(doc_id),
                "documentId": doc_id,
                "actor": actor,
                "body": payload["body"],
                "status": payload.get("status", "open"),
                "createdAt": payload.get("createdAt", datetime.now(timezone.utc).isoformat()),
                "anchor": payload.get("anchor"),
                "thread": payload.get("thread", []),
                "quotedText": quoted_text,
                "quotedNodeId": quoted_node_id,
                "anchorState": "active",
            }
            if "resolvedAt" in payload:
                comment["resolvedAt"] = payload["resolvedAt"]
            if "resolvedByUserId" in payload:
                comment["resolvedByUserId"] = payload["resolvedByUserId"]
            if "selectedText" in payload:
                comment["selectedText"] = payload["selectedText"]
            if "reactions" in payload:
                comment["reactions"] = payload["reactions"]

            # Parse @mentions from comment body and resolve against active agent sessions
            import re as _re
            mention_tokens = _re.findall(r"@(\w+(?:\s+\w+)?)", payload["body"])
            mention_tokens_lower = [t.lower() for t in mention_tokens]
            if mention_tokens_lower:
                since_24h = (datetime.now(timezone.utc) - timedelta(hours=24)).isoformat()
                active_sessions = db.get_agent_sessions(doc_id, since_24h)
                now_iso = datetime.now(timezone.utc).isoformat()
                matched = []
                for session in active_sessions:
                    display = (session.get("displayName") or "").lower()
                    if any(display == tok or display.startswith(tok) for tok in mention_tokens_lower):
                        matched.append({
                            "agentId": session.get("agentId", ""),
                            "displayName": session.get("displayName", ""),
                            "mentionedAt": now_iso,
                        })
                if matched:
                    comment["mentions"] = matched

            db.add_comment(doc_id, comment)

            # Determine actor for audit
            if actor.get("actorType") == "agent":
                audit_actor = agent_actor_from_context(actor)
            else:
                audit_actor = HumanActor(
                    userId=actor.get("userId", session_token or "demo-user"),
                    displayName=actor.get("displayName", "You"),
                )
            db.add_audit_log(doc_id, make_audit_event(
                "comment.created", doc_id, audit_actor,
                {
                    "commentId": comment["commentId"],
                    "bodyExcerpt": payload.get("body", "")[:120],
                    **({"quotedText": payload["selectedText"]} if payload.get("selectedText") else {}),
                }
            ))

            self.send_json(201, {"comment": _comment_thread_record(comment)})
            return

        # POST /api/documents/{documentId}/comments/{commentId}/replies
        if (
            len(parts) == 7
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "comments"
            and parts[6] == "replies"
        ):
            doc_id = parts[3]
            comment_id = parts[5]
            payload = _read_json_body(self)

            if db.get_comment(doc_id, comment_id):
                actor_payload = payload.get("actor", {})
                if actor_payload.get("actorType") == "agent":
                    actor, auth_error = _agent_context_from_request(self, "documents:comment", doc_id=doc_id)
                    if auth_error:
                        status = 401 if auth_error == "unauthorized_agent" else 403
                        self.send_json(status, {"error": auth_error})
                        return
                else:
                    if current_user is None:
                        self.send_json(401, {"error": "human_auth_required"})
                        return
                    doc, _ = _require_doc_access(self, current_user.user_id, doc_id, "commenter")
                    if doc is None:
                        return
                    actor = _human_actor_from_user(current_user)
                body = payload.get("body", "")
                if not isinstance(body, str) or not body.strip():
                    self.send_json(400, {"error": "body_required"})
                    return
                reply = _thread_message({
                    "replyId": payload.get("replyId", f"reply-{uuid.uuid4().hex[:8]}"),
                    "actor": actor,
                    "body": body.strip(),
                    "createdAt": payload.get("createdAt", datetime.now(timezone.utc).isoformat()),
                })
                db.append_reply(doc_id, comment_id, reply)
                audit_actor = agent_actor_from_context(actor) if actor.get("actorType") == "agent" else HumanActor(
                    userId=actor.get("userId", session_token or "demo-user"),
                    displayName=actor.get("displayName", "You"),
                )
                comment = db.get_comment(doc_id, comment_id) or {}
                db.add_audit_log(doc_id, make_audit_event(
                    "comment.reply", doc_id, audit_actor,
                    {
                        "commentId": comment_id,
                        "threadId": comment.get("threadId") or comment_id,
                        "replyId": reply["replyId"],
                        "messageId": reply["messageId"],
                        "replyBody": reply["body"][:120],
                    }
                ))
                self.send_json(201, {"reply": reply, "commentId": comment_id, "threadId": comment.get("threadId") or comment_id})
            else:
                self.send_json(404, {"error": "comment_not_found"})
            return

        # POST /api/documents/{documentId}/agent-sessions  (called by MCP on first tool use)
        if (
            len(parts) == 5
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "agent-sessions"
        ):
            doc_id = parts[3]
            payload = _read_json_body(self)
            now_iso = datetime.now(timezone.utc).isoformat()
            session = {
                "sessionId": payload.get("sessionId") or str(uuid.uuid4()),
                "displayName": payload.get("displayName", "Unknown Agent"),
                "agentType": payload.get("agentType", "unknown"),
                "modelName": payload.get("modelName"),
                "userAgent": payload.get("userAgent"),
                "cap": payload.get("cap", "read"),
                "connectedAt": now_iso,
                "documentId": doc_id,
                "accessType": "quick_link",
            }
            db.record_agent_session(doc_id, session)
            self.send_json(201, {"session": session})
            return

        # POST /api/documents/{documentId}/audit/agent-operation — called by MCP after a patch/append/rewrite
        if (
            len(parts) == 6
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "audit"
            and parts[5] == "agent-operation"
        ):
            doc_id = parts[3]
            actor, auth_error = _agent_context_from_request(self, "documents:edit", doc_id=doc_id)
            if auth_error:
                status = 401 if auth_error == "unauthorized_agent" else 403
                self.send_json(status, {"error": auth_error})
                return

            payload = _read_json_body(self)
            agent_act = agent_actor_from_context(actor)
            db.add_audit_log(doc_id, make_audit_event(
                "mcp.direct_write", doc_id, agent_act,
                {
                    "operation": payload.get("operation", "edit"),
                    "summary": payload.get("summary", ""),
                    "appliedCount": payload.get("appliedCount"),
                },
            ))
            self.send_json(201, {"logged": True})
            return

        # POST /api/documents/{documentId}/proposals
        if (
            len(parts) == 5
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "proposals"
        ):
            doc_id = parts[3]
            payload = _read_json_body(self)

            actor, auth_error = _agent_context_from_request(self, "documents:propose_edit", doc_id=doc_id)
            if auth_error:
                status = 401 if auth_error == "unauthorized_agent" else 403
                self.send_json(status, {"error": auth_error})
                return

            patches = payload.get("patches")
            next_markdown = payload.get("nextMarkdown") or payload.get("markdownPatch") or payload.get("patch")
            base_markdown_hash = payload.get("baseMarkdownHash")

            if patches:
                if not isinstance(patches, list) or len(patches) == 0:
                    self.send_json(400, {"error": "patches must be a non-empty array"})
                    return
                for p in patches:
                    if not isinstance(p, dict):
                        self.send_json(400, {"error": "each patch must be an object"})
                        return
                    if not isinstance(p.get("blockId"), str) or not p["blockId"].strip():
                        self.send_json(400, {"error": "patch.blockId is required"})
                        return
                    if not p.get("beforeMarkdown") or not p.get("afterMarkdown"):
                        self.send_json(400, {"error": "patch.beforeMarkdown and patch.afterMarkdown are required"})
                        return
                    if not isinstance(p.get("fingerprint"), str) or not p["fingerprint"].strip():
                        self.send_json(400, {"error": "patch.fingerprint is required"})
                        return
                proposal = {
                    "proposalId": f"prop-{uuid.uuid4().hex[:8]}",
                    "workspaceId": payload.get("workspaceId") or _workspace_id_for_document(doc_id),
                    "documentId": doc_id,
                    "actor": actor,
                    "agentId": actor["agentId"],
                    "proposalType": "block_patches",
                    "patches": patches,
                    "rationale": payload.get("rationale"),
                    "status": "pending",
                    "createdAt": datetime.now(timezone.utc).isoformat(),
                    **_proposal_metadata_policy(payload),
                }
            elif next_markdown:
                proposal = {
                    "proposalId": f"prop-{uuid.uuid4().hex[:8]}",
                    "workspaceId": payload.get("workspaceId") or _workspace_id_for_document(doc_id),
                    "documentId": doc_id,
                    "actor": actor,
                    "agentId": actor["agentId"],
                    "proposalType": "full_replacement",
                    "baseMarkdownHash": base_markdown_hash,
                    "nextMarkdown": next_markdown,
                    "markdownPatch": next_markdown,
                    "patch": next_markdown,
                    "status": "pending",
                    "createdAt": datetime.now(timezone.utc).isoformat(),
                    **_proposal_metadata_policy(payload),
                }
            else:
                self.send_json(400, {"error": "patches or nextMarkdown required"})
                return
            db.add_proposal(doc_id, proposal)

            agent_act = agent_actor_from_context(actor)
            db.add_audit_log(doc_id, make_audit_event(
                "block.proposed", doc_id, agent_act,
                {
                    "proposalId": proposal["proposalId"],
                    "rationale": payload.get("rationale"),
                    "patchCount": len(payload.get("patches", [])) if payload.get("patches") else 1,
                }
            ))

            self.send_json(201, {"proposal": proposal})
            return

        # POST /api/documents/{documentId}/proposals/{proposalId}/accept (or reject / accept-destructive)
        if (
            len(parts) == 7
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "proposals"
            and parts[6] in ["accept", "reject", "accept-destructive"]
        ):
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            doc_id = parts[3]
            proposal_id = parts[5]
            action = parts[6]
            is_destructive = action == "accept-destructive"
            required_role = "editor" if is_destructive or action == "accept" else "commenter"
            doc_for_decision, _ = _require_doc_access(self, session_token, doc_id, required_role)
            if doc_for_decision is None:
                return
            if is_destructive:
                # Explicit second capability check, distinct from the plain
                # editor gate above: overriding a metadata fail-closed
                # decision must not be reachable by every editor implicitly.
                destructive_allowed, _ = _require_doc_access(self, session_token, doc_id, "owner")
                if destructive_allowed is None:
                    self.send_json(403, {"error": "destructive_accept_forbidden"})
                    return

            prop = db.get_proposal(doc_id, proposal_id)
            if prop:
                    if prop["status"] != "pending":
                        self.send_json(400, {"error": "proposal_already_resolved"})
                        return
                    if is_destructive and prop.get("reviewState") != "metadata_review_required":
                        self.send_json(409, {
                            "error": "destructive_accept_requires_prior_metadata_review",
                            "reviewState": prop.get("reviewState"),
                        })
                        return
                    if action in ("accept", "accept-destructive"):
                        applied_sync_payload = None
                        proposal_type = prop.get("proposalType", "full_replacement")
                        if proposal_type == "block_patches":
                            # Individual block writes are not atomic as a group. A later
                            # conflict must not leave an earlier patch applied.
                            if len(prop.get("patches", [])) != 1:
                                self.send_json(409, {
                                    "error": "atomic_multi_patch_apply_unavailable",
                                    "proposalId": proposal_id,
                                })
                                return
                            patch_errors, apply_results = _apply_block_patches(
                                doc_id, prop.get("patches", []), allow_destructive=is_destructive
                            )
                            if patch_errors:
                                metadata_required = any(item.get("metadataReviewRequired") for item in patch_errors)
                                apply_report = {
                                    "status": "not_applied",
                                    "appliedPatchCount": len(apply_results),
                                    "conflictCount": len(patch_errors),
                                    "metadataReviewRequired": metadata_required,
                                    "conflicts": patch_errors,
                                }
                                db.update_proposal(doc_id, proposal_id, {
                                    "reviewState": "metadata_review_required" if metadata_required else "apply_conflict",
                                    "lastApplyReport": apply_report,
                                })
                                if is_destructive:
                                    db.add_audit_log(doc_id, make_audit_event(
                                        "block.proposal.accept_destructive_failed", doc_id,
                                        HumanActor(
                                            userId=current_user.user_id if current_user else session_token,
                                            displayName=current_user.display_name if current_user else session_token,
                                        ),
                                        {"proposalId": proposal_id, "applyReport": apply_report, "proposerActor": _proposal_actor_snapshot(prop)},
                                    ))
                                self.send_json(409, {
                                    "error": "metadata_review_required" if metadata_required else "some_patches_conflicted",
                                    "proposalId": proposal_id,
                                    "reviewState": "metadata_review_required" if metadata_required else "apply_conflict",
                                    "applyReport": apply_report,
                                })
                                return
                            # The single supported patch has landed. Fetch the
                            # post-apply projection for its result hash.
                            # The /blocks/by-id response has no markdown hash
                            # (unlike /apply-markdown-proposal), so fetch the
                            # post-apply projection explicitly for the report.
                            result_hash = None
                            if apply_results:
                                proj_status, proj_payload = _get_sync_markdown_projection(doc_id)
                                if proj_status == 200:
                                    result_hash = proj_payload.get("markdownHash")
                            apply_report = {
                                "status": "applied",
                                "appliedPatchCount": len(apply_results),
                                "conflictCount": 0,
                                "metadataReviewRequired": False,
                                "resultMarkdownHash": result_hash,
                                "preservationReport": _preservation_report(apply_results[-1]) if apply_results else None,
                            }
                            applied_sync_payload = apply_results[-1] if apply_results else None
                        else:
                            base_markdown_hash = prop.get("baseMarkdownHash")
                            next_markdown = prop.get("nextMarkdown") or prop.get("markdownPatch") or prop.get("patch")
                            if not base_markdown_hash or not next_markdown:
                                self.send_json(400, {"error": "proposal_missing_apply_payload"})
                                return
                            sync_status, sync_payload = _post_json(
                                f"{SYNC_URL}/documents/{urllib.parse.quote(doc_id)}/apply-markdown-proposal",
                                {
                                    "proposalId": proposal_id,
                                    "baseMarkdownHash": base_markdown_hash,
                                    "nextMarkdown": next_markdown,
                                    "allowMetadataAffectingChange": is_destructive,
                                    "actor": {
                                        "actorType": "human",
                                        "userId": current_user.user_id if current_user else session_token,
                                        "displayName": current_user.display_name if current_user else session_token,
                                    },
                                },
                            )
                            if sync_status == 409:
                                metadata_required = _metadata_review_required(sync_payload)
                                apply_report = {
                                    "status": "not_applied",
                                    "appliedPatchCount": 0,
                                    "conflictCount": 1,
                                    "metadataReviewRequired": metadata_required,
                                    "preservationReport": _preservation_report(sync_payload),
                                    "conflicts": [sync_payload],
                                }
                                db.update_proposal(doc_id, proposal_id, {
                                    "reviewState": "metadata_review_required" if metadata_required else "apply_conflict",
                                    "lastApplyReport": apply_report,
                                })
                                if is_destructive:
                                    db.add_audit_log(doc_id, make_audit_event(
                                        "block.proposal.accept_destructive_failed", doc_id,
                                        HumanActor(
                                            userId=current_user.user_id if current_user else session_token,
                                            displayName=current_user.display_name if current_user else session_token,
                                        ),
                                        {"proposalId": proposal_id, "applyReport": apply_report, "proposerActor": _proposal_actor_snapshot(prop)},
                                    ))
                                self.send_json(409, {
                                    **sync_payload,
                                    "proposalId": proposal_id,
                                    "reviewState": "metadata_review_required" if metadata_required else "apply_conflict",
                                    "applyReport": apply_report,
                                })
                                return
                            if sync_status < 200 or sync_status >= 300:
                                self.send_json(502, {"error": "sync_apply_failed", "sync": sync_payload})
                                return
                            apply_report = {
                                "status": "applied",
                                "appliedPatchCount": 1,
                                "conflictCount": 0,
                                "metadataReviewRequired": False,
                                "resultMarkdownHash": _result_markdown_hash(sync_payload),
                                "preservationReport": _preservation_report(sync_payload),
                            }
                            applied_sync_payload = sync_payload
                    else:
                        apply_report = {
                            "status": "not_applied",
                            "appliedPatchCount": 0,
                            "conflictCount": 0,
                            "metadataReviewRequired": False,
                        }

                    updates = {
                        "status": "accepted" if action in ("accept", "accept-destructive") else "rejected",
                        "reviewState": "resolved",
                        "applyReport": apply_report,
                        "decidedAt": datetime.now(timezone.utc).isoformat(),
                        "decidedByUserId": session_token,
                        "destructiveConfirmation": is_destructive,
                    }
                    db.update_proposal(doc_id, proposal_id, updates)
                    updated_proposal = {**prop, **updates}

                    human_act = HumanActor(
                        userId=current_user.user_id if current_user else session_token,
                        displayName=current_user.display_name if current_user else session_token,
                    )
                    proposer_dict = prop.get("actor", {})
                    if proposer_dict.get("actorType") == "agent":
                        proposer_act = agent_actor_from_context(proposer_dict)
                    else:
                        proposer_act = HumanActor(userId=proposer_dict.get("userId",""), displayName=proposer_dict.get("displayName",""))
                    event_type = (
                        "block.proposal.accepted_destructive" if is_destructive
                        else "block.proposal.accepted" if action == "accept"
                        else "block.proposal.rejected"
                    )
                    decision_event = make_audit_event(
                        event_type, doc_id, human_act,
                        {
                            "proposalId": proposal_id,
                            "proposerActor": actor_to_dict(proposer_act),
                            "appliedPatchCount": apply_report.get("appliedPatchCount"),
                            "metadataReviewRequired": apply_report.get("metadataReviewRequired"),
                            "preservationReport": apply_report.get("preservationReport"),
                            "destructiveConfirmation": is_destructive,
                        }
                    )
                    if action in ("accept", "accept-destructive") and applied_sync_payload is not None:
                        decision_event = _audit_event_with_sync_diff(decision_event, applied_sync_payload)
                    db.add_audit_log(doc_id, decision_event)

                    self.send_json(200, {"proposal": updated_proposal, "applyReport": apply_report})
                    return

            self.send_json(404, {"error": "proposal_not_found"})
            return

        # POST /api/agents
        if path == "/api/agents":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            payload = _read_json_body(self)
            current_user_id = current_user.user_id
            agent_id = f"agent-{uuid.uuid4().hex[:12]}"
            agent = {
                "agentId": agent_id,
                "workspaceId": payload.get("workspaceId"),
                "ownerUserId": current_user_id,
                "displayName": payload.get("displayName", "Unnamed Agent"),
                "provider": payload.get("provider", "unknown"),
                "modelName": payload.get("modelName"),
                "description": payload.get("description"),
                "status": "active",
                "createdAt": datetime.now(timezone.utc).isoformat(),
                "updatedAt": datetime.now(timezone.utc).isoformat()
            }
            db.create_agent(agent)

            log_audit_event(
                payload.get("workspaceId", "global"),
                {"actorType": "human", "userId": current_user_id, "displayName": current_user_id},
                f"Created agent {agent.get('displayName')}."
            )

            self.send_json(201, {"agent": agent})
            return

        # POST /api/agents/{agentId}/revoke
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "agents" and parts[4] == "revoke":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            agent_id = parts[3]
            current_user_id = current_user.user_id
            agent = db.get_agent_by_id(agent_id)
            if not agent or agent.get("ownerUserId") != current_user_id:
                self.send_json(404, {"error": "not_found"})
                return
            db.update_agent(agent_id, {"status": "revoked", "updatedAt": datetime.now(timezone.utc).isoformat()})
            log_audit_event(
                agent.get("workspaceId", "global"),
                {"actorType": "human", "userId": current_user_id, "displayName": current_user_id},
                f"Revoked agent {agent.get('displayName')}."
            )
            conns = db.find_connector_records("connection", {"agentId": agent_id})
            for c in conns:
                try:
                    connector_svc.revoke_connection(current_user_id, c.get("connectionId"))
                except:
                    pass
            self.send_json(200, {"status": "revoked"})
            return

        # POST /api/workspaces/{workspaceId}/agents
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "workspaces" and parts[4] == "agents":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            ws_id = parts[3]
            payload = _read_json_body(self)
            current_user_id = current_user.user_id
            ws = db.get_workspace_by_id(ws_id)
            if not ws or ws.get("ownerId") != current_user_id:
                self.send_json(403, {"error": "forbidden"})
                return
            membership_id = f"mem-{uuid.uuid4().hex[:12]}"
            membership = {
                "membershipId": membership_id,
                "agentId": payload.get("agentId"),
                "workspaceId": ws_id,
                "role": payload.get("role", "viewer"),
                "scopes": payload.get("scopes", []),
                "createdByUserId": current_user_id,
                "createdAt": datetime.now(timezone.utc).isoformat()
            }
            db.create_agent_membership(membership)
            log_audit_event(
                ws_id,
                {"actorType": "human", "userId": current_user_id, "displayName": current_user_id},
                f"Granted agent {payload.get('agentId')} membership to workspace."
            )
            self.send_json(201, {"agentMembership": membership})
            return

        # POST /api/documents/{documentId}/agents
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "agents":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            doc_id = parts[3]
            payload = _read_json_body(self)
            doc, _ = _require_doc_access(self, current_user.user_id, doc_id, "owner")
            if doc is None:
                return
            current_user_id = current_user.user_id
            membership_id = f"mem-{uuid.uuid4().hex[:12]}"
            membership = {
                "membershipId": membership_id,
                "agentId": payload.get("agentId"),
                "documentId": doc_id,
                "role": payload.get("role", "viewer"),
                "scopes": payload.get("scopes", []),
                "createdByUserId": current_user_id,
                "createdAt": datetime.now(timezone.utc).isoformat()
            }
            db.create_agent_membership(membership)
            log_audit_event(
                doc_id,
                {"actorType": "human", "userId": current_user_id, "displayName": current_user_id},
                f"Granted agent {payload.get('agentId')} membership to document."
            )
            self.send_json(201, {"agentMembership": membership})
            return

        self.send_json(404, {"error": "not_found"})

    def do_PATCH(self) -> None:
        session_token = self._get_session_token()
        if not session_token:
            self.send_json(401, {"error": "unauthorized"})
            return
        try:
            current_user = self._authenticate_current_user()
            session_token = current_user.user_id
        except AuthError as error:
            self._send_auth_error(error)
            return
        parsed_url = urllib.parse.urlparse(self.path)
        path = parsed_url.path
        parts = path.split("/")

        # PATCH /api/connector/v1/grants/{grantId} — preserve the grant's createdAt.
        if len(parts) == 6 and parts[1:5] == ["api", "connector", "v1", "grants"]:
            payload = _read_json_body(self)
            try:
                if payload.get("capability") == "edit" and payload.get("confirmDirectEdit") is not True:
                    raise ConnectorError(400, "direct_edit_confirmation_required")
                grant = connector_svc.update_grant(
                    session_token, parts[5], payload.get("capability", ""),
                    int(payload["expiresInSeconds"]) if payload.get("expiresInSeconds") is not None else None,
                )
                self.send_json(200, {"grant": grant})
            except (TypeError, ValueError):
                self.send_json(400, {"error": "invalid_grant_duration"})
            except ConnectorError as e:
                self.send_json(e.status, {"error": e.code, **e.details})
            return

        # PATCH /api/acl
        if path == "/api/acl":
            payload = _read_json_body(self)
            node_id = payload.get("nodeId")
            actor_id = payload.get("actorId")
            permission = payload.get("permission")
            if node_id and actor_id and permission:
                doc = db.get_document_by_id(node_id)
                if doc:
                    doc_for_access, _ = _require_doc_access(self, session_token, node_id, "owner")
                    if doc_for_access is None:
                        return
                db.set_acl(node_id, actor_id, permission)
                if doc:
                    human_act = HumanActor(userId=current_user.user_id, displayName=current_user.display_name)
                    db.add_audit_log(node_id, make_audit_event(
                        "permission.changed", node_id, human_act,
                        {
                            "targetActorId": actor_id,
                            "permission": permission,
                            "workspaceId": doc.workspace_id,
                        },
                    ))
                self.send_json(200, {"success": True})
            else:
                self.send_json(400, {"error": "bad_request"})
            return

        # PATCH /api/auth/me — update server-owned human profile preferences.
        if path == "/api/auth/me":
            payload = _read_json_body(self)
            preferences = payload.get("preferences") if isinstance(payload.get("preferences"), dict) else {}
            try:
                updated_user = auth_svc.update_current_user_profile(
                    current_user,
                    str(payload.get("displayName") or ""),
                    preferences,
                )
            except AuthError as error:
                self._send_auth_error(error)
                return
            self.send_json(200, {"user": updated_user.public_dict()})
            return

        # PATCH /api/connector/v1/profiles/{agentProfileId} — rename/re-describe a persona
        if (
            len(parts) == 6
            and parts[1] == "api" and parts[2] == "connector" and parts[3] == "v1"
            and parts[4] == "profiles"
        ):
            payload = _read_json_body(self)
            try:
                profile = connector_svc.update_profile(
                    human_user_id=session_token,
                    agent_profile_id=parts[5],
                    display_name=payload.get("displayName"),
                    description=payload.get("description"),
                    set_default=payload.get("isDefault"),
                )
                self.send_json(200, {"agentProfile": profile})
            except ConnectorError as e:
                self.send_json(e.status, {"error": e.code, **e.details})
            return

        # PATCH /api/workspaces/{workspaceId}
        if len(parts) == 4 and parts[1] == "api" and parts[2] == "workspaces":
            ws_id = parts[3]
            payload = _read_json_body(self)
            ws = db.get_workspace_by_id(ws_id)
            if ws:
                current_user_id = session_token
                if ws.get("ownerId") != current_user_id:
                    self.send_json(403, {"error": "forbidden"})
                    return
                updates = {}
                if "name" in payload:
                    updates["name"] = payload["name"]
                if "settings" in payload:
                    updates["settings"] = payload["settings"]

                if updates:
                    updates["updated_at"] = datetime.now(timezone.utc).isoformat()
                    db.update_workspace(ws_id, updates)
                self.send_json(200, {"success": True})
            else:
                self.send_json(404, {"error": "not_found"})
            return

        # PATCH /api/documents/{documentId}/move
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "move":
            doc_id = parts[3]
            payload = _read_json_body(self)
            d, source_role = _require_doc_access(self, session_token, doc_id, "owner")
            if d:
                destination_workspace_id = payload.get("workspaceId", d.workspace_id)
                destination_role = _workspace_role(destination_workspace_id, session_token)
                if destination_role is None or _ROLE_RANK.get(destination_role, -1) < _ROLE_RANK["editor"]:
                    self.send_json(403, {"error": "destination_forbidden"})
                    return
                destination_folder_id = payload.get("folderId")
                if destination_folder_id:
                    destination_folder, folder_role = _folder_role(destination_folder_id, session_token)
                    if not destination_folder or destination_folder.get("workspaceId") != destination_workspace_id:
                        self.send_json(400, {"error": "invalid_destination_folder"})
                        return
                    if folder_role is None or _ROLE_RANK.get(folder_role, -1) < _ROLE_RANK["editor"]:
                        self.send_json(403, {"error": "destination_folder_forbidden"})
                        return
                if "workspaceId" in payload or "folderId" in payload:
                    source_workspace_id = d.workspace_id
                    source_folder_id = getattr(d, "folder_id", None)
                    db.move_document(source_workspace_id, doc_id, destination_workspace_id, destination_folder_id)
                    human_act = HumanActor(userId=current_user.user_id, displayName=current_user.display_name)
                    db.add_audit_log(doc_id, make_audit_event(
                        "permission.changed",
                        doc_id,
                        human_act,
                        {
                            "resourceType": "document",
                            "resourceId": doc_id,
                            "changeType": "resource.moved",
                            "sourceWorkspaceId": source_workspace_id,
                            "destinationWorkspaceId": destination_workspace_id,
                            "sourceFolderId": source_folder_id,
                            "destinationFolderId": destination_folder_id,
                            "note": "Effective inherited access is resolved dynamically from the new location.",
                        },
                    ))
                self.send_json(200, {"success": True})
            else:
                self.send_json(404, {"error": "not_found"})
            return

        # PATCH /api/folders/{folderId}/move
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "folders" and parts[4] == "move":
            folder_id = parts[3]
            payload = _read_json_body(self)
            found_folder = db.get_folder_by_id(folder_id)
            if found_folder:
                _, role = _folder_role(folder_id, session_token)
                if role is None or _ROLE_RANK.get(role, -1) < _ROLE_RANK["editor"]:
                    self.send_json(403, {"error": "forbidden"})
                    return
                if "parentFolderId" in payload:
                    parent_id = payload["parentFolderId"]
                    if parent_id:
                        parent_folder, parent_role = _folder_role(parent_id, session_token)
                        if not parent_folder or parent_folder.get("workspaceId") != found_folder.get("workspaceId"):
                            self.send_json(400, {"error": "invalid_parent_folder"})
                            return
                        if _is_child_folder(folder_id, parent_id):
                            self.send_json(400, {"error": "cannot_move_folder_into_descendant"})
                            return
                        if parent_role is None or _ROLE_RANK.get(parent_role, -1) < _ROLE_RANK["editor"]:
                            self.send_json(403, {"error": "parent_folder_forbidden"})
                            return
                    source_parent_id = found_folder.get("parentFolderId")
                    db.update_folder(found_folder["workspaceId"], folder_id, {"parentFolderId": payload["parentFolderId"]})
                    human_act = HumanActor(userId=current_user.user_id, displayName=current_user.display_name)
                    db.add_audit_log(_resource_audit_doc_id("folder", folder_id), make_audit_event(
                        "permission.changed",
                        _resource_audit_doc_id("folder", folder_id),
                        human_act,
                        {
                            "resourceType": "folder",
                            "resourceId": folder_id,
                            "changeType": "resource.moved",
                            "workspaceId": found_folder.get("workspaceId"),
                            "sourceParentFolderId": source_parent_id,
                            "destinationParentFolderId": payload["parentFolderId"],
                            "note": "Effective inherited access is resolved dynamically from the new location.",
                        },
                    ))
                self.send_json(200, {"success": True})
            else:
                self.send_json(404, {"error": "folder_not_found"})
            return

        # PATCH /api/documents/{documentId}
        if len(parts) == 4 and parts[1] == "api" and parts[2] == "documents":
            doc_id = parts[3]
            payload = _read_json_body(self)
            d, _ = _require_doc_access(self, session_token, doc_id, "owner")
            if d is None:
                return
            updates = {}
            if "title" in payload:
                updates["title"] = payload["title"]
            if "isArchived" in payload:
                updates["is_archived"] = payload["isArchived"]
            if updates:
                updates["updated_at"] = datetime.now(timezone.utc).isoformat()
                db.update_document(d.workspace_id, doc_id, updates)
            self.send_json(200, {"success": True})
            return

        # PATCH /api/documents/{documentId}/comments/{commentId}
        if (
            len(parts) == 6
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "comments"
        ):
            doc_id = parts[3]
            comment_id = parts[5]
            payload = _read_json_body(self)

            doc, _ = _require_doc_access(self, session_token, doc_id, "commenter")
            if doc is None:
                return
            comment = db.get_comment(doc_id, comment_id)
            if not comment:
                self.send_json(404, {"error": "comment_not_found"})
                return
            updates = {"updatedAt": datetime.now(timezone.utc).isoformat()}
            if "body" in payload:
                updates["body"] = payload["body"]
            if "toggleReaction" in payload:
                tr = payload["toggleReaction"]
                emoji = tr.get("emoji", "")
                user_id = tr.get("userId", "")
                reactions = dict(comment.get("reactions") or {})
                if emoji:
                    users = list(reactions.get(emoji, []))
                    if user_id in users:
                        users.remove(user_id)
                    else:
                        users.append(user_id)
                    if users:
                        reactions[emoji] = users
                    else:
                        reactions.pop(emoji, None)
                updates["reactions"] = reactions
            db.update_comment(doc_id, comment_id, updates)
            if "body" in payload:
                log_audit_event(doc_id, {"actorType": "human", "displayName": "Unknown"}, "Edited a comment.")
            self.send_json(200, {"comment": {**comment, **updates}})
            return

        # PATCH /api/documents/{documentId}/comments/{commentId}/resolve
        if (
            len(parts) == 7
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "comments"
            and parts[6] == "resolve"
        ):
            doc_id = parts[3]
            comment_id = parts[5]

            doc, _ = _require_doc_access(self, session_token, doc_id, "commenter")
            if doc is None:
                return
            comment = db.get_comment(doc_id, comment_id)
            if not comment:
                self.send_json(404, {"error": "comment_not_found"})
                return
            new_status = "open" if comment.get("status") == "resolved" else "resolved"
            updates = {"status": new_status}
            if new_status == "resolved":
                updates["resolvedAt"] = datetime.now(timezone.utc).isoformat()
            db.update_comment(doc_id, comment_id, updates)
            if new_status == "resolved":
                human_act = HumanActor(userId=current_user.user_id, displayName=current_user.display_name)
                db.add_audit_log(doc_id, make_audit_event(
                    "comment.resolved", doc_id, human_act,
                    {"commentId": comment_id}
                ))
            self.send_json(200, {"comment": {**comment, **updates}})
            return

        # PATCH /api/documents/{documentId}/comments/{commentId}/detach
        if (
            len(parts) == 7
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "comments"
            and parts[6] == "detach"
        ):
            doc_id = parts[3]
            comment_id = parts[5]

            doc, _ = _require_doc_access(self, session_token, doc_id, "commenter")
            if doc is None:
                return
            comment = db.get_comment(doc_id, comment_id)
            if not comment:
                self.send_json(404, {"error": "comment_not_found"})
                return
            updates = {}
            if "detachedAt" not in comment:
                updates["detachedAt"] = datetime.now(timezone.utc).isoformat()
            if updates:
                db.update_comment(doc_id, comment_id, updates)
            self.send_json(200, {"comment": {**comment, **updates}})
            return

        # PATCH /api/documents/{documentId}/collaborators/{userId}
        if (
            len(parts) == 6
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "collaborators"
        ):
            doc_id = parts[3]
            target_user_id = parts[5]
            payload = _read_json_body(self)

            doc, caller_role = _require_doc_access(self, session_token, doc_id, "owner")
            if doc is None:
                return

            # Block changing the owner's own role
            ws = db.get_workspace_by_id(doc.workspace_id)
            owner_id = ws.get("ownerId") if ws else doc.workspace_id
            if target_user_id == owner_id or target_user_id == doc.workspace_id:
                self.send_json(400, {"error": "cannot_change_owner_role"})
                return

            role = payload.get("role")
            allowed = _GRANTABLE_ROLES.get(caller_role, [])
            if role not in allowed:
                self.send_json(403, {"error": "cannot_grant_role", "allowed": allowed})
                return

            db.update_collaborator_role(doc_id, target_user_id, role)
            db.update_resource_grant_role("document", doc_id, target_user_id, role)
            actor = {"actorType": "human", "userId": session_token}
            log_audit_event(doc_id, actor, f"Changed {target_user_id} role to {role}.")
            self.send_json(200, {"success": True, "role": role})
            return

        # PATCH /api/{workspaces|folders|documents}/{id}/shares/{userId}
        if len(parts) == 6 and parts[1] == "api" and parts[4] == "shares":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            resource_type = _resource_type_from_plural(parts[2])
            resource_id = parts[3]
            target_user_id = parts[5]
            if not resource_type:
                self.send_json(404, {"error": "not_found"})
                return
            _, caller_role = _get_resource_access(resource_type, resource_id, session_token)
            if caller_role is None or _ROLE_RANK.get(caller_role, -1) < _ROLE_RANK["owner"]:
                self.send_json(403, {"error": "forbidden"})
                return
            payload = _read_json_body(self)
            role = payload.get("role")
            allowed = _GRANTABLE_ROLES["owner"]
            if role not in allowed:
                self.send_json(403, {"error": "cannot_grant_role", "allowed": allowed})
                return
            db.update_resource_grant_role(resource_type, resource_id, target_user_id, role)
            if resource_type == "document":
                db.update_collaborator_role(resource_id, target_user_id, role)
            db.add_audit_log(_resource_audit_doc_id(resource_type, resource_id), make_audit_event(
                "permission.changed", _resource_audit_doc_id(resource_type, resource_id), _resource_actor(current_user, session_token),
                {
                    "resourceType": resource_type,
                    "resourceId": resource_id,
                    "targetUserId": target_user_id,
                    "role": role,
                }
            ))
            self.send_json(200, {"success": True, "role": role})
            return

        # PATCH /api/agents/{agentId}
        if len(parts) == 4 and parts[1] == "api" and parts[2] == "agents":
            agent_id = parts[3]
            payload = _read_json_body(self)
            current_user_id = session_token
            agent = db.get_agent_by_id(agent_id)
            if not agent or agent.get("ownerUserId") != current_user_id:
                self.send_json(404, {"error": "not_found"})
                return
            updates = {
                "updatedAt": datetime.now(timezone.utc).isoformat()
            }
            if "displayName" in payload: updates["displayName"] = payload["displayName"]
            if "description" in payload: updates["description"] = payload["description"]
            if "status" in payload: updates["status"] = payload["status"]
            db.update_agent(agent_id, updates)
            log_audit_event(
                agent.get("workspaceId", "global"),
                {"actorType": "human", "userId": current_user_id, "displayName": current_user_id},
                f"Updated agent {agent.get('displayName')}."
            )
            agent.update(updates)
            self.send_json(200, {"agent": agent})
            return

        self.send_json(404, {"error": "not_found"})

    def do_DELETE(self) -> None:
        session_token = self._get_session_token()
        if not session_token:
            self.send_json(401, {"error": "unauthorized"})
            return
        try:
            current_user = self._authenticate_current_user()
            session_token = current_user.user_id
        except AuthError as error:
            self._send_auth_error(error)
            return
        parsed_url = urllib.parse.urlparse(self.path)
        path = parsed_url.path
        parts = path.split("/")

        # DELETE /api/favorites/{resourceType}/{resourceId} — only this user's bookmark.
        # Removal stays available after access is revoked so stale entries can be cleared.
        if len(parts) == 5 and parts[1:3] == ["api", "favorites"]:
            resource_type, resource_id = parts[3], urllib.parse.unquote(parts[4])
            if resource_type not in {"document", "workspace"} or not resource_id or "/" in resource_id:
                self.send_json(400, {"error": "invalid_favorite"})
                return
            db.remove_favorite(current_user.user_id, resource_type, resource_id)
            self.send_json(200, {"removed": True})
            return

        # DELETE /api/documents/{documentId}/agent-link
        if len(parts) == 5 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "agent-link":
            doc_id = parts[3]
            if not _is_safe_document_id(doc_id):
                self.send_json(400, {"error": "invalid_document_id"})
                return
            d = db.get_document_by_id(doc_id)
            if not d:
                self.send_json(404, {"error": "not_found"})
                return
            _, caller_role = _require_doc_access(self, session_token, doc_id, "viewer")
            if caller_role is None:
                return
            policy = db.get_quick_share_policy(doc_id)
            capability = (policy or {}).get("capability") or "read"
            allowed_caps = _quick_link_allowed_caps_for_role(caller_role)
            if capability not in allowed_caps:
                self.send_json(403, {"error": "quick_link_capability_not_allowed", "allowed": allowed_caps})
                return
            now_iso = datetime.now(timezone.utc).isoformat()
            active_token_id = (policy or {}).get("activeTokenId")
            if active_token_id:
                active_token = db.get_doc_token(active_token_id)
                if active_token:
                    active_token["status"] = "revoked"
                    active_token["revokedAt"] = now_iso
                    active_token["revokedByUserId"] = session_token
                    db.create_doc_token(active_token)
            disabled_policy = {
                "documentId": doc_id,
                "workspaceId": d.workspace_id,
                "enabled": False,
                "capability": capability,
                "activeTokenId": active_token_id,
                "expiresAt": (policy or {}).get("expiresAt"),
                "createdAt": (policy or {}).get("createdAt") or now_iso,
                "createdByUserId": (policy or {}).get("createdByUserId") or session_token,
                "updatedAt": now_iso,
                "updatedByUserId": session_token,
                "revokedAt": now_iso,
                "revokedByUserId": session_token,
            }
            db.put_quick_share_policy(doc_id, disabled_policy)
            _add_quick_link_audit(doc_id, "quick_link.revoked", current_user, session_token, {
                "capability": capability,
                "tokenId": _quick_link_public_id(active_token_id),
            })
            self.send_json(200, {"policy": _public_quick_share_policy(disabled_policy)})
            return

        # DELETE /api/documents/{documentId}/comments/{commentId}
        if (
            len(parts) == 6
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "comments"
        ):
            doc_id = parts[3]
            comment_id = parts[5]
            doc, role = _require_doc_access(self, session_token, doc_id, "commenter")
            if doc is None:
                return
            comment = db.get_comment(doc_id, comment_id)
            if not comment:
                self.send_json(404, {"error": "comment_not_found"})
                return
            actor = comment.get("actor") or {}
            is_comment_author = (
                actor.get("actorType") == "human"
                and actor.get("userId") == current_user.user_id
            )
            can_delete_any = _ROLE_RANK.get(role, -1) >= _ROLE_RANK["editor"]
            if not (can_delete_any or is_comment_author):
                self.send_json(403, {"error": "forbidden"})
                return
            db.delete_comment(doc_id, comment_id)
            log_audit_event(
                doc_id,
                _human_actor_from_user(current_user),
                "Deleted a comment.",
            )
            self.send_json(200, {"success": True, "commentId": comment_id})
            return

        # DELETE /api/workspaces/{workspaceId}/folders/{folderId}
        if len(parts) == 6 and parts[1] == "api" and parts[2] == "workspaces" and parts[4] == "folders":
            ws_id = parts[3]
            folder_id = parts[5]
            folder = db.get_folder_by_id(folder_id)
            if not folder:
                self.send_json(404, {"error": "not_found"})
                return
            _, role = _folder_role(folder_id, session_token)
            if role is None or _ROLE_RANK.get(role, -1) < _ROLE_RANK["owner"]:
                self.send_json(403, {"error": "forbidden"})
                return
            # Re-parent child folders and documents to workspace root
            for child in db.get_folders(ws_id):
                if child.get("parentFolderId") == folder_id:
                    db.update_folder(ws_id, child["folderId"], {"parentFolderId": None})
            for doc in db.get_documents(ws_id):
                doc_obj = doc if isinstance(doc, dict) else vars(doc)
                doc_id = doc_obj.get("documentId") or doc_obj.get("document_id")
                if doc_obj.get("folderId") == folder_id or doc_obj.get("folder_id") == folder_id:
                    db.move_document(ws_id, doc_id, ws_id, None)
            db.delete_folder(ws_id, folder_id)
            self.send_json(200, {"success": True})
            return

        # DELETE /api/documents/{documentId}
        if len(parts) == 4 and parts[1] == "api" and parts[2] == "documents":
            doc_id = parts[3]
            d, _ = _require_doc_access(self, session_token, doc_id, "owner")
            if d is None:
                return
            # Revoke all agent grants scoped to this document so existing MCP links stop working
            try:
                # Revoke all OAuth agent grants scoped to this document (nodeId == doc_id)
                active_grants = connector_svc._find("grant", nodeId=doc_id, status="active")
                revoked_at = datetime.now(timezone.utc).isoformat()
                revoked_by = session_token
                for grant in active_grants:
                    grant_id = grant.get("grantId", "")
                    if grant_id:
                        connector_svc._update("grant", grant_id, {
                            "status": "revoked",
                            "revokedAt": revoked_at,
                            "revokedByUserId": revoked_by,
                        })
            except Exception:
                pass  # Grant cleanup is best-effort; don't block the delete
            # Revoke any in-memory agent tokens scoped to this document
            to_remove = [tid for tid, info in active_agent_tokens.items()
                         if info.get("documentId") == doc_id]
            for tid in to_remove:
                active_agent_tokens.pop(tid, None)
            # Delete collaborator entries so shared users lose access
            try:
                for collab in db.get_collaborators(doc_id):
                    user_id = collab.get("userId", "")
                    if user_id:
                        db.remove_collaborator(doc_id, user_id)
            except Exception:
                pass
            db.delete_document(d.workspace_id, doc_id)
            log_audit_event(doc_id, {"actorType": "human", "displayName": session_token}, "Deleted the document.")
            self.send_json(200, {"success": True})
            return

        # DELETE /api/documents/{documentId}/collaborators/{userId}
        if (
            len(parts) == 6
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "collaborators"
        ):
            doc_id = parts[3]
            target_user_id = parts[5]

            doc, _ = _require_doc_access(self, session_token, doc_id, "owner")
            if doc is None:
                return

            ws = db.get_workspace_by_id(doc.workspace_id)
            owner_id = ws.get("ownerId") if ws else doc.workspace_id
            if target_user_id == owner_id or target_user_id == doc.workspace_id:
                self.send_json(400, {"error": "cannot_remove_owner"})
                return

            db.remove_collaborator(doc_id, target_user_id)
            db.remove_resource_grant("document", doc_id, target_user_id)
            human_act = HumanActor(userId=current_user.user_id, displayName=current_user.display_name)
            db.add_audit_log(doc_id, make_audit_event(
                "document.access.revoked", doc_id, human_act,
                {
                    "targetUserId": target_user_id,
                    "revokedByUserId": session_token,
                }
            ))
            self.send_json(200, {"success": True})
            return

        # DELETE /api/{workspaces|folders|documents}/{id}/shares/{userId}
        if len(parts) == 6 and parts[1] == "api" and parts[4] == "shares":
            if current_user is None:
                self.send_json(401, {"error": "human_auth_required"})
                return
            resource_type = _resource_type_from_plural(parts[2])
            resource_id = parts[3]
            target_user_id = parts[5]
            if not resource_type:
                self.send_json(404, {"error": "not_found"})
                return
            _, caller_role = _get_resource_access(resource_type, resource_id, session_token)
            if caller_role is None or _ROLE_RANK.get(caller_role, -1) < _ROLE_RANK["owner"]:
                self.send_json(403, {"error": "forbidden"})
                return
            db.remove_resource_grant(resource_type, resource_id, target_user_id)
            if resource_type == "document":
                db.remove_collaborator(resource_id, target_user_id)
            human_act = HumanActor(userId=current_user.user_id, displayName=current_user.display_name)
            db.add_audit_log(_resource_audit_doc_id(resource_type, resource_id), make_audit_event(
                f"{resource_type}.access.revoked", _resource_audit_doc_id(resource_type, resource_id), human_act,
                {
                    "resourceType": resource_type,
                    "resourceId": resource_id,
                    "targetUserId": target_user_id,
                    "revokedByUserId": session_token,
                }
            ))
            self.send_json(200, {"success": True})
            return

        # DELETE /api/documents/{documentId}/agent-sessions/{sessionId}
        if (
            len(parts) == 6
            and parts[1] == "api"
            and parts[2] == "documents"
            and parts[4] == "agent-sessions"
        ):
            doc_id = parts[3]
            session_id = parts[5]
            doc, _ = _require_doc_access(self, session_token, doc_id, "owner")
            if doc is None:
                return
            # Look up the session to get the cap before deleting, so we can
            # revoke the corresponding doclink token.
            since_ever = "1970-01-01T00:00:00+00:00"
            sessions = db.get_agent_sessions(doc_id, since_ever)
            target_session = next((s for s in sessions if s.get("sessionId") == session_id), None)
            cap = target_session.get("cap", "propose_edit") if target_session else None

            db.delete_agent_session(doc_id, session_id)

            # Revoke the doclink token for this cap so the agent cannot make
            # further API calls even if their MCP session is still connected.
            if cap:
                now_iso = datetime.now(timezone.utc).isoformat()
                policy = db.get_quick_share_policy(doc_id)
                if (policy or {}).get("capability") == cap and (policy or {}).get("activeTokenId"):
                    active_token = db.get_doc_token(policy["activeTokenId"])
                    if active_token:
                        active_token["status"] = "revoked"
                        active_token["revokedAt"] = now_iso
                        active_token["revokedByUserId"] = session_token
                        db.create_doc_token(active_token)
                    policy["enabled"] = False
                    policy["updatedAt"] = now_iso
                    policy["updatedByUserId"] = session_token
                    policy["revokedAt"] = now_iso
                    policy["revokedByUserId"] = session_token
                    db.put_quick_share_policy(doc_id, policy)
                revocation_key = f"doclink:{cap}:{doc_id}"
                revoked_doclinks.add(revocation_key)
                db.revoke_doclink(doc_id, cap)
                human_act = HumanActor(userId=current_user.user_id, displayName=current_user.display_name)
                db.add_audit_log(doc_id, make_audit_event(
                    "mcp.token.revoked", doc_id, human_act,
                    {
                        "sessionId": session_id,
                        "cap": cap,
                        "workspaceId": doc.workspace_id,
                    },
                ))

            self.send_json(200, {"success": True, "sessionId": session_id})
            return

        # DELETE /api/workspaces/{workspaceId}/agents/{agentId}
        if len(parts) == 6 and parts[1] == "api" and parts[2] == "workspaces" and parts[4] == "agents":
            ws_id = parts[3]
            agent_id = parts[5]
            current_user_id = session_token
            mems = db.get_agent_memberships(workspace_id=ws_id)
            target = next((m for m in mems if m.get("agentId") == agent_id), None)
            if target:
                db.delete_agent_membership(target["membershipId"])
                log_audit_event(
                    ws_id,
                    {"actorType": "human", "userId": current_user_id, "displayName": current_user_id},
                    f"Revoked agent {agent_id} membership from workspace."
                )
            self.send_json(200, {})
            return

        # DELETE /api/documents/{documentId}/agents/{agentId}
        if len(parts) == 6 and parts[1] == "api" and parts[2] == "documents" and parts[4] == "agents":
            doc_id = parts[3]
            agent_id = parts[5]
            current_user_id = session_token
            mems = db.get_agent_memberships(document_id=doc_id)
            target = next((m for m in mems if m.get("agentId") == agent_id), None)
            if target:
                db.delete_agent_membership(target["membershipId"])
                log_audit_event(
                    doc_id,
                    {"actorType": "human", "userId": current_user_id, "displayName": current_user_id},
                    f"Revoked agent {agent_id} membership from document."
                )
            self.send_json(200, {})
            return

        self.send_json(404, {"error": "not_found"})

def run_comment_ttl_cron():
    while True:
        now = datetime.now(timezone.utc)
        # Cron disabled for MVP single-table design
        for doc in []:
            doc_id = doc.get("document_id") or doc.get("id")
            bucket = db.get_comments(doc_id)
            for comment in bucket:
                if comment.get("status") == "open" and "detachedAt" in comment:
                    try:
                        detached = datetime.fromisoformat(comment["detachedAt"])
                        if (now - detached).days >= 30:
                            comment["status"] = "resolved"
                            comment["resolvedAt"] = now.isoformat()
                            print(f"Auto-resolved stale detached comment {comment['commentId']}")
                    except Exception:
                        pass
        time.sleep(3600)  # run once an hour


def main() -> None:
    threading.Thread(target=run_comment_ttl_cron, daemon=True).start()
    port = int(os.environ.get("PORT", "4000"))
    server = ThreadingHTTPServer(("", port), ApiHandler)
    print(f"insync api listening on {port} (python)")
    server.serve_forever()


if __name__ == "__main__":
    main()
