# Human Login Management Design

Status: draft for implementation review
Last updated: 2026-07-14

## Task: Managed Google and Email Login

### Product Manager Agent

- User story: As an Insync user, I can sign in with Google or email without Insync storing my credentials, then create and collaborate on documents using a stable Insync identity.
- Acceptance criteria:
  - Users can sign in with Google.
  - Users can sign in with email using provider-managed magic link or OTP.
  - Insync stores no passwords, IdP refresh tokens, Google access tokens, OAuth codes, or raw auth assertions.
  - Insync stores only internal user id, provider subject, email, display name, optional avatar URL, verified email status, and profile timestamps.
  - All API, sync, MCP-consent, and audit paths derive human identity from validated provider/session state, never from browser-supplied `x-user-id`.
  - Existing document ACLs, workspace roles, MCP agent grants, proposed edits, and audit rules remain Insync-owned authorization decisions.
- Demo impact: The current demo "Login" button becomes real sign-in, and the final demo user identity becomes a real `HumanUser` record rather than a localStorage-generated id.

### Principal Architecture Agent

- Architecture approach: Use a managed OIDC provider for human authentication and a narrow Insync auth boundary for identity normalization. Keep Insync as the authorization authority.
- Data model impact: Add first-class `HumanUser`, `IdentityProviderSubject`, and `UserSession` records. Update workspace owner and collaborator rows to reference internal `userId`.
- CRDT impact: Sync must stamp actor identity from the validated session before accepting document updates. Yjs content remains credential-free.
- Markdown/Rich Text impact: None directly.
- MCP impact: Human login authenticates the delegating user. MCP OAuth, `AgentConnection`, scoped tokens, document grants, and agent audit identity remain separate.

### Principal Reliability/Security Agent

- Permission impact: All document actions continue to check Insync workspace/document ACLs after authentication.
- Security risks: Account linking errors, trusting client identity headers, long-lived browser credentials, CSRF on cookie sessions, stale IdP group claims, and confusing human sessions with agent tokens.
- Reliability risks: Provider outage, JWKS rotation, expired sessions during live editing, callback routing misconfiguration, and WebSocket reconnect after session refresh.
- Audit requirements: Record login/session/account-linking security events without logging tokens or credentials.

### Engineer Agent Assignments

- frontend-editor-engineer: Replace demo login/localStorage identity with provider sign-in, authenticated app guard, `useCurrentUser`, logout, and provider-aware API calls.
- collaboration-crdt-engineer: Replace client-claimed sync identity with server-derived `SocketIdentity`; require write authorization before applying CRDT updates.
- backend-api-engineer: Add auth middleware, `GET /api/auth/me`, user upsert, provider subject mapping, route hardening, and audit actor normalization.
- mcp-agent-integration-engineer: Keep MCP OAuth separate; change consent and grant routes to use provider-derived human identity.
- infrastructure-deployment-engineer: Add auth env vars, callback/logout routing, secret management, CloudFront behaviors, and local dev provider configuration.

### QA/Security Agent

- Unit tests: Token/session validation, user upsert, provider subject linking, forged-header rejection, ACL checks.
- Integration tests: Login callback, `/api/auth/me`, workspace/document creation under real identity, sync validation, MCP consent.
- E2E tests: Google login, email login, logout, document creation, second browser collaboration, MCP approval after login redirect.
- Manual verification: Provider dashboard config, callback URLs, logout URLs, JWKS rotation behavior, local and deployed auth flows.
- Negative tests: Forged `x-user-id`, wrong JWT audience, wrong issuer, expired token, unverified email policy, cross-workspace read, CSRF on unsafe methods, revoked/deactivated user.

## Recommendation

Use a managed OIDC authentication provider for humans, with Google and email login enabled, and keep Insync's document authorization model independent.

Recommended shortlist:

1. WorkOS AuthKit if near-term enterprise SSO, SCIM, org membership, and B2B account management matter most.
2. Auth0 if the team wants a mature general-purpose identity platform with broad OIDC/social/passwordless support and strong operational controls.
3. Clerk if the fastest Next.js-first implementation and polished hosted components matter most.
4. Supabase Auth only if Insync is also adopting Supabase as a broader platform dependency; otherwise it adds a second application platform for auth alone.

For Phase 1, the product decision is **Auth0 for base human login**. The implementation must still hide Auth0 behind an `AuthProviderAdapter` so enterprise SSO providers such as WorkOS can be plugged in later without rewriting document authorization, audit, sync, or MCP delegation.

The managed provider authenticates users. Insync authorizes document access.

## Why Not Build Login Ourselves

Insync should manage none of the login credentials. Building local password login would create password storage, reset flows, MFA, brute-force protection, breach response, and deliverability burden. Those are not part of Insync's core product.

Provider-owned responsibilities:

- Google OAuth.
- Email magic link or OTP.
- Passwords if enabled later.
- MFA.
- Bot/rate protection for login.
- Hosted login UI or secure provider SDK flow.
- Provider session/token issuance.
- Account recovery and email verification.

Insync-owned responsibilities:

- Internal user id.
- Workspace membership.
- Document ACLs.
- MCP connections and document grants.
- Agent identity and scopes.
- Audit events.
- CRDT write authorization.
- Minimal user profile snapshot.

## Current Repo Findings

The current human auth model is demo-only:

- The web app stores `insync_session_token` and `insync_user_id` in localStorage.
- `authFetch` sends those values as `Authorization: Bearer ...` and `x-user-id`.
- The API treats the bearer token and `x-user-id` as user/workspace identity in multiple routes.
- The sync service receives a browser auth frame containing client-supplied `token`, `userId`, and `editorInstanceId`, then asks the API to validate it.
- MCP/agent OAuth is more mature and already separates agent identity, connection scopes, document grants, and audit.

This design replaces the human identity layer while preserving the stronger MCP model.

## Target Identity Model

### HumanUser

```ts
type HumanUser = {
  userId: string;              // internal immutable id, e.g. usr_...
  primaryEmail: string;        // normalized lowercase email
  displayName: string;
  avatarUrl?: string;
  emailVerified: boolean;
  status: "active" | "disabled" | "deleted";
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string;
};
```

### IdentityProviderSubject

```ts
type IdentityProviderSubject = {
  providerSubjectId: string;   // provider + issuer + sub
  provider: "workos" | "auth0" | "clerk" | "supabase" | "other";
  issuer: string;
  subject: string;
  userId: string;
  emailAtLinkTime: string;
  linkedAt: string;
  lastSeenAt: string;
};
```

### UserSession

If Insync issues its own server-side session cookie after provider login:

```ts
type UserSession = {
  sessionId: string;
  userId: string;
  providerSessionId?: string;
  sessionHash: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  revokedAt?: string;
};
```

Do not store provider access tokens or refresh tokens for login. If future provider API access is required, treat it as a separate integration credential with its own storage, encryption, and consent model.

## Session Strategy

Preferred production shape:

1. Browser signs in through provider-hosted Google or email login.
2. Provider returns to Insync callback.
3. Insync validates the provider result and upserts `HumanUser`.
4. Insync creates an `HttpOnly`, `Secure`, `SameSite=Lax` server session cookie.
5. API and web routes resolve `current_user` from that cookie.
6. Unsafe methods require CSRF protection.

Alternative MVP shape:

1. Browser uses provider SDK and receives a short-lived provider access/session token.
2. API validates each token using issuer, audience, expiry, not-before, algorithm allowlist, and JWKS.
3. The frontend stores no long-lived Insync token. Prefer in-memory provider SDK state over localStorage.

The server-session option is cleaner for the current API because Python routes, OAuth consent pages, and sync validation can share one `current_user` resolver. Provider JWT validation is still useful for service-to-service and transitional flows.

## Auth Boundary

Add one API boundary:

```py
current_user = authenticate_human_request(request)
```

It must:

- Validate session cookie or provider JWT.
- Check issuer and audience.
- Check expiry, issued-at, and not-before.
- Validate signature using cached JWKS when JWT-based.
- Refresh JWKS on unknown `kid` and fail closed on JWKS fetch/parse failures.
- Reject disabled/deleted users.
- Upsert the minimal user/profile snapshot.
- Return `{ userId, email, displayName, emailVerified }`.
- Never trust browser-supplied `x-user-id`, `x-user-display-name`, or comment actor payloads.

Internal service calls may continue to use service credentials, but the service must pass a verified actor context, not a client claim.

## Login Flows

### Google Login

```mermaid
sequenceDiagram
  autonumber
  actor User as Human user
  participant Web as Insync web
  participant IdP as Managed auth provider
  participant API as Insync API
  participant DB as Metadata store

  User->>Web: Click Sign in with Google
  Web->>IdP: Start OIDC authorization with state and nonce
  IdP->>User: Google consent/login
  IdP-->>Web: Callback with provider result
  Web->>API: Complete login callback
  API->>IdP: Validate code/token/session
  API->>DB: Upsert HumanUser and provider subject
  API-->>Web: Set secure session / return authenticated state
  Web->>API: GET /api/auth/me
  API-->>Web: Current user profile
```

### Email Login

Use provider-managed magic link or OTP. The MVP should choose one, not both. OTP is better for users who switch devices or use in-app browsers; magic link is lower friction.

```mermaid
sequenceDiagram
  autonumber
  actor User as Human user
  participant Web as Insync web
  participant IdP as Managed auth provider
  participant API as Insync API

  User->>Web: Enter email
  Web->>IdP: Request magic link or OTP
  IdP-->>User: Email challenge
  User->>IdP: Complete challenge
  IdP-->>Web: Authenticated callback
  Web->>API: Complete login callback
  API-->>Web: Authenticated Insync session
```

Email normalization must be explicit. Lowercase domains and preserve local-part semantics unless the provider supplies a verified canonical email. Do not use email as the primary key.

## Authorization Model

Authentication answers "who is this human?"

Authorization remains:

```text
current_user -> workspace membership -> document ACL -> action permission
```

Rules:

- Workspace `ownerId` is an internal `userId`, not a session token.
- Collaborators store `userId`, `email`, `displayName`, and role.
- Invites may be email-based, but permissions bind to internal `userId` when accepted.
- Provider groups may seed workspace membership in a future enterprise feature, but they are not document ACLs.
- Document export/read/comment/propose/accept/reject all check Insync ACLs.

## Account Linking

Google and email identities may refer to the same person, but automatic merge is risky.

Rules:

- Link identities only from an already authenticated account or after verified ownership of both identities.
- Do not merge by email alone unless both providers assert verified email and the product explicitly accepts that trust policy.
- Provider `sub` collisions across issuers/providers never merge accounts.
- Email changes update profile data only after provider verification; they do not transfer ACLs to a different `userId`.
- Link/unlink events are audited.

## MCP and Agent Delegation

Do not merge human login with MCP OAuth.

Correct chain:

```text
HumanUser managed-auth session
-> OAuth consent
-> AgentConnection
-> scoped MCP access token
-> document grant/context
-> MCP tool call
```

Rules:

- Agent bearer tokens are never human browser sessions.
- Agent actions use `actorType = "agent"`.
- The delegating human appears as `humanOwnerUserId`.
- MCP scopes are capability ceilings, not document access grants.
- Direct write remains excluded by default and requires `documents:write`, editor/owner authority, active grant, document policy approval, and human confirmation.

## Sync and CRDT Requirements

The CRDT document remains the canonical content state and must not contain credentials.

Sync requirements:

- WebSocket auth must derive human identity from a validated provider/session credential.
- Browser-sent `userId` is ignored for authority.
- `editorInstanceId` remains a page/session bucket key only.
- `SocketIdentity` becomes:

```ts
type SocketIdentity =
  | { actorType: "human"; userId: string; displayName: string; email?: string; role: DocumentRole }
  | { actorType: "agent"; agentId: string; agentName: string; modelName?: string; humanOwnerUserId?: string; capability: string };
```

- Role/scope checks happen before applying Yjs updates.
- Expired/revoked sessions cannot continue sending sync updates.
- Offline reconnect revalidates session and ACL before applying queued updates.
- Presence metadata is stamped or constrained by the server; clients do not render arbitrary identity claims from awareness frames.
- IndexedDB/Yjs snapshots store document state only, not auth tokens or provider claims.

## API Changes

Required new or changed routes:

| Route | Purpose |
|---|---|
| `GET /api/auth/me` | Return current provider-derived Insync user |
| `POST /api/auth/logout` | Revoke/clear Insync session if server sessions are used |
| `GET/POST /auth/callback/*` | Provider callback if using backend session flow |
| `POST /api/auth/ws-token` | Optional short-lived sync token for WebSocket auth |
| `/oauth/approve` | Use `current_user.userId`, never demo token or `x-user-id` |
| `/internal/validate-token` | Validate provider/session or MCP token and return canonical actor |

Routes that must be hardened during migration:

- Document listing by workspace.
- Markdown export/read.
- Move/folder move.
- ACL read/write.
- Comment creation.
- Workspace/document creation audit.
- OAuth consent and connector grant/revoke/list.

## Frontend Changes

Required:

- Add real `/login`, callback handling, and logout.
- Remove demo localStorage session generation.
- Replace `authFetch` identity headers with provider/session-aware calls.
- Add `useCurrentUser` or equivalent.
- Protect `/dashboard`, `/document`, `/dashboard/access`, `/auth/device`, and `/oauth/authorize`.
- Redirect unauthenticated users to login and resume original URL after login.
- Clear local client caches that contain user-scoped data on logout.

Do not store durable session credentials in localStorage.

## Infrastructure Changes

Environment variables:

```text
AUTH_PROVIDER=workos|auth0|clerk|supabase
AUTH_ISSUER_URL=
AUTH_JWKS_URL=
AUTH_AUDIENCE=
AUTH_CLIENT_ID=
AUTH_CLIENT_SECRET=
AUTH_SESSION_COOKIE_NAME=insync_session
AUTH_ALLOWED_EMAIL_DOMAINS=
AUTH_REQUIRE_VERIFIED_EMAIL=true
AUTH_CALLBACK_URL=
AUTH_LOGOUT_URL=
```

Only publish non-secret values with `NEXT_PUBLIC_*`.

Deployment requirements:

- Configure provider callback and logout URLs for local and production.
- Store production secrets in AWS Secrets Manager or SSM Parameter Store.
- Ensure CloudFront routes `/auth/*`, `/oauth/*`, and `/.well-known/*` correctly.
- Forward cookies and auth headers for API/sync/MCP paths as needed.
- Add local CORS/cookie support for `localhost:3000` to API if services stay split in development.
- Support JWKS caching with rotation.

## Audit Events

Add:

- `human.login_succeeded`
- `human.login_failed`
- `human.logout`
- `human.session_created`
- `human.session_revoked`
- `human.provider_subject_linked`
- `human.provider_subject_unlinked`
- `human.email_changed`
- `human.deactivated`
- `security.csrf_rejected`
- `security.token_validation_failed`

Never audit raw cookies, JWTs, OAuth codes, authorization headers, SAML assertions, IdP refresh tokens, or magic-link/OTP secrets.

Document and agent actions continue to use the existing human/agent audit actor envelopes.

## Provider Comparison

| Provider | Fit | Pros | Tradeoffs |
|---|---|---|---|
| WorkOS AuthKit | Best strategic B2B fit | Google, email magic auth, organizations, enterprise SSO path, JWT/JWKS, strong enterprise roadmap | More enterprise-oriented setup; less drop-in UI polish than Clerk |
| Auth0 | Strong general-purpose choice | Universal Login, Google/social, passwordless email, mature tenant controls, broad docs | More configuration surface; can become complex quickly |
| Clerk | Fastest Next.js MVP | Excellent Next.js integration, session tokens/JWKS, hosted UI, Google/email support | Authorization/org model should not leak into Insync ACLs; pricing/vendor coupling to frontend patterns |
| Supabase Auth | Good if adopting Supabase | Google and passwordless email, simple JS SDK, JWTs | Less aligned with current DynamoDB/S3/Redis target architecture unless Supabase is a broader platform choice |

## WorkOS AuthKit Pros and Cons

This remains the enterprise-later option, not the Phase 1 implementation target. The Phase 1 implementation uses Auth0 and preserves a provider adapter boundary so WorkOS AuthKit or another enterprise provider can be added later.

| Area | Pros | Cons / Risks | Insync Impact |
|---|---|---|---|
| Cost now | AuthKit user management and social auth are positioned as free for a generous early-stage usage tier. | Enterprise features such as SSO, SCIM, and custom domains may become paid requirements later. | Good free MVP path without moving away from enterprise-readiness. |
| Google login | Supports Google/social login through AuthKit. | Still requires provider app configuration, callback URLs, and environment setup. | Fits "Google login, no credentials stored by Insync." |
| Email login | Supports provider-managed email Magic Auth. | Email OTP/magic-link UX may need product polish later. | Good enough for MVP email login without local passwords. |
| B2B direction | Strong path to enterprise SSO, directory sync, and organization management. | Some B2B features are not needed for the first implementation. | Best aligned with Insync's enterprise-facing direction. |
| Session model | Supports standard token/session patterns that can be validated at the Insync auth boundary. | Insync still needs server-session, CSRF, logout, sync auth, and revocation design. | Works with the proposed `current_user` resolver. |
| Next.js support | Provides a direct AuthKit Next.js integration path. | The Python API still needs its own validation/session adapter. | Web integration should be straightforward; API work remains explicit. |
| Vendor lock-in | Can be isolated behind `AuthProviderAdapter`. | WorkOS organization concepts could leak into document permissions if not contained. | Keep WorkOS at authentication only; Insync owns authorization. |
| Agent auth fit | Does not conflict with MCP OAuth if kept separate. | Human sessions must never be reused as agent credentials. | AuthKit authenticates humans; MCP OAuth and agent grants remain separate. |
| Authorization | Can supply stable authenticated user identity. | Provider groups/orgs should not become document ACLs. | Workspace roles, document ACLs, grants, and audit remain Insync-owned. |
| Long-term scale | Provides a clear route from free auth to enterprise identity features. | Enterprise customer requirements may introduce per-feature costs. | Track pricing before committing SSO/SCIM to customers. |

## Decision

Adopt a managed OIDC provider for human authentication. For Phase 1, use **Auth0** for Google/email human login. Keep WorkOS AuthKit as the enterprise-later provider candidate. Build a provider adapter so Auth0 is replaceable and does not become Insync's authorization model.

The implementation must not let provider-specific users, orgs, roles, or groups become the source of document authorization. The Insync `HumanUser.userId` is the durable actor id used by workspaces, ACLs, sync, MCP delegation, and audit.

## Test Plan

Required automated coverage:

- Google callback/session creation with mocked OIDC provider.
- Email code lifecycle, including expired, reused, malformed, and mismatched codes.
- Provider subject linking and non-linking cases.
- Forged `x-user-id`, display name, email, avatar, and provider headers.
- Invalid JWT issuer, audience, expiry, signature, `kid`, and algorithm.
- Missing, wrong, or replayed OAuth `state` and nonce.
- Missing CSRF on cookie-authenticated unsafe methods.
- Role matrix for owner/editor/commenter/viewer against document actions.
- Sync handshake authorization and revoked/expired-session denial.
- MCP grant/scope/ACL matrix.
- Audit schema tests for human and agent actors.

Release blockers:

- Any remaining path that accepts arbitrary bearer strings as human sessions.
- Any authorization path using email, provider `sub`, session token, or client header instead of internal `userId`.
- Any document/sync/MCP action without ACL enforcement.
- Any agent action audited as a human.
- Any token, OAuth code, refresh token, or email login secret appearing in logs or audit metadata.

## Rollout Plan

1. Add shared auth/user types and provider adapter interface.
2. Add provider dev tenant and env config.
3. Implement backend `current_user` resolver and `GET /api/auth/me`.
4. Add real login/logout in web and remove demo session generation.
5. Migrate workspace owner/collaborator references to internal `userId`.
6. Harden routes that currently trust `x-user-id` or skip ACL checks.
7. Update sync validation and WebSocket auth.
8. Update OAuth consent and connector grant routes to use `current_user`.
9. Add audit events and tests.
10. Remove or gate legacy demo auth paths.

## Rollback Strategy

- Keep demo auth behind `INSYNC_ENABLE_DEMO_AUTH=true` for local development only.
- Do not deploy demo auth in hosted environments.
- Make the provider adapter configurable by environment.
- If provider login fails during rollout, disable protected hosted deployment rather than falling back to trusted `x-user-id`.

## Acceptance Checklist

- [ ] Google login works locally and in hosted environment.
- [ ] Email login works locally and in hosted environment.
- [ ] `/api/auth/me` returns provider-derived user identity.
- [ ] Browser cannot impersonate another user with `x-user-id`.
- [ ] Workspace/document creation uses internal `userId`.
- [ ] Document list/read/export/comment/move/ACL routes enforce authorization.
- [ ] WebSocket sync derives actor identity server-side.
- [ ] Viewer/commenter cannot apply CRDT writes.
- [ ] MCP consent uses provider-derived human identity.
- [ ] Agent actions remain agent-authored in UI and audit.
- [ ] Logout invalidates browser session and active sync reconnects fail or reauth.
- [ ] Audit events exist for login, logout, session creation, provider linking, and token/CSRF failures.

## References

- Clerk session tokens and backend verification: https://clerk.com/docs/guides/sessions/session-tokens and https://clerk.com/docs/guides/sessions/manual-jwt-verification
- WorkOS AuthKit Next.js SDK, sessions, and magic auth: https://workos.com/docs/sdks/authkit-nextjs, https://workos.com/docs/authkit/sessions, and https://workos.com/docs/authkit/magic-auth
- Auth0 Next.js quickstart and passwordless Universal Login: https://auth0.com/docs/quickstart/webapp/nextjs and https://auth0.com/docs/authenticate/passwordless/passwordless-with-universal-login
- Supabase Google and passwordless email auth: https://supabase.com/docs/guides/auth/social-login/auth-google and https://supabase.com/docs/guides/auth/auth-email-passwordless
