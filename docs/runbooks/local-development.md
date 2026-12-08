# Local Development Runbook

## Prerequisites

* Node.js 20 or newer.
* Corepack enabled.
* Python 3.11 or newer.

## Setup

```bash
corepack enable
corepack prepare pnpm@9.15.9 --activate
pnpm install
```

## Start

Web app:

```bash
pnpm dev:web
```

Python backend services:

```bash
python3 apps/api/main.py
```

Rust sync service and Node.js 20 MCP service:

```bash
pnpm dev:sync
API_URL=http://localhost:4000 pnpm dev:mcp
```

## Health Checks

```bash
curl http://localhost:4000/health
curl http://localhost:4001/health
curl http://localhost:4002/health
curl http://localhost:4003/health
```

## Trusted Connector MCP Smoke

Build and run the TypeScript MCP service on Node.js 20:

```bash
pnpm --filter @insync/mcp build
API_URL=http://localhost:4000 PORT=4002 pnpm --filter @insync/mcp start
```

Health and public MCP endpoint:

```bash
curl http://localhost:4002/health
curl -i http://localhost:4002/mcp
```

The unauthenticated `/mcp` request should return `401`. Configure an MCP client with:

```text
URL: http://localhost:4002/mcp
Header: Authorization: Bearer <api-issued-connector-access-token>
```

## Notes

`docker compose up --build` starts the web, API, sync, and MCP services. Compose passes `API_URL=http://api:4000` to MCP and waits for the API health check before starting MCP. Direct MCP document writes are intentionally unavailable; proposals remain human-reviewed.
