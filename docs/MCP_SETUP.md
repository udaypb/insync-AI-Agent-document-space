# MCP Setup Guide

The Insync MCP service is one trusted account-level connector. It exposes granted documents, document access requests, scoped document contexts, canonical Markdown, comments, and proposals over MCP Streamable HTTP.

> Current status: demo integration only. Authentication is not production-ready. Read [Agent Auth Implementation Status](authorization/agent-auth-implementation-status.md) before exposing this service outside a controlled environment.
> Permanent connected-agent collaboration is managed in Dashboard -> Access Control. See [Permanent Agent Collaborators](authorization/permanent-agent-collaborators.md) for the end-to-end design and spoofing controls.

## Prerequisites

In Dashboard → Access Control, **All collaborators** lists people with direct shares and connected AI agents across the workspace. An agent shown as **Connected · No access** has no resource grant. Select a resource in the tree and use **Selected resource** to inspect its direct shares and grants; inherited access may also apply. Agent permission controls are under **Manage agent permissions** in the same table section.

- Node.js 20
- API service on `http://127.0.0.1:4000`
- An MCP client that supports OAuth authorization code with PKCE and dynamic client registration
- At least one document grant for that connector connection

## Run the Service

From the repository root:

```bash
pnpm --filter @insync/mcp build
API_URL=http://127.0.0.1:4000 \
PORT=4002 \
node apps/mcp/dist/index.js
```

Development mode:

```bash
pnpm --filter @insync/mcp dev
```

Endpoints:

- Health: `GET http://127.0.0.1:4002/health`
- MCP Streamable HTTP: `GET|POST|DELETE http://127.0.0.1:4002/mcp`
- Legacy local-client SSE: `GET http://127.0.0.1:4002/sse` and `POST http://127.0.0.1:4002/message`

MCP requests require `Authorization: Bearer <connector-access-token>`. Unauthenticated clients discover the API authorization server from the MCP `WWW-Authenticate` challenge. The authorization server supports dynamic client registration, exact redirect matching, PKCE S256, workspace-bound human consent, one-hour access tokens, rotating refresh tokens, and revocation.

Local OAuth endpoints:

- Protected resource metadata: `GET /.well-known/oauth-protected-resource`
- Authorization server metadata: `GET /.well-known/oauth-authorization-server`
- Dynamic registration: `POST /oauth/register`
- Authorization: `GET /oauth/authorize`
- Token and refresh: `POST /oauth/token`
- Revocation: `POST /oauth/revoke`

## Hosted connection from Access Control

Dashboard → Access Control shows three short steps: choose an agent in the searchable catalog, sign in and approve the browser authorization prompt, then review connected AI agents below the resource access table. The catalog has separate Claude Code, Claude Desktop, ChatGPT, Codex, and Other AI agent options. For Claude Code, copy and run `claude mcp add --transport http insync https://insyncdocs.com/mcp/` in a terminal; use `/mcp` if sign-in has not opened. For Codex, run `codex mcp add insync --url https://insyncdocs.com/mcp/`. For Claude Desktop, add a custom connector named InSync using `https://insyncdocs.com/mcp/`; the card links to the [Claude custom connector guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp). OAuth consent creates the connected collaborator and its default persona. No pairing code is required for ordinary use; a code is only for explicitly choosing another persona. Connecting does not itself grant document access; grant only the required scope in Access Control.

## Local Developer Provisioning

Create or identify a workspace owned by the local demo user, then provision one workspace-bound connector connection:

```bash
curl -X POST http://127.0.0.1:4000/api/connector/v1/connections \
  -H 'Authorization: Bearer demo-user' \
  -H 'x-user-id: demo-user' \
  -H 'Content-Type: application/json' \
  -d '{
    "workspaceId": "<workspace-id>",
    "provider": "mcp-inspector",
    "externalSubject": "local-inspector",
    "agentId": "local-agent",
    "agentName": "Local MCP Agent",
    "scopes": [
      "documents:list",
      "documents:request_access",
      "documents:read",
      "documents:comment",
      "documents:propose_edit"
    ]
  }'
```

The response returns `accessToken` once. Store it only in the MCP client's local secret configuration. The database stores its SHA-256 hash, not the bearer value. This endpoint uses the repository's demo human session model and must not be exposed publicly.

After the client is connected, grant permanent access from Dashboard -> Access Control by selecting the workspace, folder, or document and adding the connected agent. Access Control writes an explicit, revocable grant for that selected scope.

Alternatively, after the client calls `insync.documents.request_access`, approve a subset of the requested scopes in Dashboard -> Access Control. Requests expire after 10 minutes; grants default to 8 hours and cannot exceed 24 hours. The client then calls `insync.documents.connect` and supplies the returned `contextId` to read, comment, or propose tools.

## Available Tools

| Tool | Current behavior |
|---|---|
| `insync.agent.whoami` | Read the OAuth connection and active persona assigned to this Streamable HTTP MCP session; reveals no document grants |
| `insync.documents.list` | Lists only documents granted to the connector connection |
| `insync.documents.request_access` | Creates a human-approval request for document access |
| `insync.documents.check_access` | Checks a request created by the same connector connection |
| `insync.documents.connect` | Creates an expiring opaque document context from an active grant |
| `insync.documents.read_markdown` | Reads canonical Markdown through an authorized context |
| `insync.documents.comment` | Creates an agent-authored comment through an authorized context |
| `insync.documents.propose_markdown_patch` | Reads the canonical hash and creates a reviewable `baseMarkdownHash + nextMarkdown` proposal |

There is no direct-write MCP tool. Accepted proposals apply through the API-to-sync hash-checked CRDT path.

## Environment Variables

| Variable | Purpose |
|---|---|
| `API_URL` | Metadata, comment, and proposal API base URL |
| `PORT` | MCP HTTP listen port; defaults to `4002` |
| `OAUTH_METADATA_URL` | Public protected-resource metadata URL returned in the MCP challenge |
| `API_BASE_URL` | Public OAuth authorization-server base URL |
| `MCP_PUBLIC_URL` | OAuth resource/audience for the public MCP endpoint |
| `INSYNC_WEB_URL` | Web origin hosting authenticated OAuth consent |

## Verified on 2026-06-27

Automated MCP service tests cover:

- unauthenticated Streamable HTTP rejection with HTTP `401`;
- session token binding;
- tool discovery;
- granted-document listing and access-required responses;
- context-based Markdown read, comment, and hash-based proposal calls.

A live local service smoke additionally covers developer connection provisioning, document access request and subset approval, context creation, canonical Markdown read, agent comment creation, grant revocation, and invalid-token rejection at MCP initialization.

The OAuth redirect and token exchange have a live local HTTP smoke. Hosted-client onboarding, browser-visible comment/proposal acceptance, transactionality, and production human authentication still require end-to-end verification.
