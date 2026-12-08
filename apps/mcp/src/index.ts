import { randomUUID, timingSafeEqual } from "node:crypto";
import express from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  isInitializeRequest,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import {
  ConnectorApi,
  ConnectorApiError,
  type BlockPatch,
} from "./connector-api.js";
import { InSyncDocPool } from "./yjs-doc-client.js";
import * as Y from "yjs";
import {
  dbAddColumn,
  dbAddRow,
  dbDeleteRow,
  dbGetState,
  dbQuery,
  dbUpdateRow,
  getDb,
  type ColType,
} from "@insync/shared/document/inline-database";

const port = Number(process.env.PORT || 4002);
const API_URL = process.env.API_URL || "http://localhost:4000";
const SYNC_URL = process.env.SYNC_URL || "http://localhost:4001";
const OAUTH_METADATA_URL = process.env.OAUTH_METADATA_URL || `${API_URL}/.well-known/oauth-protected-resource`;

// ── Headless Yjs client pool ──────────────────────────────────────────────────
// One Y.Doc per document, connected to the Rust sync service via WebSocket.
// Used by write tools to resolve stable blockIds to current positional indices.
// The MCP server authenticates to sync as an internal peer. Production deploys
// the shared secret as INTERNAL_SERVICE_TOKEN; keep SYNC_SYSTEM_TOKEN as a
// backwards-compatible alias for local setups.
const SYNC_SYSTEM_TOKEN = process.env.SYNC_SYSTEM_TOKEN || process.env.INTERNAL_SERVICE_TOKEN || "";
const MCP_PAIRING_SERVICE_TOKEN = process.env.MCP_PAIRING_SERVICE_TOKEN || "";
const yjsPool = new InSyncDocPool(SYNC_URL, SYNC_SYSTEM_TOKEN);

type DocPoolLike = Pick<InSyncDocPool, "getOrCreate">;

type Session<T> = {
  bearerToken: string;
  server: Server;
  transport: T;
};

const streamableSessions = new Map<string, Session<StreamableHTTPServerTransport>>();
const sseSessions = new Map<string, Session<SSEServerTransport>>();

function bearerTokenFromRequest(req: express.Request): string | null {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) {
    const token = header.slice("Bearer ".length).trim();
    if (token) return token;
  }
  if (typeof req.query.token === "string" && req.query.token.trim()) {
    return req.query.token.trim();
  }
  return null;
}

function sameSecret(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function requireBearer(req: express.Request, res: express.Response): string | null {
  const token = bearerTokenFromRequest(req);
  if (token) return token;

  res.setHeader(
    "WWW-Authenticate",
    `Bearer realm="insync-mcp", resource_metadata="${OAUTH_METADATA_URL}"`,
  );
  res.status(401).json({
    error: "unauthorized",
    message: "Connect the Insync MCP server once via OAuth, then use your access token.",
  });
  return null;
}

async function validateBearer(token: string, res: express.Response): Promise<boolean> {
  // Possession-based document quick links belong only on /mcp/doc/:documentId.
  // Never let one initialize the account-level persona connector.
  if (token.startsWith("temp_agt_")) {
    res.status(403).json({ error: "quick_link_not_account_connection" });
    return false;
  }
  try {
    await new ConnectorApi(API_URL, token).validateSession();
    return true;
  } catch (error) {
    if (error instanceof ConnectorApiError) {
      res.setHeader(
        "WWW-Authenticate",
        `Bearer realm="insync-mcp", error="invalid_token", error_description="${error.errorCode}"`,
      );
      res.status(error.status === 403 ? 403 : 401).json({ error: error.errorCode });
      return false;
    }
    res.status(503).json({ error: "connector_authorization_unavailable" });
    return false;
  }
}

function requireStringArg(args: unknown, key: string): string {
  if (!args || typeof args !== "object") {
    throw new McpError(ErrorCode.InvalidParams, "Missing arguments object.");
  }
  const value = (args as Record<string, unknown>)[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new McpError(ErrorCode.InvalidParams, `Missing required argument: ${key}`);
  }
  return value.trim();
}

function optionalStringArg(args: unknown, key: string): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function optionalStringArrayArg(args: unknown, key: string): string[] | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>)[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new McpError(ErrorCode.InvalidParams, `${key} must be an array of non-empty strings.`);
  }
  return value.map((item) => item.trim());
}

type TextReplacementArg = {
  beforeText: string;
  afterText: string;
  occurrence?: number;
  carryForward?: "comments_and_anchors";
};

function optionalTextReplacementArg(args: unknown): TextReplacementArg | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>).textReplacement;
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") {
    throw new McpError(ErrorCode.InvalidParams, "textReplacement must be an object.");
  }
  const raw = value as Record<string, unknown>;
  if (typeof raw.beforeText !== "string" || raw.beforeText === "") {
    throw new McpError(ErrorCode.InvalidParams, "textReplacement.beforeText is required.");
  }
  if (typeof raw.afterText !== "string") {
    throw new McpError(ErrorCode.InvalidParams, "textReplacement.afterText is required.");
  }
  if (
    raw.occurrence !== undefined &&
    (typeof raw.occurrence !== "number" || !Number.isInteger(raw.occurrence) || raw.occurrence < 1)
  ) {
    throw new McpError(ErrorCode.InvalidParams, "textReplacement.occurrence must be a positive integer.");
  }
  if (raw.carryForward !== undefined && raw.carryForward !== "comments_and_anchors") {
    throw new McpError(ErrorCode.InvalidParams, "textReplacement.carryForward must be comments_and_anchors.");
  }
  return {
    beforeText: raw.beforeText,
    afterText: raw.afterText,
    ...(raw.occurrence !== undefined ? { occurrence: raw.occurrence as number } : {}),
    ...(raw.carryForward !== undefined ? { carryForward: raw.carryForward as "comments_and_anchors" } : {}),
  };
}

function compileTextReplacement(markdown: string, replacement: TextReplacementArg): { nextMarkdown: string; occurrence: number } {
  const occurrence = replacement.occurrence ?? 1;
  let seen = 0;
  const nextMarkdown = markdown.replaceAll(replacement.beforeText, (match) => {
    seen += 1;
    return seen === occurrence ? replacement.afterText : match;
  });
  if (seen === 0) {
    throw new McpError(ErrorCode.InvalidParams, "textReplacement.beforeText was not found in the target block.");
  }
  if (seen > 1 && replacement.occurrence === undefined) {
    throw new McpError(
      ErrorCode.InvalidParams,
      "textReplacement.beforeText appears more than once. Pass textReplacement.occurrence to choose the intended match.",
    );
  }
  if (occurrence > seen) {
    throw new McpError(ErrorCode.InvalidParams, "textReplacement.occurrence is greater than the number of matches in the target block.");
  }
  return { nextMarkdown, occurrence };
}

function optionalRecordArg(args: unknown, key: string): Record<string, unknown> | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>)[key];
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new McpError(ErrorCode.InvalidParams, `${key} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function requireRecordArg(args: unknown, key: string): Record<string, unknown> {
  const value = optionalRecordArg(args, key);
  if (!value) throw new McpError(ErrorCode.InvalidParams, `Missing required argument: ${key}`);
  return value;
}

function optionalIntegerArg(args: unknown, key: string, min: number, max: number): number | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>)[key];
  if (value === undefined) return undefined;
  if (!Number.isInteger(value)) {
    throw new McpError(ErrorCode.InvalidParams, `${key} must be an integer.`);
  }
  return Math.min(max, Math.max(min, value as number));
}

function optionalArrayArg(args: unknown, key: string): unknown[] | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>)[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new McpError(ErrorCode.InvalidParams, `${key} must be an array.`);
  }
  return value;
}

function jsonToolResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

function syncServiceHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    ...(SYNC_SYSTEM_TOKEN ? { "x-insync-service-token": SYNC_SYSTEM_TOKEN } : {}),
    ...extra,
  };
}

function connectorError(error: unknown): never {
  if (error instanceof ConnectorApiError) {
    throw new McpError(
      error.status === 401 || error.status === 403
        ? ErrorCode.InvalidRequest
        : ErrorCode.InternalError,
      `${error.errorCode}: ${error.message}`,
      { status: error.status, errorCode: error.errorCode },
    );
  }
  throw error;
}

type InlineDatabaseRef = {
  databaseId: string;
  blockIndex: number;
};

function databaseIdFromXmlElement(element: Y.XmlElement): string | null {
  if (element.nodeName !== "inlineDatabase") return null;
  const raw = element.getAttribute("databaseId");
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function collectInlineDatabaseRefs(ydoc: Y.Doc): InlineDatabaseRef[] {
  const refs: InlineDatabaseRef[] = [];
  const seen = new Set<string>();
  const topLevel = ydoc.getXmlFragment("default").toArray();

  const visit = (item: unknown, blockIndex: number) => {
    if (!(item instanceof Y.XmlElement)) return;
    const databaseId = databaseIdFromXmlElement(item);
    if (databaseId && !seen.has(databaseId)) {
      const db = getDb(ydoc, databaseId);
      if (db.get("columns")) {
        refs.push({ databaseId, blockIndex });
        seen.add(databaseId);
      }
    }
    for (const child of item.toArray()) visit(child, blockIndex);
  };

  topLevel.forEach((item, index) => visit(item, index));
  return refs;
}

function assertDatabaseAnchored(ydoc: Y.Doc, databaseId: string): InlineDatabaseRef {
  const ref = collectInlineDatabaseRefs(ydoc).find((item) => item.databaseId === databaseId);
  if (!ref) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Inline database "${databaseId}" is not anchored in this document.`,
    );
  }
  return ref;
}

function databaseSummary(ydoc: Y.Doc, ref: InlineDatabaseRef) {
  const state = dbGetState(ydoc, ref.databaseId);
  return {
    databaseId: ref.databaseId,
    title: state.title,
    blockIndex: ref.blockIndex,
    columns: state.columns,
    rowCount: state.rows.length,
  };
}

function parseDatabaseQueryOpts(args: unknown) {
  const filter = optionalRecordArg(args, "filter");
  const sort = optionalRecordArg(args, "sort");
  const limit = optionalIntegerArg(args, "limit", 1, 500);
  return {
    ...(filter ? {
      filter: {
        column: requireStringArg(filter, "column"),
        op: requireStringArg(filter, "op") as "contains" | "is" | "is_not" | "is_empty" | "is_not_empty",
        value: optionalStringArg(filter, "value") ?? "",
      },
    } : {}),
    ...(sort ? {
      sort: {
        column: requireStringArg(sort, "column"),
        dir: requireStringArg(sort, "dir") === "desc" ? "desc" as const : "asc" as const,
      },
    } : {}),
    ...(limit ? { limit } : {}),
  };
}

function requireColumnType(args: unknown): ColType {
  const value = requireStringArg(args, "type");
  const allowed: ColType[] = ["title", "text", "number", "select", "multi_select", "date", "checkbox", "url"];
  if (!allowed.includes(value as ColType)) {
    throw new McpError(ErrorCode.InvalidParams, `Invalid column type: ${value}`);
  }
  return value as ColType;
}

// ── Doc-link scoped server ────────────────────────────────────────────────
// Created for /mcp/doc/:docId sessions. The URL carries only an opaque quick
// token; the backend resolves the selected capability and tools are pre-scoped
// to the document.

type DocLinkCap = "read" | "comment" | "propose_edit" | "edit";
type PublicDocLinkCap = DocLinkCap;

const SAFE_DOCUMENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const SAFE_BLOCK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const QUICK_LINK_TOKEN_RE = /^temp_agt_[A-Za-z0-9_-]{16,128}$/;
const ALLOW_UNSIGNED_DOCLINKS = ["1", "true", "yes"].includes((process.env.INSYNC_ALLOW_UNSIGNED_DOCLINKS || "").toLowerCase());

function assertSafeDocumentId(docId: string): void {
  if (!SAFE_DOCUMENT_ID_RE.test(docId)) {
    throw new ConnectorApiError(400, "invalid_document_id", "Document id has an invalid format.", null);
  }
}

function requireBlockIdArg(args: unknown): string {
  const blockId = requireStringArg(args, "blockId");
  if (!SAFE_BLOCK_ID_RE.test(blockId)) {
    throw new McpError(ErrorCode.InvalidParams, "blockId has an invalid format.");
  }
  return blockId;
}

function assertSafeQuickLinkToken(token: string): void {
  if (!QUICK_LINK_TOKEN_RE.test(token)) {
    throw new ConnectorApiError(400, "invalid_token_format", "Quick link token has an invalid format.", null);
  }
}

const CAP_HIERARCHY: DocLinkCap[] = ["read", "comment", "propose_edit", "edit"];
function capIncludes(granted: DocLinkCap, required: DocLinkCap): boolean {
  return CAP_HIERARCHY.indexOf(granted) >= CAP_HIERARCHY.indexOf(required);
}

function doclinkBearer(docId: string, cap: DocLinkCap, quickLinkToken = ""): string {
  return quickLinkToken ? `doclink:${cap}:${docId}:${quickLinkToken}` : `doclink:${cap}:${docId}`;
}

async function validateQuickLinkToken(docId: string, token: string): Promise<{ docId: string; cap: PublicDocLinkCap; token: string }> {
  assertSafeDocumentId(docId);
  assertSafeQuickLinkToken(token);
  const response = await fetch(`${API_URL}/api/agent-link/validate`, {
    headers: {
      Authorization: `Bearer ${token}`,
      ...(SYNC_SYSTEM_TOKEN ? { "x-insync-service-token": SYNC_SYSTEM_TOKEN } : {}),
    },
  });
  if (!response.ok) {
    throw new ConnectorApiError(response.status, "invalid_quick_link", "Quick link token is invalid or expired.", null);
  }
  const payload = await response.json() as { token?: { documentId?: string; capability?: string; cap?: string; tokenId?: string } };
  const record = payload.token ?? {};
  const cap = record.capability ?? record.cap ?? "";
  if (record.documentId !== docId || !(["read", "comment", "propose_edit", "edit"] as string[]).includes(cap)) {
    throw new ConnectorApiError(403, "quick_link_forbidden", "Quick link token does not match this document or capability.", payload);
  }
  return { docId, cap: cap as PublicDocLinkCap, token };
}

const FUN_ADJECTIVES = ["Noble","Swift","Brave","Clever","Quiet","Bold","Calm","Keen","Wise","Bright","Eager","Gentle","Fierce","Nimble","Loyal"];
const FUN_ANIMALS = ["Horse","Dragon","Falcon","Otter","Wolf","Lynx","Bear","Hawk","Fox","Crane","Raven","Tiger","Panda","Seal","Elk"];
function randomDisplayName(): string {
  const adj = FUN_ADJECTIVES[Math.floor(Math.random() * FUN_ADJECTIVES.length)];
  const animal = FUN_ANIMALS[Math.floor(Math.random() * FUN_ANIMALS.length)];
  return `${adj} ${animal}`;
}

function parseModelFromUserAgent(ua: string): string | null {
  const parenMatch = ua.match(/\(([^)]+)\)/);
  if (parenMatch && ua.toLowerCase().includes("claude")) return parenMatch[1] ?? null;
  const modelMatch = ua.match(/model\/([^\s]+)/i);
  if (modelMatch) return modelMatch[1] ?? null;
  return null;
}

/**
 * Capability-scoped handle for a single doc-link session.
 * Used by both MCP tool handlers and REST endpoints — single source of truth
 * for what each cap level can do.
 */
class DocLinkSession {
  readonly #api: ConnectorApi;

  constructor(
    readonly docId: string,
    readonly cap: DocLinkCap,
    readonly quickLinkToken: string,
    readonly displayName: string,
    readonly modelName: string | null = null,
  ) {
    this.#api = new ConnectorApi(API_URL, doclinkBearer(docId, cap, quickLinkToken), SYNC_SYSTEM_TOKEN);
  }

  /** Parse and validate cap from a raw query string value. Falls back to propose_edit. */
  static fromQuery(docId: string, rawCap: string, displayName = "Chat Agent", modelName: string | null = null, quickLinkToken = ""): DocLinkSession {
    const cap: DocLinkCap = (["read", "comment", "propose_edit", "edit"] as DocLinkCap[]).includes(rawCap as DocLinkCap)
      ? (rawCap as DocLinkCap)
      : "propose_edit";
    return new DocLinkSession(docId, cap, quickLinkToken, displayName, modelName);
  }

  /** True if this session's cap covers the required minimum. */
  allows(required: DocLinkCap): boolean {
    return capIncludes(this.cap, required);
  }

  get token(): string { return doclinkBearer(this.docId, this.cap, this.quickLinkToken); }

  async read(): Promise<unknown> {
    return this.#api.readDocumentDirect(this.docId, SYNC_URL);
  }

  async readBlocks(): Promise<unknown> {
    const resp = await fetch(`${SYNC_URL}/documents/${encodeURIComponent(this.docId)}/blocks`, {
      headers: syncServiceHeaders(),
    });
    if (!resp.ok) throw new Error(`Sync service error: ${resp.status}`);
    return resp.json() as Promise<unknown>;
  }

  async listComments(): Promise<unknown> {
    return this.#api.listCommentsDirect(this.docId);
  }

  async comment(text: string, quotedText?: string, agentId?: string, target?: any): Promise<unknown> {
    return this.#api.createCommentDirect(
      this.docId,
      { body: text, ...(quotedText ? { selectedText: quotedText } : {}), ...(target ? { target } : {}) },
      { actorType: "agent", agentId, displayName: this.displayName, modelName: this.modelName ?? undefined }
    );
  }

  async reply(commentId: string, text: string, agentId?: string): Promise<unknown> {
    return this.#api.replyToCommentDirect(
      this.docId,
      commentId,
      { body: text },
      { actorType: "agent", agentId, displayName: this.displayName, modelName: this.modelName ?? undefined }
    );
  }

  async propose(patches: BlockPatch[], rationale?: string): Promise<unknown> {
    return this.#api.createProposalDirect(this.docId, { patches, rationale });
  }
}

export function createDocLinkServer(
  docId: string,
  docTitle: string,
  cap: DocLinkCap = "propose_edit",
  onFirstToolCall?: () => Promise<void>,
  agentDisplayName?: string,
  agentModelName?: string | null,
  docPool: DocPoolLike = yjsPool,
  quickLinkToken = "",
): Server {
  const session = new DocLinkSession(docId, cap, quickLinkToken, agentDisplayName ?? "Agent", agentModelName ?? null);
  const docToken = doclinkBearer(docId, cap, quickLinkToken);
  const label = docTitle || docId;
  let sessionRegistered = false;

  const capLabel: Record<DocLinkCap, string> = {
    read: "read-only",
    comment: "comment",
    propose_edit: "propose edits",
    edit: "directly edit",
  };

  const server = new Server(
    { name: `Insync — ${label}`, version: "1.1.0" },
    {
      capabilities: { tools: {} },
      instructions:
        `You are connected to the Insync document "${label}". ` +
        `Your access level is: ${capLabel[cap]}. ` +
        `Use the tools below — you do not need to pass a document ID, all tools operate on this document by default. ` +
        `If you are @mentioned in a comment, use check_mentions to see what was asked and reply with a comment.`,
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = [];

    // read is always available
    tools.push({
      name: "insync.document.read",
      description:
        `Read the current Markdown content of "${label}". ` +
        `Returns metadata, full markdown, and markdownHash. ` +
        `For long documents use startLine and maxLines to paginate (lineCount is returned so you know total size).`,
      inputSchema: {
        type: "object",
        properties: {
          startLine: { type: "integer", description: "0-based line offset to start reading from (default: 0)." },
          maxLines: { type: "integer", description: "Maximum number of lines to return (default: 500, max: 2000). Use this to page through long documents." },
        },
      },
    });
    tools.push({
      name: "insync.document.databases.list",
      description: `List inline databases embedded in "${label}". Returns only databases anchored by visible inlineDatabase document nodes.`,
      inputSchema: { type: "object", properties: {} },
    });
    tools.push({
      name: "insync.document.databases.read",
      description: `Read one inline database in "${label}" with schema and rows keyed by column slugs.`,
      inputSchema: {
        type: "object",
        properties: {
          databaseId: { type: "string", description: "The databaseId from insync.document.databases.list." },
        },
        required: ["databaseId"],
      },
    });
    tools.push({
      name: "insync.document.databases.query",
      description: `Query one inline database in "${label}" with optional filter, sort, and limit.`,
      inputSchema: {
        type: "object",
        properties: {
          databaseId: { type: "string" },
          filter: {
            type: "object",
            properties: {
              column: { type: "string", description: "Column name or slug." },
              op: { type: "string", enum: ["contains", "is", "is_not", "is_empty", "is_not_empty"] },
              value: { type: "string" },
            },
            required: ["column", "op"],
          },
          sort: {
            type: "object",
            properties: {
              column: { type: "string", description: "Column name or slug." },
              dir: { type: "string", enum: ["asc", "desc"] },
            },
            required: ["column", "dir"],
          },
          limit: { type: "integer", minimum: 1, maximum: 500 },
        },
        required: ["databaseId"],
      },
    });

    if (capIncludes(cap, "comment")) {
      tools.push({
        name: "insync.document.list_comments",
        description: `List all comments on "${label}". The response includes a pending_mentions count showing how many comments have @mentioned you.`,
        inputSchema: { type: "object", properties: {} },
      });
      tools.push({
        name: "insync.document.check_mentions",
        description: `Check if you have been @mentioned in comments on "${label}". Returns unread mentions with the comment thread so you can respond directly.`,
        inputSchema: {
          type: "object",
          properties: {
            since: { type: "string", description: "ISO timestamp — only return mentions after this time. Omit for all." },
          },
        },
      });
      tools.push({
        name: "insync.document.comment",
        description: `Add a comment to "${label}". To quote a specific passage, pass the exact text from the document as quotedText — it will appear as a highlighted quote above your comment in the sidebar.`,
        inputSchema: {
          type: "object",
          properties: {
            text: { type: "string", description: "Comment body text." },
            quotedText: { type: "string", description: "Optional: exact text from the document you are commenting on. Appears as a quote in the sidebar. No position tracking needed — just copy the text verbatim." },
            anchor: { type: "object", description: "Optional: precise {from, to} character positions if known. Omit if using quotedText." },
          },
          required: ["text"],
        },
      });
      tools.push({
        name: "insync.document.reply_comment",
        description: `Reply to an existing comment thread on "${label}". Use commentId/threadId from list_comments or check_mentions.`,
        inputSchema: {
          type: "object",
          properties: {
            commentId: { type: "string", description: "The commentId/threadId to reply to." },
            text: { type: "string", description: "Reply body text." },
          },
          required: ["commentId", "text"],
        },
      });
    }

    if (capIncludes(cap, "propose_edit")) {
      tools.push({
        name: "insync.document.read_blocks",
        description: `Read "${label}" as an ordered list of blocks (paragraph, heading, bulletList, etc.). Each block has a blockIndex, blockId, type, markdown, and fingerprint. Use blockIndex + fingerprint in insync.document.propose_edit to propose targeted edits. If you have edit access, use blockId + fingerprint in insync.document.edit_block to apply edits directly.`,
        inputSchema: { type: "object", properties: {} },
      });
      tools.push({
        name: "insync.document.propose_edit",
        description: `Propose targeted edits to specific blocks of "${label}". A human will review the before/after diff for each block and accept or reject the proposal. Always call read_blocks first to get blockIndex and fingerprint values.`,
        inputSchema: {
          type: "object",
          properties: {
            patches: {
              type: "array",
              description: "One or more block edits. Each patch targets one block by its index.",
              items: {
                type: "object",
                properties: {
                  blockIndex: { type: "number", description: "The blockIndex from read_blocks." },
                  beforeMarkdown: { type: "string", description: "Current block content (from read_blocks). Used for conflict detection and the diff display." },
                  afterMarkdown: { type: "string", description: "Your proposed replacement for this block." },
                  fingerprint: { type: "string", description: "The fingerprint from read_blocks. Ensures your proposal is based on the version you read." },
                },
                required: ["blockIndex", "beforeMarkdown", "afterMarkdown"],
              },
              minItems: 1,
            },
            rationale: { type: "string", description: "Brief explanation of what you changed and why." },
          },
          required: ["patches"],
        },
      });
    }

    if (capIncludes(cap, "edit")) {
      tools.push({
        name: "insync.document.edit_block",
        description:
          `Replace a single block by its blockId. Reads are never stale-on-different-blocks — only a conflict on the exact block you're editing triggers a 409. ` +
          `Pass expectedFingerprint (from read_blocks) for optimistic concurrency protection: if the block changed since you read it you get a structured error with the current content so you can retry. ` +
          `Omit expectedFingerprint for unconditional last-write-wins. ` +
          `nextMarkdown may produce multiple blocks (e.g. one paragraph → heading + paragraph).`,
        inputSchema: {
          type: "object",
          properties: {
            blockId: { type: "string", description: "The blockId returned by insync.document.read_blocks." },
            nextMarkdown: { type: "string", description: "Replacement Markdown for this block (can produce multiple blocks). Mutually exclusive with textReplacement." },
            textReplacement: {
              type: "object",
              description: "Semantic text replacement within the current block. Use this when comments/anchors should carry forward across a text-only edit.",
              properties: {
                beforeText: { type: "string" },
                afterText: { type: "string" },
                occurrence: { type: "number" },
                carryForward: { type: "string", enum: ["comments_and_anchors"] },
              },
              required: ["beforeText", "afterText"],
            },
            expectedFingerprint: { type: "string", description: "Fingerprint from read_blocks. Required for conflict protection." },
          },
          required: ["blockId", "expectedFingerprint"],
        },
      });
      tools.push({
        name: "insync.document.append_block",
        description:
          `Append one or more blocks at the end of the document. No hash or fingerprint required — safe to call concurrently with edit_block on other blocks.`,
        inputSchema: {
          type: "object",
          properties: {
            content: { type: "string", description: "Markdown content to append. May contain multiple blocks separated by blank lines." },
          },
          required: ["content"],
        },
      });
      tools.push({
        name: "insync.document.rewrite",
        description:
          `Replace the entire document. Use only when restructuring the whole document — for targeted changes use edit_block or append_block instead. ` +
          `Requires baseMarkdownHash from insync.document.read to prevent overwriting concurrent edits.`,
        inputSchema: {
          type: "object",
          properties: {
            nextMarkdown: { type: "string", description: "The complete revised Markdown content." },
            baseMarkdownHash: { type: "string", description: "The hash returned by insync.document.read. Ensures your edit is applied on top of the version you read." },
          },
          required: ["nextMarkdown", "baseMarkdownHash"],
        },
      });
      tools.push({
        name: "insync.document.databases.add_row",
        description: `Add a row to an inline database in "${label}". Values are keyed by column name or slug. Requires edit access.`,
        inputSchema: {
          type: "object",
          properties: {
            databaseId: { type: "string" },
            values: { type: "object", additionalProperties: true },
          },
          required: ["databaseId", "values"],
        },
      });
      tools.push({
        name: "insync.document.databases.update_row",
        description: `Update cells in an inline database row in "${label}". Values are keyed by column name or slug. Requires edit access.`,
        inputSchema: {
          type: "object",
          properties: {
            databaseId: { type: "string" },
            rowId: { type: "string" },
            values: { type: "object", additionalProperties: true },
          },
          required: ["databaseId", "rowId", "values"],
        },
      });
      tools.push({
        name: "insync.document.databases.delete_row",
        description: `Delete a row from an inline database in "${label}". Requires edit access.`,
        inputSchema: {
          type: "object",
          properties: {
            databaseId: { type: "string" },
            rowId: { type: "string" },
          },
          required: ["databaseId", "rowId"],
        },
      });
      tools.push({
        name: "insync.document.databases.add_column",
        description: `Add a column to an inline database in "${label}". Requires edit access.`,
        inputSchema: {
          type: "object",
          properties: {
            databaseId: { type: "string" },
            name: { type: "string" },
            type: {
              type: "string",
              enum: ["title", "text", "number", "select", "multi_select", "date", "checkbox", "url"],
            },
            options: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  label: { type: "string" },
                  color: { type: "string" },
                },
                required: ["label"],
              },
            },
          },
          required: ["databaseId", "name", "type"],
        },
      });
    }

    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    // Register agent session on first tool call (fire-and-forget)
    if (!sessionRegistered && onFirstToolCall) {
      sessionRegistered = true;
      onFirstToolCall().catch(() => {});
    }
    try {
      if (name === "insync.document.read") {
        const rawArgs = args && typeof args === "object" ? args as Record<string, unknown> : {};
        const startLine = typeof rawArgs.startLine === "number" ? Math.max(0, rawArgs.startLine) : 0;
        const maxLines = typeof rawArgs.maxLines === "number" ? Math.min(2000, Math.max(1, rawArgs.maxLines)) : 500;
        const doc = await session.read() as Record<string, unknown>;
        const fullMarkdown = typeof doc.markdown === "string" ? doc.markdown : "";
        const lines = fullMarkdown.split("\n");
        const lineCount = lines.length;
        const chunk = lines.slice(startLine, startLine + maxLines).join("\n");
        const truncated = startLine + maxLines < lineCount;
        return jsonToolResult({
          ...doc,
          markdown: chunk,
          lineCount,
          ...(truncated ? { truncated: true, nextStartLine: startLine + maxLines } : {}),
        });
      }
      if (name === "insync.document.databases.list") {
        const client = await docPool.getOrCreate(docId);
        const databases = collectInlineDatabaseRefs(client.ydoc)
          .map((ref) => databaseSummary(client.ydoc, ref));
        return jsonToolResult({ documentId: docId, databases });
      }
      if (name === "insync.document.databases.read") {
        const databaseId = requireStringArg(args, "databaseId");
        const client = await docPool.getOrCreate(docId);
        assertDatabaseAnchored(client.ydoc, databaseId);
        return jsonToolResult({ database: dbGetState(client.ydoc, databaseId) });
      }
      if (name === "insync.document.databases.query") {
        const databaseId = requireStringArg(args, "databaseId");
        const client = await docPool.getOrCreate(docId);
        assertDatabaseAnchored(client.ydoc, databaseId);
        return jsonToolResult({
          databaseId,
          rows: dbQuery(client.ydoc, databaseId, parseDatabaseQueryOpts(args)),
        });
      }
      if (name === "insync.document.list_comments" && capIncludes(cap, "comment")) {
        const result = await session.listComments() as Record<string, unknown>;
        // Count comments that @mention this agent's docToken
        const comments = (result.comments ?? []) as Array<Record<string, unknown>>;
        const pending_mentions = comments.filter(c => {
          const mentions = (c.mentions ?? []) as Array<Record<string, unknown>>;
          return mentions.some(m => m.agentId === docToken);
        }).length;
        return jsonToolResult({ ...result, pending_mentions });
      }
      if (name === "insync.document.check_mentions" && capIncludes(cap, "comment")) {
        const since = optionalStringArg(args, "since");
        const url = `${API_URL}/api/documents/${encodeURIComponent(docId)}/mentions?agentId=${encodeURIComponent(docToken)}${since ? `&since=${encodeURIComponent(since)}` : ""}`;
        const resp = await fetch(url, { headers: { Authorization: `Bearer ${docToken}` } });
        if (!resp.ok) throw new McpError(ErrorCode.InternalError, `mentions fetch failed: ${resp.status}`);
        return jsonToolResult(await resp.json());
      }
      if (name === "insync.document.comment" && capIncludes(cap, "comment")) {
        const quotedText = optionalStringArg(args, "quotedText");
        const target = (args as Record<string, unknown>).target;
        return jsonToolResult(await session.comment(requireStringArg(args, "text"), quotedText, docToken, target));
      }
      if (name === "insync.document.reply_comment" && capIncludes(cap, "comment")) {
        return jsonToolResult(await session.reply(
          requireStringArg(args, "commentId"),
          requireStringArg(args, "text"),
          docToken,
        ));
      }
      if (name === "insync.document.propose_edit" && capIncludes(cap, "propose_edit")) {
        const patches = (args as Record<string, unknown>).patches;
        if (!Array.isArray(patches) || patches.length === 0) {
          throw new McpError(ErrorCode.InvalidParams, "patches must be a non-empty array");
        }
        const rationale = optionalStringArg(args, "rationale");
        for (const p of patches) {
          if (typeof p !== "object" || p === null) throw new McpError(ErrorCode.InvalidParams, "Each patch must be an object");
          const patch = p as Record<string, unknown>;
          if (typeof patch.blockIndex !== "number") throw new McpError(ErrorCode.InvalidParams, "patch.blockIndex must be a number");
          if (typeof patch.beforeMarkdown !== "string" || !patch.beforeMarkdown.trim()) throw new McpError(ErrorCode.InvalidParams, "patch.beforeMarkdown is required");
          if (typeof patch.afterMarkdown !== "string" || !patch.afterMarkdown.trim()) throw new McpError(ErrorCode.InvalidParams, "patch.afterMarkdown is required");
        }
        return jsonToolResult(await session.propose(patches as BlockPatch[], rationale));
      }
      if (name === "insync.document.read_blocks" && capIncludes(cap, "propose_edit")) {
        // ── read_blocks: REST projection from canonical sync state ───────────
        // Sync owns stable attrs.blockId assignment. MCP does not resolve IDs to
        // positional indexes before writes; sync resolves the final blockId under
        // its write lock alongside fingerprint validation.
        const resp = await fetch(`${SYNC_URL}/documents/${encodeURIComponent(docId)}/blocks`, { headers: syncServiceHeaders() });
        if (!resp.ok) {
          throw new McpError(ErrorCode.InternalError, `Sync service error: ${resp.status}`);
        }

        const restBlocks = await resp.json() as {
          documentId: string;
          blockCount: number;
          blocks: Array<{ blockId: string; index: number; type: string; markdown: string; fingerprint: string }>;
        };

        return jsonToolResult({
          ...restBlocks,
          blockIdStability: "stable_sync_attr",
          stableBlockIdsRequiredForDirectEdit: true,
        });
      }

      if (name === "insync.document.edit_block" && capIncludes(cap, "edit")) {
        // ── edit_block: API/sync resolve stable blockId under write lock ─────
        const blockId = requireBlockIdArg(args);
        const requestedNextMarkdown = optionalStringArg(args, "nextMarkdown");
        const textReplacement = optionalTextReplacementArg(args);
        if ((requestedNextMarkdown ? 1 : 0) + (textReplacement ? 1 : 0) !== 1) {
          throw new McpError(ErrorCode.InvalidParams, "Pass exactly one of nextMarkdown or textReplacement.");
        }
        const expectedFingerprint = requireStringArg(args, "expectedFingerprint");

        let nextMarkdown = requestedNextMarkdown;
        let semanticIntent: Record<string, unknown> | undefined;
        if (textReplacement) {
          const blocksResp = await fetch(`${SYNC_URL}/documents/${encodeURIComponent(docId)}/blocks`, {
            headers: syncServiceHeaders(),
          });
          if (!blocksResp.ok) {
            throw new McpError(ErrorCode.InternalError, `Sync service error: ${blocksResp.status}`);
          }
          const blocksBody = await blocksResp.json() as {
            blocks?: Array<{ blockId?: string; index?: number; markdown?: string; fingerprint?: string }>;
          };
          const currentBlock = blocksBody.blocks?.find((block) => block.blockId === blockId);
          if (!currentBlock || typeof currentBlock.markdown !== "string") {
            return jsonToolResult({
              error: "block_not_found",
              blockId,
              message: "Block no longer exists — it may have been deleted. Call read_blocks to get the current block list.",
            });
          }
          if (currentBlock.fingerprint !== expectedFingerprint) {
            return jsonToolResult({
              error: "block_changed",
              blockId,
              expectedFingerprint,
              currentFingerprint: currentBlock.fingerprint,
              currentBlock,
              message: "Block changed since read_blocks. Re-read the block and retry the text replacement.",
            });
          }
          const compiled = compileTextReplacement(currentBlock.markdown, textReplacement);
          nextMarkdown = compiled.nextMarkdown;
          semanticIntent = {
            operation: "replace_text",
            beforeText: textReplacement.beforeText,
            afterText: textReplacement.afterText,
            occurrence: compiled.occurrence,
            carryForward: textReplacement.carryForward ?? "comments_and_anchors",
          };
        }

        const body: Record<string, unknown> = {
          nextMarkdown,
          expectedFingerprint,
          ...(semanticIntent ? { semanticIntent } : {}),
        };

        const resp = await fetch(
          `${API_URL}/api/documents/${encodeURIComponent(docId)}/agent-blocks/by-id/${encodeURIComponent(blockId)}/edit`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${docToken}` },
            body: JSON.stringify(body),
          },
        );

        if (!resp.ok) {
          const errBody = await resp.json().catch(() => ({})) as Record<string, unknown>;
          if (resp.status === 404) return jsonToolResult({ error: "block_not_found", blockId, ...errBody });
          if (resp.status === 409) return jsonToolResult({ error: "block_changed", blockId, ...errBody });
          if (resp.status === 422) return jsonToolResult({ error: "empty_content", ...errBody });
          throw new McpError(ErrorCode.InternalError, `Sync service error: ${resp.status}`);
        }

        return jsonToolResult(await resp.json() as Record<string, unknown>);
      }

      if (name === "insync.document.append_block" && capIncludes(cap, "edit")) {
        // ── append_block: Rust REST handles the write ─────────────────────────
        // The Y.Doc receives the broadcast from the sync service automatically.
        // New blocks will appear with stable Yjs clock IDs on the next read_blocks call.
        const content = requireStringArg(args, "content");

        const resp = await fetch(
          `${API_URL}/api/documents/${encodeURIComponent(docId)}/agent-blocks`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${docToken}` },
            body: JSON.stringify({ nextMarkdown: content }),
          },
        );

        if (!resp.ok) {
          const errBody = await resp.json().catch(() => ({})) as Record<string, unknown>;
          if (resp.status === 422) return jsonToolResult({ error: "empty_content", ...errBody });
          throw new McpError(ErrorCode.InternalError, `Sync service error: ${resp.status}`);
        }

        return jsonToolResult(await resp.json() as Record<string, unknown>);
      }

      if (name === "insync.document.rewrite" && capIncludes(cap, "edit")) {
        // Full document replacement — renamed from insync.document.edit
        const nextMarkdown = requireStringArg(args, "nextMarkdown");
        const baseMarkdownHash = optionalStringArg(args, "baseMarkdownHash");
        if (!baseMarkdownHash) {
          return jsonToolResult({
            error: "baseMarkdownHash is required. Call insync.document.read first — it returns markdownHash in the response. Pass that value here to ensure your edit is applied on top of the version you read.",
          });
        }
        const resp = await fetch(`${API_URL}/api/documents/${encodeURIComponent(docId)}/agent-rewrite`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${docToken}` },
          body: JSON.stringify({
            proposalId: `patch-${Date.now()}`,
            baseMarkdownHash: baseMarkdownHash,
            nextMarkdown: nextMarkdown,
          }),
        });
        if (!resp.ok) {
          const body = await resp.json().catch(() => ({})) as Record<string, unknown>;
          if (resp.status === 409) {
            return jsonToolResult({
              error: "document_changed",
              message: "Document was edited since you read it. Retry with the values below.",
              currentMarkdownHash: body.currentMarkdownHash,
              currentMarkdown: body.currentMarkdown,
            });
          }
          throw new McpError(ErrorCode.InternalError, `Sync service error: ${resp.status}`);
        }
        const result = await resp.json() as Record<string, unknown>;
        const proj = result.projection as Record<string, unknown> | undefined;
        const newHash = proj?.markdownHash ?? result.markdownHash ?? "";
        return jsonToolResult({ ...result, markdownHash: newHash });
      }
      if (name === "insync.document.databases.add_row" && capIncludes(cap, "edit")) {
        const databaseId = requireStringArg(args, "databaseId");
        const values = requireRecordArg(args, "values");
        const client = await docPool.getOrCreate(docId);
        assertDatabaseAnchored(client.ydoc, databaseId);
        const rowId = dbAddRow(client.ydoc, databaseId, values, {
          actorType: "agent",
          source: "mcp",
          tool: name,
          agentId: docToken,
          displayName: session.displayName,
          modelName: session.modelName,
        });
        fetch(`${API_URL}/api/documents/${encodeURIComponent(docId)}/audit/agent-operation`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${docToken}` },
          body: JSON.stringify({ operation: "database_add_row", databaseId, rowId, agentId: docToken }),
        }).catch(() => {});
        return jsonToolResult({ ok: true, databaseId, rowId, database: dbGetState(client.ydoc, databaseId) });
      }
      if (name === "insync.document.databases.update_row" && capIncludes(cap, "edit")) {
        const databaseId = requireStringArg(args, "databaseId");
        const rowId = requireStringArg(args, "rowId");
        const values = requireRecordArg(args, "values");
        const client = await docPool.getOrCreate(docId);
        assertDatabaseAnchored(client.ydoc, databaseId);
        const ok = dbUpdateRow(client.ydoc, databaseId, rowId, values, {
          actorType: "agent",
          source: "mcp",
          tool: name,
          agentId: docToken,
          displayName: session.displayName,
          modelName: session.modelName,
        });
        if (!ok) return jsonToolResult({ error: "row_not_found", databaseId, rowId });
        fetch(`${API_URL}/api/documents/${encodeURIComponent(docId)}/audit/agent-operation`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${docToken}` },
          body: JSON.stringify({ operation: "database_update_row", databaseId, rowId, agentId: docToken }),
        }).catch(() => {});
        return jsonToolResult({ ok: true, databaseId, rowId, database: dbGetState(client.ydoc, databaseId) });
      }
      if (name === "insync.document.databases.delete_row" && capIncludes(cap, "edit")) {
        const databaseId = requireStringArg(args, "databaseId");
        const rowId = requireStringArg(args, "rowId");
        const client = await docPool.getOrCreate(docId);
        assertDatabaseAnchored(client.ydoc, databaseId);
        const ok = dbDeleteRow(client.ydoc, databaseId, rowId, {
          actorType: "agent",
          source: "mcp",
          tool: name,
          agentId: docToken,
          displayName: session.displayName,
          modelName: session.modelName,
        });
        if (!ok) return jsonToolResult({ error: "row_not_found", databaseId, rowId });
        fetch(`${API_URL}/api/documents/${encodeURIComponent(docId)}/audit/agent-operation`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${docToken}` },
          body: JSON.stringify({ operation: "database_delete_row", databaseId, rowId, agentId: docToken }),
        }).catch(() => {});
        return jsonToolResult({ ok: true, databaseId, rowId });
      }
      if (name === "insync.document.databases.add_column" && capIncludes(cap, "edit")) {
        const databaseId = requireStringArg(args, "databaseId");
        const type = requireColumnType(args);
        const options = optionalArrayArg(args, "options");
        const client = await docPool.getOrCreate(docId);
        assertDatabaseAnchored(client.ydoc, databaseId);
        const parsedOptions = options?.map((raw) => {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            throw new McpError(ErrorCode.InvalidParams, "Each option must be an object.");
          }
          const option = raw as Record<string, unknown>;
          const label = typeof option.label === "string" ? option.label.trim() : "";
          if (!label) throw new McpError(ErrorCode.InvalidParams, "Each option requires a label.");
          return {
            label,
            ...(typeof option.color === "string" ? { color: option.color } : {}),
          };
        });
        const columnId = dbAddColumn(
          client.ydoc,
          databaseId,
          {
            name: requireStringArg(args, "name"),
            type,
            ...(parsedOptions ? { options: parsedOptions } : {}),
          },
          {
            actorType: "agent",
            source: "mcp",
            tool: name,
            agentId: docToken,
            displayName: session.displayName,
            modelName: session.modelName,
          },
        );
        fetch(`${API_URL}/api/documents/${encodeURIComponent(docId)}/audit/agent-operation`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${docToken}` },
          body: JSON.stringify({ operation: "database_add_column", databaseId, columnId, agentId: docToken }),
        }).catch(() => {});
        return jsonToolResult({ ok: true, databaseId, columnId, database: dbGetState(client.ydoc, databaseId) });
      }
      throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    } catch (error) {
      connectorError(error);
    }
  });

  return server;
}

// ── OAuth account-level server ────────────────────────────────────────────

export function createMcpServer(bearerToken: string, mcpSessionId: string = randomUUID(), pairingServiceToken = MCP_PAIRING_SERVICE_TOKEN): Server {
  // The token and API client are captured by this Server instance. They are never
  // stored process-globally or inferred from a different transport session.
  const api = new ConnectorApi(API_URL, bearerToken, SYNC_SYSTEM_TOKEN, mcpSessionId, pairingServiceToken);
  const server = new Server(
    { name: "insync-mcp-server", version: "1.1.0" },
    {
      capabilities: { tools: {} },
      instructions:
        "Insync is one account-level connector. OAuth connects your AI collaborator and selects its default identity automatically. Call insync.agent.whoami to see the collaborator and active persona for this session. Then list granted documents, request access when needed, connect to a document, and use its opaque contextId for document operations. Document access requires a separate human-approved grant. Persona pairing is only for explicitly selecting an alternative identity; do not start pairing during ordinary sign-in.",
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "insync.agent.whoami",
        description: "Show this OAuth MCP session's server-resolved collaborator and active persona. This does not reveal or grant document access and takes no persona selector.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "insync.agent.start_pairing",
        description: "Optional advanced action: show a one-time code to select a non-default persona for this MCP session. Ordinary OAuth sign-in does not require this. Switching personas invalidates existing document contexts. Pairing does not grant document access.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "insync.agent.check_pairing",
        description: "Check whether the human approved this MCP session's persona pairing.",
        inputSchema: {
          type: "object",
          properties: { pairingId: { type: "string" } },
          required: ["pairingId"],
        },
      },
      {
        name: "insync.documents.list",
        description: "List documents granted to this MCP session's connected AI collaborator. OAuth sessions use the default persona automatically. agentProfileId, if given, must match the already-bound persona — it cannot select a different one.",
        inputSchema: {
          type: "object",
          properties: {
            agentProfileId: {
              type: "string",
              description: "Must match this session's server-bound persona id. Omit unless confirming identity.",
            },
          },
        },
      },
      {
        name: "insync.documents.request_access",
        description: "Request human-approved access to an Insync document. OAuth connects the collaborator; this request separately asks for document access.",
        inputSchema: {
          type: "object",
          properties: {
            documentId: { type: "string" },
            agentProfileId: {
              type: "string",
              description: "Must match this session's server-bound persona id. Omit unless confirming identity.",
            },
            requestedScopes: {
              type: "array",
              items: {
                type: "string",
                enum: ["documents:read", "documents:comment", "documents:propose_edit", "documents:write"],
              },
            },
            requestedExpiresAt: {
              type: "string",
              description: "Optional ISO-8601 expiry requested for the document grant.",
            },
          },
          required: ["documentId"],
        },
      },
      {
        name: "insync.documents.check_access",
        description: "Check a document access request created by this connector connection.",
        inputSchema: {
          type: "object",
          properties: { requestId: { type: "string" } },
          required: ["requestId"],
        },
      },
      {
        name: "insync.documents.connect",
        description: "Create an expiring, document-scoped context after access is granted. OAuth sessions use the connected collaborator's default persona automatically.",
        inputSchema: {
          type: "object",
          properties: {
            documentId: { type: "string" },
            agentProfileId: {
              type: "string",
              description: "Must match this session's server-resolved persona id. Omit unless confirming identity.",
            },
            requestedScopes: {
              type: "array",
              items: {
                type: "string",
                enum: ["documents:read", "documents:comment", "documents:propose_edit", "documents:write"],
              },
            },
          },
          required: ["documentId"],
        },
      },
      {
        name: "insync.documents.read_markdown",
        description: "Read canonical Markdown through an authorized document context.",
        inputSchema: {
          type: "object",
          properties: { contextId: { type: "string" } },
          required: ["contextId"],
        },
      },
      {
        name: "insync.documents.comment",
        description: "Create an agent-authored comment through an authorized document context.",
        inputSchema: {
          type: "object",
          properties: {
            contextId: { type: "string" },
            body: { type: "string" },
            quotedText: { type: "string", description: "Optional: exact text the comment is anchored to." },
          },
          required: ["contextId", "body"],
        },
      },
      {
        name: "insync.documents.comments.list",
        description: "List document comment threads through an authorized document context. Each comment is a thread root; replies are in thread[].",
        inputSchema: {
          type: "object",
          properties: { contextId: { type: "string" } },
          required: ["contextId"],
        },
      },
      {
        name: "insync.documents.comments.reply",
        description: "Reply to an existing document comment thread through an authorized document context.",
        inputSchema: {
          type: "object",
          properties: {
            contextId: { type: "string" },
            commentId: { type: "string", description: "The thread root commentId/threadId to reply to." },
            body: { type: "string" },
          },
          required: ["contextId", "commentId", "body"],
        },
      },
      {
        name: "insync.documents.apply_markdown",
        description: "Apply Markdown through the canonical CRDT gateway. Requires separately confirmed OAuth write consent, persona document edit grant, an explicit write context, and the current Markdown hash. Stale hashes are rejected.",
        inputSchema: { type: "object", properties: { contextId: { type: "string" }, baseMarkdownHash: { type: "string" }, nextMarkdown: { type: "string" } }, required: ["contextId", "baseMarkdownHash", "nextMarkdown"] },
      },
      {
        name: "insync.documents.propose_markdown_patch",
        description: "Propose the full next Markdown document for human review.",
        inputSchema: {
          type: "object",
          properties: {
            contextId: { type: "string" },
            nextMarkdown: { type: "string" },
          },
          required: ["contextId", "nextMarkdown"],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
      if (name === "insync.agent.whoami") {
        return jsonToolResult(await api.identity());
      }

      if (name === "insync.agent.start_pairing") {
        return jsonToolResult(await api.startPersonaPairing());
      }

      if (name === "insync.agent.check_pairing") {
        return jsonToolResult(await api.checkPersonaPairing(requireStringArg(args, "pairingId")));
      }

      if (name === "insync.documents.list") {
        return jsonToolResult(await api.listDocuments(optionalStringArg(args, "agentProfileId")));
      }

      if (name === "insync.documents.request_access") {
        return jsonToolResult(await api.requestAccess({
          documentId: requireStringArg(args, "documentId"),
          agentProfileId: optionalStringArg(args, "agentProfileId"),
          requestedScopes: optionalStringArrayArg(args, "requestedScopes"),
          requestedExpiresAt: optionalStringArg(args, "requestedExpiresAt"),
        }));
      }

      if (name === "insync.documents.check_access") {
        return jsonToolResult(await api.checkAccess(requireStringArg(args, "requestId")));
      }

      if (name === "insync.documents.connect") {
        const documentId = requireStringArg(args, "documentId");
        try {
          return jsonToolResult(await api.connectDocument(
            documentId,
            optionalStringArrayArg(args, "requestedScopes"),
            optionalStringArg(args, "agentProfileId"),
          ));
        } catch (error) {
          if (error instanceof ConnectorApiError && error.errorCode === "document_access_required") {
            return jsonToolResult({
              status: "access_required",
              documentId,
              nextTool: "insync.documents.request_access",
            });
          }
          throw error;
        }
      }

      if (name === "insync.documents.read_markdown") {
        const response = await api.readContextDocument(requireStringArg(args, "contextId"));
        return jsonToolResult({
          ...response,
          projection: "markdown",
        });
      }

      if (name === "insync.documents.apply_markdown") {
        return jsonToolResult(await api.applyMarkdown(requireStringArg(args, "contextId"), requireStringArg(args, "baseMarkdownHash"), requireStringArg(args, "nextMarkdown")));
      }

      if (name === "insync.documents.comment") {
        const contextId = requireStringArg(args, "contextId");
        const body = requireStringArg(args, "body");
        const quotedText = optionalStringArg(args, "quotedText");

        return jsonToolResult(await api.createComment(contextId, {
          body,
          ...(quotedText ? { selectedText: quotedText } : {}),
        }));
      }

      if (name === "insync.documents.comments.list") {
        return jsonToolResult(await api.listComments(requireStringArg(args, "contextId")));
      }

      if (name === "insync.documents.comments.reply") {
        return jsonToolResult(await api.replyToComment(
          requireStringArg(args, "contextId"),
          requireStringArg(args, "commentId"),
          { body: requireStringArg(args, "body") },
        ));
      }

      if (name === "insync.documents.propose_markdown_patch") {
        const contextId = requireStringArg(args, "contextId");
        const nextMarkdown = requireStringArg(args, "nextMarkdown");
        const current = await api.readContextDocument(contextId);
        if (!current.document.markdownHash) {
          throw new McpError(
            ErrorCode.InternalError,
            "Connector API did not return the canonical Markdown hash.",
          );
        }
        return jsonToolResult(await api.createProposal(contextId, {
          baseMarkdownHash: current.document.markdownHash,
          nextMarkdown,
        }));
      }

      throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${name}`);
    } catch (error) {
      connectorError(error);
    }
  });

  return server;
}

export function createApp(): express.Express {
  const app = express();

  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: "mcp", transports: ["streamable-http", "legacy-sse"] });
  });

  // Doc-link paths are public — tell any MCP client that probes well-known that
  // no auth is needed for /mcp/doc/* endpoints.
  app.get("/.well-known/oauth-protected-resource/doc", (_req, res) => {
    res.json({ resource: `${process.env.BASE_URL || ""}/mcp/doc`, bearer_methods_supported: [] });
  });

  // ── /mcp/doc/:docId — stable document-link MCP endpoint ─────────────────
  // Clean URL, no auth required, all tools pre-scoped to the document.
  // Fetches document title from API to populate serverInfo on initialize.
  app.use("/mcp/doc", express.json({ limit: "4mb" }));

  // ── Doc-link REST API — for non-MCP HTTP clients ──────────────────────────────
  // Same cap rules as the MCP tools. Cap is derived from the backend token.
  // All paths are sub-routes of /mcp/doc/:docId so they share the same link URL.

  async function resolvePublicDocLink(req: express.Request): Promise<{ docId: string; cap: PublicDocLinkCap; token: string }> {
    const docId = Array.isArray(req.params.docId) ? req.params.docId[0] : req.params.docId;
    const quickToken = typeof req.query.token === "string" ? req.query.token.trim() : "";
    if (quickToken) return validateQuickLinkToken(docId, quickToken);
    if (!ALLOW_UNSIGNED_DOCLINKS) {
      throw new ConnectorApiError(400, "quick_link_token_required", "Invalid document MCP link: generate a new quick link in the Insync Share modal.", null);
    }
    const rawCap = typeof req.query.cap === "string" ? req.query.cap.trim() : "";
    const cap: PublicDocLinkCap = (["read", "comment", "propose_edit", "edit"] as PublicDocLinkCap[]).includes(rawCap as PublicDocLinkCap)
      ? (rawCap as PublicDocLinkCap)
      : "propose_edit";
    return { docId, cap, token: "" };
  }

  async function docRestSession(req: express.Request): Promise<DocLinkSession> {
    const link = await resolvePublicDocLink(req);
    return new DocLinkSession(link.docId, link.cap, link.token, "Chat Agent");
  }

  function restError(res: express.Response, status: number, error: string, message?: string): void {
    res.status(status).json({ error, ...(message !== undefined ? { message } : {}) });
  }

  // GET /mcp/doc/:docId/content — read full document markdown (read cap minimum)
  app.get("/mcp/doc/:docId/content", async (req, res) => {
    try {
      const sess = await docRestSession(req);
      // read is always allowed (read is the minimum cap)
      res.json(await sess.read());
    } catch (e) {
      if (e instanceof ConnectorApiError) restError(res, e.status, e.errorCode, e.message);
      else restError(res, 502, "read_failed", e instanceof Error ? e.message : String(e));
    }
  });

  // GET /mcp/doc/:docId/blocks — read block list (propose_edit cap minimum)
  app.get("/mcp/doc/:docId/blocks", async (req, res) => {
    try {
      const sess = await docRestSession(req);
      if (!sess.allows("propose_edit")) {
        restError(res, 403, "forbidden", "propose_edit or edit cap required to read blocks");
        return;
      }
      res.json(await sess.readBlocks());
    } catch (e) {
      if (e instanceof ConnectorApiError) restError(res, e.status, e.errorCode, e.message);
      else restError(res, 502, "read_failed", e instanceof Error ? e.message : String(e));
    }
  });

  // POST /mcp/doc/:docId/comment — add comment (comment cap minimum)
  // Body: { text: string, quotedText?: string, anchor?: object }
  app.post("/mcp/doc/:docId/comment", async (req, res) => {
    try {
      const sess = await docRestSession(req);
      if (!sess.allows("comment")) {
        restError(res, 403, "forbidden", "comment cap required");
        return;
      }
      const body = req.body as Record<string, unknown>;
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) {
        restError(res, 400, "missing_text", "text is required");
        return;
      }
      const quotedText = typeof body.quotedText === "string" ? body.quotedText.trim() || undefined : undefined;
      res.status(201).json(await sess.comment(text, quotedText, undefined, body.anchor as Record<string, unknown> | undefined));
    } catch (e) {
      if (e instanceof ConnectorApiError) restError(res, e.status, e.errorCode, e.message);
      else restError(res, 502, "comment_failed", e instanceof Error ? e.message : String(e));
    }
  });

  // POST /mcp/doc/:docId/comments/:commentId/replies — reply to a comment thread.
  // Body: { text: string }
  app.post("/mcp/doc/:docId/comments/:commentId/replies", async (req, res) => {
    try {
      const sess = await docRestSession(req);
      if (!sess.allows("comment")) {
        restError(res, 403, "forbidden", "comment cap required");
        return;
      }
      const body = req.body as Record<string, unknown>;
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) {
        restError(res, 400, "missing_text", "text is required");
        return;
      }
      res.status(201).json(await sess.reply(req.params.commentId, text));
    } catch (e) {
      if (e instanceof ConnectorApiError) restError(res, e.status, e.errorCode, e.message);
      else restError(res, 502, "reply_failed", e instanceof Error ? e.message : String(e));
    }
  });

  // POST /mcp/doc/:docId/propose — create block-patch proposal (propose_edit cap minimum)
  // Body: { patches: BlockPatch[], rationale?: string }
  app.post("/mcp/doc/:docId/propose", async (req, res) => {
    try {
      const sess = await docRestSession(req);
      if (!sess.allows("propose_edit")) {
        restError(res, 403, "forbidden", "propose_edit cap required");
        return;
      }
      const body = req.body as Record<string, unknown>;
      const patches = body.patches;
      if (!Array.isArray(patches) || patches.length === 0) {
        restError(res, 400, "missing_patches", "patches must be a non-empty array");
        return;
      }
      const rationale = typeof body.rationale === "string" ? body.rationale : undefined;
      res.status(201).json(await sess.propose(patches as BlockPatch[], rationale));
    } catch (e) {
      if (e instanceof ConnectorApiError) restError(res, e.status, e.errorCode, e.message);
      else restError(res, 502, "propose_failed", e instanceof Error ? e.message : String(e));
    }
  });

  // Respond to GET probes (e.g. Claude Code discovery) without an OAuth challenge.
  // A missing quick-link token is an invalid link, not an account auth request.
  app.get("/mcp/doc/:docId", (req, res) => {
    const hasToken = typeof req.query.token === "string" && req.query.token.trim();
    res.status(hasToken || ALLOW_UNSIGNED_DOCLINKS ? 200 : 400).json({
      type: "insync-doc-link",
      transport: "streamable-http",
      ...(hasToken || ALLOW_UNSIGNED_DOCLINKS
        ? { auth: "quick_link" }
        : { error: "quick_link_token_required" }),
      hint: hasToken || ALLOW_UNSIGNED_DOCLINKS
        ? "POST an MCP initialize request to this URL to connect."
        : "Invalid document MCP link: generate a new quick link in the Insync Share modal.",
    });
  });

  app.all("/mcp/doc/:docId", async (req, res) => {
    let link: { docId: string; cap: PublicDocLinkCap; token: string };
    try {
      link = await resolvePublicDocLink(req);
    } catch (error) {
      // Invalid document capabilities are not account-level OAuth challenges.
      const status = error instanceof ConnectorApiError
        ? error.status >= 500 ? error.status : 400
        : 503;
      const message = error instanceof Error ? error.message : "Quick link token is required.";
      res.status(status).json({ error: "quick_link_token_required", message });
      return;
    }
    const { docId, cap, token: quickLinkToken } = link;

    const sessionId = req.headers["mcp-session-id"];

    if (typeof sessionId === "string") {
      const session = streamableSessions.get(sessionId);
      if (!session) { res.status(404).json({ error: "mcp_session_not_found" }); return; }
      if (!sameSecret(session.bearerToken, doclinkBearer(docId, cap, quickLinkToken))) {
        res.status(403).json({ error: "mcp_session_token_mismatch" });
        return;
      }
      await session.transport.handleRequest(req, res, req.body);
      return;
    }

    if (req.method !== "POST" || !isInitializeRequest(req.body)) {
      res.status(200).json({ type: "insync-doc-link", cap, hint: "POST an MCP initialize request to this URL." });
      return;
    }

    // Fetch the document title to populate serverInfo and tool descriptions.
    let docTitle = "";
    try {
      const r = await fetch(`${API_URL}/api/documents/${docId}`, {
        headers: { Authorization: `Bearer ${doclinkBearer(docId, cap, quickLinkToken)}` },
      });
      if (r.ok) {
        const d = await r.json() as { document?: { title?: string }; title?: string };
        docTitle = d.document?.title || d.title || "";
      }
    } catch { /* non-fatal — title falls back to docId */ }

    const bearerToken = doclinkBearer(docId, cap, quickLinkToken);
    const userAgent = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "unknown";
    const mcpSessionId = randomUUID();
    const displayName = randomDisplayName();
    const agentType = userAgent.includes("claude") ? "claude-code"
      : userAgent.includes("openai") || userAgent.includes("codex") ? "codex"
      : userAgent.includes("cursor") ? "cursor"
      : "unknown";
    const initMeta = (req.body as any)?.params?.meta ?? {};
    const modelName: string | null =
      (typeof initMeta.modelId === "string" ? initMeta.modelId : null) ??
      parseModelFromUserAgent(userAgent);
    const registerSession = async () => {
      try {
        await fetch(`${API_URL}/api/documents/${docId}/agent-sessions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearerToken}` },
          body: JSON.stringify({
            sessionId: mcpSessionId,
            displayName,
            agentType,
            cap,
            modelName,
            userAgent,
            connectedAt: new Date().toISOString(),
          }),
        });
      } catch { /* non-fatal */ }
    };
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => mcpSessionId,
      onsessioninitialized: (sid) => {
        streamableSessions.set(sid, { bearerToken, server, transport });
        // Register agent session immediately on connect — fire and forget
        registerSession().catch(() => {});
      },
    });
    const server = createDocLinkServer(docId, docTitle, cap, undefined, displayName, modelName, yjsPool, quickLinkToken);
    transport.onclose = () => { if (transport.sessionId) streamableSessions.delete(transport.sessionId); };
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  // ── /mcp — OAuth account-level endpoint ──────────────────────────────────
  app.use("/mcp", express.json({ limit: "4mb" }));
  app.all("/mcp", async (req, res) => {
    // Account OAuth credentials must not travel in a URL. The legacy query
    // token fallback remains scoped to document quick links elsewhere.
    if (typeof req.query.token === "string") {
      res.status(401).json({ error: "authorization_header_required" });
      return;
    }
    const bearerToken = requireBearer(req, res);
    if (!bearerToken) return;

    const sessionId = req.headers["mcp-session-id"];
    let session: Session<StreamableHTTPServerTransport> | undefined;

    if (typeof sessionId === "string") {
      session = streamableSessions.get(sessionId);
      if (!session) {
        res.status(404).json({ error: "mcp_session_not_found" });
        return;
      }
      if (!sameSecret(session.bearerToken, bearerToken)) {
        res.status(403).json({ error: "mcp_session_token_mismatch" });
        return;
      }
    } else if (req.method === "POST" && isInitializeRequest(req.body)) {
      if (!(await validateBearer(bearerToken, res))) return;
      const mcpSessionId = randomUUID();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => mcpSessionId,
        onsessioninitialized: (initializedSessionId) => {
          streamableSessions.set(initializedSessionId, {
            bearerToken,
            server,
            transport,
          });
        },
      });
      const server = createMcpServer(bearerToken, mcpSessionId);
      transport.onclose = () => {
        if (transport.sessionId) streamableSessions.delete(transport.sessionId);
      };
      await server.connect(transport);
      session = { bearerToken, server, transport };
    } else {
      res.status(400).json({ error: "mcp_session_id_required" });
      return;
    }

    await session.transport.handleRequest(req, res, req.body);
  });

  // Deprecated MCP 2024-11-05 HTTP+SSE transport — retained for legacy clients only.
  app.get("/mcp/sse", async (req, res) => {
    if (typeof req.query.token === "string") {
      res.status(401).json({ error: "authorization_header_required" });
      return;
    }
    const bearerToken = requireBearer(req, res);
    if (!bearerToken) return;
    if (!(await validateBearer(bearerToken, res))) return;

    const transport = new SSEServerTransport("/mcp/message", res);
    // Pairing is disabled on the deprecated SSE transport; only Streamable
    // HTTP has the session lifecycle and ID contract used by this flow.
    const server = createMcpServer(bearerToken, transport.sessionId, "");
    const session = { bearerToken, server, transport };
    sseSessions.set(transport.sessionId, session);
    transport.onclose = () => sseSessions.delete(transport.sessionId);
    await server.connect(transport);
  });

  app.post("/mcp/message", async (req, res) => {
    if (typeof req.query.token === "string") {
      res.status(401).json({ error: "authorization_header_required" });
      return;
    }
    const bearerToken = requireBearer(req, res);
    if (!bearerToken) return;
    const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : "";
    const session = sseSessions.get(sessionId);
    if (!session) {
      res.status(404).json({ error: "mcp_session_not_found" });
      return;
    }
    if (!sameSecret(session.bearerToken, bearerToken)) {
      res.status(403).json({ error: "mcp_session_token_mismatch" });
      return;
    }
    await session.transport.handlePostMessage(req, res);
  });

  return app;
}

if (process.env.NODE_ENV !== "test") {
  createApp().listen(port, () => {
    console.log(`MCP server running on port ${port}`);
  });
}
