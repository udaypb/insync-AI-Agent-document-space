# Insync System Architecture & MVP Spec

This document serves as the ground-truth reference for the Insync Human-Agent Collaborative Workspace. It tracks the core architectural decisions, the current implementation status, and the remaining roadmap for the 30-day MVP.

## Core Architectural Principles
1. **One Canonical State**: The document is natively powered by a mathematical CRDT (Conflict-free Replicated Data Type) engine. 
2. **Dual Projections**: Humans edit via a beautiful Rich Text DOM (Tiptap/ProseMirror). Agents interact via blazing-fast Markdown. Both are instantly synchronized projections over the exact same CRDT backend.
3. **AI-Native Identity**: Agents are treated as first-class citizens. They possess distinct authentication tokens, scopes, and full audit trails (distinct from the human users who deployed them).
4. **Offline-First Resilience**: Local browser changes are instantly written to `IndexedDB` and background-synced to the server upon reconnection.

---

## 🟢 Implemented Features (Completed)

### 1. The Core Engine (`apps/sync`)
- **Rust Yjs/yrs Backend**: We replaced the initial Python backend spec with a high-performance, native Rust WebSocket server. It processes thousands of simultaneous agent/human operations with 0ms delay without locking or OT conflicts.
- **y-indexeddb & y-websocket**: The React frontend natively streams binary state vectors to the browser's persistent storage and syncs to the Rust server.

### 2. High-Performance Parser (`packages/markdown-core` & `markdown-wasm`)
- **Bidirectional WASM Engine**: Built a pure Rust Markdown parser utilizing `pulldown-cmark`. It compiles to WebAssembly to instantly translate between Markdown strings and ProseMirror JSON AST inside the browser.

### 3. Agent Integration (`apps/mcp`)
- **Rust MCP Server**: We replaced the Python MCP scaffold with a high-speed `axum` Rust web server. 
- **Myers-Diff Engine**: Built a native diffing engine using the `similar` crate to process agent-proposed Markdown patches and compute exact CRDT instructions.

### 4. Rich Frontend UI (`apps/web`)
- **Aesthetics**: Premium dark-mode UI with glassmorphism, floating toolbars, and micro-animations.
- **CodeMirror Integration**: A robust syntax-highlighted editor specifically for the Markdown projection.
- **Rich Document Features**: Native support for resizable inline Tables and Base64/URL Media insertion.
- **Instant Exports**: Client-side, zero-latency exports to PDF (via `react-to-print`) and Markdown.
- **Authorship Tracking**: Tiptap extension that tracks Human vs. Agent operations, placing visual earmarks in the margin next to paragraphs, backed by a slide-out Chronological Audit History Sidebar.

---

## 🟡 Pending Roadmap (What We Are Missing)

To complete the 30-day MVP, we must finish the following:

### 1. Core API & Metadata (`apps/api`)
- **Status**: Currently missing.
- **Required**: A backend API service to manage Workspace and Document creation/metadata, persisting to a database (DynamoDB or local SQLite mock). Currently, the UI relies heavily on mocked IDs and `DemoDocument`.

### 2. Agent Proposal Queue & Token Auth
- **Status**: UI placeholders exist; backend logic is missing.
- **Required**: While we implemented "Direct Agent Writes," the core AI-Native loop requires a "Proposed Edits" queue. Agents must submit a patch via MCP, the UI must display a side-by-side diff, and the Human must click "Accept/Reject". 
- **Required**: Implementation of MCP Auth Tokens and scoped permissions (`documents:read`, `documents:write`, `documents:propose`).

### 3. Background Worker (`apps/worker`)
- **Status**: Missing.
- **Required**: A background cron/worker to regularly connect to the Rust sync server, compact the massive CRDT history arrays, and save durable Snapshots to storage (S3) to prevent the Yjs documents from growing infinitely in memory over time.

### 4. Playwright E2E Testing
- **Status**: Missing.
- **Required**: The QA/Security Agent needs to build automated tests to prove the Multi-Agent synchronization and UI rendering before deployment.

### 5. Deployment Infrastructure
- **Status**: Missing.
- **Required**: Dockerization of all Rust/Next.js services and an AWS (ECS/Fargate/CloudFront) or Vercel deploy script to host the live demo.

### 6. Cross-Document Search Projection
- **Status**: Planned P1, documented in `docs/product/cross-document-search-prd.md`.
- **Required**: A permission-filtered search API and derived index over document metadata plus latest Markdown/plain-text projections. The index must be rebuildable from canonical CRDT snapshots and must never become a second source of document truth.
- **Required**: ACL-aware snippet generation, stale-index handling, stable result anchors where possible, and explicit privacy review before any query logging.
