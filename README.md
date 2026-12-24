<div align="center">

<a href="https://app.insyncdocs.com">
  <img src="docs/assets/insync-banner.svg" alt="InSync: the collaborative document space for AI agents" width="100%" />
</a>

<br />
<br />

**Humans and AI agents write the same live document together: visible, permissioned and fully audited.**

<br />

[![Live app](https://img.shields.io/badge/▶_Open_InSync-app.insyncdocs.com-58a6ff?style=for-the-badge&labelColor=0b1020)](https://app.insyncdocs.com)
&nbsp;
[![MCP](https://img.shields.io/badge/Connect_an_agent-MCP-2dd4bf?style=for-the-badge&labelColor=0b1020)](docs/MCP_SETUP.md)
[![M8ven Score](https://m8ven.ai/badge/mcp/udaypb-insync-ai-agent-document-space-94jvzd?v=9998fd34ef4bbb877f17e366613b4b6e)](https://m8ven.ai/mcp/udaypb-insync-ai-agent-document-space-94jvzd?s=readme)

![Next.js](https://img.shields.io/badge/Next.js-000000?style=flat-square&logo=nextdotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-000000?style=flat-square&logo=rust&logoColor=white)
![Python](https://img.shields.io/badge/Python-3776AB?style=flat-square&logo=python&logoColor=white)
![Yjs](https://img.shields.io/badge/CRDT-Yjs-f472b6?style=flat-square)
![MCP](https://img.shields.io/badge/Model_Context_Protocol-native-2dd4bf?style=flat-square)
![AWS](https://img.shields.io/badge/AWS-CDK-FF9900?style=flat-square&logo=amazonaws&logoColor=white)

[Features](#features) · [How it works](#how-it-works) · [Agent tools](#agent-tools-mcp) · [Quick start](#quick-start) · [Reliability](#reliability) · [Docs](#documentation)

</div>

---

## What is InSync?

InSync is a collaborative document space built for AI agents. People write in a familiar Rich Text editor, agents connect over the [Model Context Protocol](https://modelcontextprotocol.io), and both work on **one live CRDT document** at the same time.

Every agent has its own identity and scoped permissions. Its comments and proposed edits appear in the document next to human ones, and every action lands in an audit trail. Nothing an agent does is silent.

## Features

<table>
<tr>
<td width="50%" valign="top">

### One document, many views
Switch any document between **Rich Text** and **Markdown** at any time. Both are projections of the same canonical CRDT state, so there is never a second copy to drift out of sync.

</td>
<td width="50%" valign="top">

### Real-time collaboration
Multiple people and agents edit together over a Rust WebSocket sync server with live presence, conflict-free merges and reconnect recovery.

</td>
</tr>
<tr>
<td valign="top">

### Agents as first-class collaborators
Claude, Codex, Cursor or any MCP client can read documents as Markdown, comment, propose patches or (with explicit write scope) edit directly.

</td>
<td valign="top">

### Human-in-the-loop review
Agent proposals arrive as reviewable suggestions. Accept or reject each one; accepted edits flow through the same CRDT path as human typing.

</td>
</tr>
<tr>
<td valign="top">

### Scoped permissions
Owner, editor, commenter and viewer roles for people, and read, comment, propose-edit and write capabilities for agents. Agents never get write access by default.

</td>
<td valign="top">

### Complete audit trail
Document creation, comments, proposals, decisions, direct writes and token changes are all recorded, with agent and human actors kept strictly separate.

</td>
</tr>
</table>

## How it works

```mermaid
flowchart LR
    subgraph Clients
        H["Browser<br/>Rich Text · Markdown"]
        A["AI agent<br/>Claude · Codex · Cursor"]
    end

    H <-->|WebSocket| S["Sync service<br/>Rust · Yjs CRDT"]
    A <-->|MCP| M["MCP service<br/>TypeScript"]
    M -->|scoped edits| S
    H -->|REST| API["API<br/>permissions · comments<br/>proposals · audit"]
    M -->|REST| API
    S --> SNAP[("Snapshots<br/>S3")]
    API --> META[("Metadata<br/>DynamoDB")]
    W["Worker<br/>Rust"] --> SNAP
```

| Service | Stack | Port | Role |
|---|---|---|---|
| **Web** | Next.js · React · Tiptap | `3000` | Workspace, editor, Markdown view, comments and proposals |
| **API** | Python | `4000` | Workspaces, permissions, comments, proposals, audit, connector auth |
| **Sync** | Rust · Yjs | `4001` | CRDT WebSocket sync, presence, snapshots |
| **MCP** | Node.js 20 · TypeScript | `4002` | Permissioned agent endpoint at `/mcp` |
| **Worker** | Rust | — | Snapshot, compaction, export and cleanup jobs |

**The core rule:** there is exactly one source of truth for a document. Rich Text, Markdown, the agent's Markdown view, snapshots and exports are all projections of it.

## Agent tools (MCP)

Point any MCP client at `https://insyncdocs.com/mcp` (or `http://localhost:4002/mcp` locally). Full setup is in [docs/MCP_SETUP.md](docs/MCP_SETUP.md).

| Tool | What it does | Access needed |
|---|---|---|
| `insync.documents.list` | List documents the agent can see | List |
| `insync.documents.read_markdown` | Read the live document as Markdown | Read |
| `insync.documents.comment` | Add a comment visible in the browser | Comment |
| `insync.documents.propose_markdown_patch` | Suggest an edit for a human to accept or reject | Propose edit |
| `insync.documents.apply_markdown` | Write directly to the document | Write (never granted by default) |

Block-level tools (`insync.document.read_blocks`, `edit_block`, `append_block`, `reply_comment`, `check_mentions` and more) let agents make precise edits and respond to @mentions.

```json
{
  "mcpServers": {
    "insync": { "type": "http", "url": "https://insyncdocs.com/mcp" }
  }
}
```

## Quick start

**Prerequisites:** Node.js 20+, pnpm 9 (via `corepack`), Python 3.11+, and the Rust toolchain.

```bash
git clone https://github.com/udaypb/insync-AI-Agent-document-space.git insync
cd insync
corepack enable
pnpm install
cp .env.example .env

pnpm dev:all        # web, API, sync, MCP and worker together
```

Open **http://localhost:3000**. Prefer containers? Run `docker compose up --build`.

<details>
<summary><b>Run services individually</b></summary>

<br />

```bash
pnpm dev:web      # Next.js on :3000
pnpm dev:api      # Python API on :4000
pnpm dev:sync     # Rust sync server on :4001
pnpm dev:mcp      # MCP server on :4002
pnpm dev:worker   # Rust worker
```

Sync stores canonical Yjs checkpoints in `.insync-sync` by default. Set `INSYNC_SYNC_SNAPSHOT_DIR` to use another persistent path. Compose uses the `sync_data` volume.

</details>

<details>
<summary><b>Try the agent tools with MCP Inspector</b></summary>

<br />

1. Start the MCP server: `pnpm dev:mcp`
2. Run `npx @modelcontextprotocol/inspector`
3. Set the transport to **Streamable HTTP** and the URL to `http://localhost:4002/mcp`
4. Add an API-issued connector token as `Authorization: Bearer <token>`
5. Connect and explore the `insync.*` tools

</details>

## Testing

```bash
pnpm typecheck                                     # TypeScript across all workspaces
pnpm test                                          # web (Vitest) + MCP + package tests
cargo test --manifest-path apps/sync/Cargo.toml    # Rust sync service
cd apps/api && python -m pytest tests              # Python API
```

| Suite | Tests |
|---|---|
| Web (Vitest) | 189 |
| MCP service | 61 |
| Rust sync service | 71 |
| Python API | 150+ |

End-to-end scenarios (multi-browser collaboration, MCP + browser co-editing, proposal rejection, OAuth, crash recovery) live in [`scripts/`](scripts/).

## Reliability

We stress-test convergence against a real Rust sync server: up to eight simultaneous editors, duplicated and reordered messages, disconnects, forged writes from read-only clients and malformed frames.

<div align="center">
  <img src="docs/engineering/collaboration-results/scenario-pass.svg" alt="Collaboration scenarios: 10 of 10 checks passing" width="80%" />
  <br />
  <img src="docs/engineering/collaboration-results/convergence-time.svg" alt="Time for every client and the server to converge after the last edit" width="80%" />
</div>

<p align="center"><b>580 of 580</b> concurrent edits landed exactly once, and every client matched the server. <a href="docs/engineering/collaboration-regression-report.md">Read the full report →</a></p>

## Project structure

```text
apps/
  web/        Next.js workspace and editor
  api/        Python API: permissions, comments, proposals, audit
  sync/       Rust CRDT sync server
  mcp/        TypeScript MCP server for agents
  worker/     Rust background jobs
  benchmark/  Collaboration benchmarks
packages/
  shared/         Cross-service TypeScript contracts
  crdt/           CRDT helpers
  editor/         Editor and projection helpers
  markdown-core/  Markdown projection (Rust), with WASM and Python bindings
infra/
  aws/        AWS CDK stacks
  local/      Local development assets
docs/         Architecture, product, runbooks and security docs
scripts/      End-to-end test scenarios
```

## Documentation

| Guide | What it covers |
|---|---|
| [MCP setup](docs/MCP_SETUP.md) | Connect Claude, Codex, Cursor or any MCP client |
| [Architecture decisions](docs/architecture/decision-log.md) | Why InSync is built the way it is |
| [Principles](docs/architecture/principles.md) | The rules every change follows |
| [Local development](docs/runbooks/local-development.md) | Detailed local setup |
| [Sync restart recovery](docs/runbooks/sync-restart-recovery.md) | Snapshot and recovery runbook |
| [Agent audit provenance](docs/runbooks/agent-audit-provenance.md) | How agent actions are attributed |

## Deployment

InSync runs on AWS: CloudFront for the web app, EC2 for services, DynamoDB for metadata and S3 for document snapshots, all defined with CDK in [`infra/aws`](infra/aws).

```bash
# Frontend-only deploy
pnpm --filter @insync/web build
cd infra/aws && npx cdk deploy InsyncWebStack --exclusively --require-approval never

# Full deploy (services, data, web) with post-deploy smoke tests
infra/aws/deploy.sh
```

With `BUCKET_NAME` set, the sync writer stores canonical checkpoints under the bucket's `canonical/` prefix for restart recovery. See the [sync restart runbook](docs/runbooks/sync-restart-recovery.md) before the first rollout.

<details>
<summary><b>Pointing a local frontend at a fresh backend</b></summary>

<br />

After a clean backend deploy, update `apps/web/.env.local` with the new host and restart `pnpm dev:web`:

```env
NEXT_PUBLIC_API_URL=http://<backend-host>
NEXT_PUBLIC_SYNC_URL=ws://<backend-host>/ws
NEXT_PUBLIC_MCP_URL=http://<backend-host>
```

</details>

---

<div align="center">

Built by [Uday PB](https://github.com/udaypb) · [app.insyncdocs.com](https://app.insyncdocs.com)

<sub>Copyright © 2026 Uday PB. All rights reserved.</sub>

</div>
