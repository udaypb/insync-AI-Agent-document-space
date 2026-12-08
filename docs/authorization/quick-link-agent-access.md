# Quick-Link Agent Access Design

> Status: MVP quick-sharing authorization contract.
> Last updated: 2026-10-15.
> Related: [Agent Access Control Contract](agent-auth-prd.md), [Decision Log](../architecture/decision-log.md).

## Purpose

Insync supports two agent-sharing paths:

1. Connected agent grants through MCP OAuth plus request/approve access.
2. Synthetic quick links copied from a document Share modal for low-friction agent collaboration.

A normal Insync document URL is not a credential. A quick-link MCP URL is different: it contains an opaque server-issued `temp_agt_*` token created only after a human chooses an access level in the Share modal.

The document page's MCP discovery link points to the public account endpoint `/mcp` for OAuth-connected agents. To use a single-document quick link, copy the generated HTTPS URL from Share. A hand-written `/mcp/doc/{documentId}?cap=edit` URL is invalid; `cap` alone grants nothing. Missing, expired, or revoked quick-link credentials fail as invalid links rather than starting account-level OAuth.

Quick links require no user login or agent OAuth at use time, but they are still authorization artifacts and must be handled with the same API input validation, scope enforcement, expiry, revocation, and audit discipline as other write-capable document access paths.

New links return the bearer only on creation or rotation. A normal policy read reveals only a safe credential ID; if the human loses the copied URL, they must rotate the link. Account-level `/mcp` rejects quick-link bearers: this mode never creates an OAuth connection or verified agent persona.

## Flow

```mermaid
flowchart TD
  U["Human opens document Share modal"] --> A["Select quick-link access"]
  A --> R["Read"]
  A --> C["Comment"]
  A --> P["Propose"]
  A --> E["Edit"]
  R --> B["Backend mints or reuses token"]
  C --> B
  P --> B
  E --> B
  B --> S["Safe credential ID stores bearer hash, documentId, workspaceId, capability, expiry"]
  S --> Q["Quick-share policy stores activeTokenId and selected capability"]
  Q --> L["Share modal copies /mcp/doc/{docId}?token=opaque"]
  L --> M["Agent opens MCP URL"]
  M --> V["MCP validates token with API service token"]
  V --> T["MCP exposes tools capped by backend-saved capability"]
  U --> O["Rotate or disable link"]
  O --> X["Backend revokes active token by token status"]
```

## Security Rules

- The copied URL carries only `documentId` and opaque `temp_agt_*` token.
- The copied URL must not include capability or scopes.
- Backend quick-share policy decides read/comment/propose/edit access.
- Public validation returns sanitized token metadata and safe credential ID only, never the bearer.
- New audit records and MCP context/session IDs must never contain the bearer. Existing document/actor audit responses redact known legacy token fields; old stored records still require migration.
- MCP service validation uses `x-insync-service-token` before capability/scopes are returned.
- Every API action validates token format, existence, expiry, revocation, document match, capability match, and required operation scope.
- Resumed MCP document sessions must match the validated quick-link credential that opened them.
- A lower-capability token must not be replayable as a higher-capability bearer.
- `edit` is allowed only when the backend token record was minted with `capability = "edit"`.
- Rotate and disable revoke the active token record; signed token revocation is per-token, not per document/capability.
- Legacy unsigned doclinks are disabled by default and only available with `INSYNC_ALLOW_UNSIGNED_DOCLINKS=true`.

## Capability Mapping

```text
read         -> documents:read
comment      -> documents:read, documents:comment
propose_edit -> documents:read, documents:comment, documents:propose_edit
edit         -> documents:read, documents:comment, documents:propose_edit, documents:write
```

## Implemented MVP Surface

- `GET /api/documents/{documentId}/agent-link`
- `POST /api/documents/{documentId}/agent-link`
- `POST /api/documents/{documentId}/agent-link/rotate`
- `DELETE /api/documents/{documentId}/agent-link`
- `GET /api/agent-link/validate`
- MCP `/mcp/doc/{documentId}?token=...` token validation and capability-scoped tools.

## Remaining Gaps

- Add browser-level E2E coverage for creating a quick link from the Share modal and using it through MCP.
- Migrate or expire legacy records whose database key is the bearer, and remove bearer values from stored historical audit records after preserving the required forensic trace with safe identifiers.
- Verify proxy/CDN/client log redaction for the copied bearer URL; application request-line redaction alone is insufficient.
- Move quick-share policy storage from the MVP adapter shape into the final production metadata table contract before enterprise hardening.
