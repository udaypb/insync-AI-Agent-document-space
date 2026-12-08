# Insync Architectural Principles & Decisions

This document outlines the core architectural principles, design decisions, and boundaries that govern the Insync collaborative document runtime.

## 1. Core Data Model: One Canonical State
- **Principle**: The live document must have exactly *one* canonical state. 
- **Decision**: We utilize Yjs (CRDT) as the single source of truth for all document state. 
- **Boundary**: Rich Text (ProseMirror AST), Markdown, and Export files are all **projections** of this single canonical CRDT state. Browser state and MCP agent state must never diverge. We strictly avoid "last-write-wins" or dual sources of truth.

### 1.1 Hidden Transaction Runtime: Headless ProseMirror over CRDT

The Insync moat is the hidden runtime, not the visible editor UI or the Markdown projection.

- **Principle**: Every document mutation, regardless of origin, must normalize into the same structured transaction model before it reaches durable collaborative state.
- **Decision**: The canonical mutation path is a headless ProseMirror/Tiptap document model backed by Yjs CRDT state. Human rich-text edits, human Markdown edits, imports, MCP comments, MCP proposals, and MCP direct edits all resolve into permission-checked collaboration operations over that shared runtime.
- **Boundary**: Markdown is never canonical. Markdown is an input/output projection used for agent readability, MCP wire ergonomics, import/export, and human review. Agent-supplied Markdown patches must be parsed, validated, and compiled into safe ProseMirror/Yjs operations before changing the document.
- **Security rule**: Agents must not receive arbitrary ProseMirror step or raw Yjs update authority by default. The server normalizes agent intent into allowed operations: read projection, comment, proposed edit, or direct edit only when the saved grant/quick-link capability includes edit.
- **Research/patent framing**: Insync is a unified collaborative document runtime where heterogeneous human and agent edit sources are normalized into permission-checked headless ProseMirror transactions over a canonical CRDT state, with identity and audit preserved for every operation.

```mermaid
flowchart TD
  subgraph Inputs[Heterogeneous edit sources]
    RT[Human rich-text edit]
    HM[Human Markdown edit]
    AG[Agent MCP action]
    IM[Import/API action]
  end

  subgraph Runtime[Hidden Insync document runtime]
    N[Normalize intent]
    G[Permission and scope gate]
    T[Compile to headless ProseMirror transaction]
    Y[Apply to canonical Yjs CRDT state]
    A[Emit authorship and audit event]
  end

  subgraph Projections[Live projections]
    R[Rich Text UI]
    M[Markdown view/export]
    P[MCP read projection]
    S[Snapshots]
  end

  Inputs --> N --> G --> T --> Y --> Projections
  G --> A
  T --> A
  Y --> A
```

## 2. High-Performance Execution: Rust for the Heavy Lifting
- **Principle**: Collaborative merging, diffing, and compaction require extreme concurrency, minimal memory footprint, and high-speed binary operations.
- **Decision**: The backend cluster is written natively in Rust.
  - `apps/sync`: Uses `yrs` and `tokio` for microsecond WebSocket CRDT merges.
  - `apps/worker`: Uses Rust for blazing-fast background snapshot compaction.
  - `apps/mcp`: Uses Rust to execute computationally heavy algorithms (like Myers-diffs) natively when agents propose edits.

## 3. Shared Logic: Eliminate Architectural Drift
- **Principle**: Core transformations must behave identically across the frontend React app, the backend services, and the agent interfaces.
- **Decision**: Transformation logic (e.g., Markdown ↔ ProseMirror AST) is written exactly once in a core Rust crate (`packages/markdown-core`).
- **Boundary**: This core logic is distributed via bindings. It compiles to WebAssembly (`packages/markdown-wasm`) for the browser and Native Extensions (`packages/markdown-py`) for Python services.

## 4. MCP Agent Integration: The Tool Registry Principle
- **Principle**: AI Agents are treated as first-class collaborative citizens, but their capabilities must be highly modular, secure, and extensible.
- **Decision**: The MCP Server architecture must strictly decouple the **Transport Layer** from the **Tool Execution Layer**.
- **Boundaries**:
  - **Transport Layer**: The server (`apps/mcp`) manages SSE streams and JSON-RPC parsing. It knows *nothing* about how tools work.
  - **The Tool Registry**: A central registry manages available tools. To add a new capability, developers implement a standard `McpTool` trait (providing `name`, `schema`, and `execute`).
  - **Specialized Logic**: Complex domain logic (e.g., Rust native diffing for patches) sits strictly behind the boundary of its specific tool (e.g., `propose_markdown_patch`). It is completely invisible to the transport layer.

## 5. Seamless Discovery: Document URL as the Server Endpoint
- **Principle**: Users shouldn't have to run local CLI wrappers or manage complex configurations to connect agents to documents.
- **Decision**: Insync acts as a Remote MCP Server using the **SSE Transport Protocol**.
- **Boundary**: The live document URL natively serves as the SSE endpoint. When an agent connects, the server streams the standard `endpoint` event, handles `initialize`, and serves the `tools/list` schema seamlessly out-of-the-box.
