# Agent Auth Implementation Status

Last verified for local OAuth/MCP harness and public deploy smoke: 2026-10-24

## Sync write revocation check (2026-11-15)

The Rust WebSocket sync service now revalidates the document bearer with the API before applying each Yjs Update or reconnect Sync Step 2. A revoked, expired, downgraded, or temporarily unverifiable credential cannot keep writing through an already-open socket. A read-only client's Step 2 remains receive-only. A Step 2 that changes Markdown is now included in edit audit; an empty handshake is not.

The sync service also rechecks read access before initial state, outbound broadcasts, and presence publication. A revoked socket closes on its next protected operation. A downgrade to viewer preserves reads and drops state from Sync Step 2. Human document access uses consistent DynamoDB reads for grants, collaborator records, and workspace-scoped ancestry.

The local OAuth/MCP harness verifies open-socket read and write revocation with real human grants and checks the accepted offline Step 2 audit in Chromium mode. Production verification depends on the canonical checkpoint cutover. See the [local harness runbook](../runbooks/local-oauth-mcp-e2e.md) and [restart recovery runbook](../runbooks/sync-restart-recovery.md).

This document separates the executable trusted-connector slice from the production OAuth target.

## Current Executable Behavior

### MCP service

- `apps/mcp` is the single supported MCP service. It exposes Streamable HTTP at `/mcp`; legacy HTTP+SSE remains only for local-client compatibility.
- Each MCP transport session captures its own bearer token. Requests cannot reuse another session with a different token.
- MCP initialization validates the bearer through the authoritative Python API before returning tool discovery.
- Account-level `/mcp` rejects document quick-link bearers; `/mcp/doc/{documentId}` remains the separate possession-based endpoint. Temporary MCP metadata uses opaque session/context IDs rather than embedding the bearer.
- Seven tools implement the granted-document workflow: list, request/check access, connect, read Markdown, comment, and propose a Markdown patch.
- All document operations go through `/api/connector/v1`; MCP does not accept caller-supplied agent identity or scopes and does not call sync directly.
- `list`, `request_access`, and `connect` accept optional `agentProfileId` only as confirmation of the persona resolved from an approved explicit pairing or the OAuth connection's active default. A mismatched selector is rejected; the tool argument cannot select a persona.
- Streamable HTTP sessions use the OAuth connection's active default persona without a second code. They can request a one-time persona-pairing code through `insync.agent.start_pairing` only when deliberately choosing a different persona; the human enters that code and selects an active persona in Access Control. Explicit approved pairing overrides the default. Contexts are bound to the creating MCP session and recheck the current persona on every use.

### Python API

- The Python API is authoritative for connector connections, access requests, grants, document contexts, authorization, and agent identity.
- Connector bearer values are returned once at developer provisioning and only SHA-256 hashes are persisted.
- OAuth authorization code with PKCE S256 supports dynamic client registration, exact redirect matching, resource binding, workspace-bound consent, one-hour access tokens, refresh rotation, and revocation.
- Every document action intersects the current connection, grant, context, expiry, revocation state, document binding, and required scope.
- `AgentProfile` records now separate the visible registered persona from the OAuth connection. New and existing connections get a default profile, direct grants are profile-bound, contexts store `agentProfileId`, and comment/proposal actor stamping derives from the profile stored in the context.
- Persona-scoped list/request/connect derive the profile from an approved explicit pairing, or the single active default profile on an OAuth connection. A caller-supplied profile ID can only match that server-derived identity. Context reads, comments, replies, and proposals recheck the identity and reject a different session, including one using the same persona. Changing the default profile invalidates existing contexts for the former default. Document-tool API routes require the MCP service credential to assert the session header; this is not cryptographic proof of the underlying agent process.
- Access requests expire after 10 minutes. Approved grants default to 8 hours and cannot exceed 24 hours.
- Connection revocation cascades to active grants; grant or document ownership changes invalidate existing contexts on their next use.
- Canonical Markdown reads call the Rust sync gateway. Proposals retain `baseMarkdownHash + nextMarkdown`; acceptance still uses the hash-checked CRDT path.
- Connector and document audit records preserve separate human and agent attribution.
- Local Compose uses the JSON adapter; hosted environments default to the DynamoDB adapter.
- Newly minted document quick links use a safe credential ID and hashed bearer, with one-time secret disclosure on create/rotate. Policy reads, validation responses, and new audit events expose only safe IDs; document/actor audit reads redact known legacy token fields. Changing capability revokes the prior credential. Legacy bearer-keyed records remain valid until migrated or expired.
- Session pairing uses a dedicated `MCP_PAIRING_SERVICE_TOKEN` and a ten-minute, hash-stored one-time code. Approval checks connection owner, workspace, active profile, and code; one API process enforces one active pairing per session and a failed-code limit. Cross-process conditional transitions and live-session proof remain open.
- The 2026-10-24 public deployment uses Auth0 with demo bearer auth disabled. The public site and health endpoints returned 200; `/mcp` returned an OAuth 401 directly, and a form-encoded token request returned a controlled OAuth 400 rather than 502. A complete hosted OAuth-to-document flow still needs consent and a live retest after deploying the session-context binding.
- A follow-up regression fix adds server-issued, hash-stored demo sessions so the visible demo-workspace path can work without accepting caller-chosen `dev:` identities. The 30-day demo bearer is separate from any legacy browser token; old demo documents are not automatically migrated. Public issuance still needs rate limiting and a retention policy.

### Human UI

- The Access page lists pending connector requests and active grants.
- The Access page lists connected MCP clients and their registered agent personas, and lets the human create a persona before granting access.
- The Access page lists pending session pairings and requires the code shown in the agent session plus a persona selection; it does not display the code itself.
- Dashboard -> Access Control is the source of truth for permanent connected-agent collaborators across workspace, folder, and document scopes.
- The Share modal distinguishes document quick links from permanent connected-agent collaboration. Permanent connected-agent management routes to Access Control.
- OAuth consent runs in the authenticated web app and requires explicit workspace selection; connector bearer tokens cannot approve consent.
- A human owner can approve or deny a request and revoke a grant.
- The document agent modal now creates document-scoped connector requests instead of leasing a human identity.

### Disabled legacy surfaces

- The unauthenticated MCP endpoints embedded in the Rust sync service are disabled by default. Local debugging requires `INSYNC_ENABLE_LEGACY_SYNC_MCP=true`.
- Python lease auth and caller-controlled `mcp_token_*` identity/scope compatibility are disabled by default. Local debugging requires `INSYNC_ENABLE_LEGACY_AGENT_AUTH=true`.
- `apps/api/src/index.ts` is not the authoritative API runtime and must not be deployed for connector auth.

## Verification Evidence

| Check | Result |
|---|---|
| Invalid and expired connector tokens | Pass |
| Missing, expired, and revoked grants | Pass |
| Scope intersection | Pass |
| Cross-connection context isolation | Pass |
| Same-bearer, cross-session context replay denial (local OAuth/MCP harness) | Pass |
| Two simultaneous MCP sessions | Pass |
| Cross-owner document move invalidates access | Pass |
| Canonical Markdown hash preserved in proposals | Pass |
| Stale proposal rejection | Pass |
| Human and agent audit attribution | Pass |
| Profile-bound grants and context authorization | Pass |
| Web typecheck and access UI tests | Pass |
| Local OAuth registration, consent, PKCE exchange, and token validation | Pass |
| Hosted ChatGPT OAuth onboarding | Not yet verified |
| Full API + sync + MCP + web E2E | Not yet automated |

Historical 2026-09-08 totals: 31 Python connector/OAuth tests, 41 MCP tests, 65 web tests, and 4 sync tests. The persona-list change was verified separately with focused Python and MCP tests; these historical totals are not a current full-suite count.

A live API + sync + MCP smoke also verified workspace-bound provisioning, 10-minute request expiry, subset approval, an 8-hour grant, canonical `sha256:` Markdown hash, agent comment attribution, revoke-next-read denial, and invalid-token rejection during MCP initialization. Browser visibility and proposal acceptance remain outside that smoke.

## Release Blockers

This slice is suitable for a controlled local engineering demo. It is not a production or hosted-ChatGPT authentication implementation.

1. Replace the repository's demo human bearer model with the production identity provider and CSRF/session controls.
2. Replace owner-only document authorization with the shared workspace membership, document ACL, role, and document-agent-policy resolver.
3. Make OAuth code consumption, refresh rotation, request approval, grant creation, revocation, and audit outbox writes transactional and idempotent.
4. Consolidate connector contracts into generated/shared types rather than independent Python, MCP, and web definitions.
5. Add a dedicated MCP profile-list/select helper so clients can guide agents when a connection has multiple active personas.
6. Add a service-level E2E test with a hosted MCP client for OAuth/discovery, persona selection, request/approve/connect, canonical read, browser-visible comment/proposal, proposal acceptance, and revoke-next-call failure.
7. Remove the default-off legacy implementations after migration consumers are confirmed absent.
8. Migrate/expire legacy quick-link records and redact historical audit data that used the bearer as `tokenId`; verify external URL/log handling.

## Persona and Session Work Remaining

- [x] Filter document discovery by the selected active persona, with multi-profile selection required and negative tests.
- [x] Enforce the OAuth credential's issued scopes as a ceiling, reject expired connections on token use/refresh, and reject broader-scope reauthorization against an existing connection.
- [ ] Define enrollment and recovery for a persona credential held outside model prompts; generic MCP clients need an explicit human-pairing fallback.
- [x] Add a local human-approved pairing fallback for Streamable HTTP MCP sessions, with one-time code disclosure and hashed persistence. This is not cryptographic host identity proof.
- [ ] Add host-held credential enrollment/recovery where supported and make pairing atomic across API replicas with verifiable live-session assertion.
- [x] Resolve persona-scoped list/request/connect from an approved explicit pairing or OAuth connection default; the server-resolved profile wins over `agentProfileId`. This is not cryptographic host proof.
- [x] Bind document contexts and each action to the approved MCP session; reject same-bearer cross-session context replay. Host-held persona proof remains open.
- [ ] Add `open_document` for normal document URLs, including grant checks and human access requests. The URL must never be a credential.
- [ ] Audit persona, connection, session, credential/key identifier, document, grant, and action without recording secrets; verify two concurrent sessions remain distinct.
- [ ] Retire document quick-link tokens only after the OAuth-only handoff flow is usable and existing links have a migration/revocation path.

## Design References

- [Permanent Agent Collaborators](permanent-agent-collaborators.md) documents how connected agents are added, granted, revoked, audited, and protected against spoofing.
- [Agent Access Control Contract](agent-auth-prd.md) remains the broader OAuth/MCP authorization contract.
- [Quick-Link Agent Access Design](quick-link-agent-access.md) documents temporary document bearer links.

## Production Target

The normative contract remains [Agent Access Control Contract](agent-auth-prd.md): one explicitly installed Insync app/MCP server, one OAuth-bound connection, and independently approved, expiring document grants. A document URL identifies a resource; it never installs a server or grants access by itself.

