/**
 * InSync Headless Yjs Client
 *
 * Maintains a live Y.Doc per document, connected to the Rust sync service via
 * WebSocket. Implements the y-websocket binary protocol and the InSync auth
 * handshake (auth JSON frame before Yjs sync begins).
 *
 * Primary purpose: stable block identity. Every Y.XmlElement has a native Yjs
 * clock ID ({client, clock}) that never changes across reorders, concurrent edits
 * or server restarts. The MCP server encodes these as blockId strings ("42:7") and
 * uses the live Y.Doc to translate a stable blockId into the element's current
 * positional index before calling the Rust REST write endpoints.
 *
 * Phase 1: Y.Doc for reads + position resolution; Rust REST for writes.
 * Phase 2 (future): direct Y.Doc writes, bypassing Rust REST — enables streaming.
 */

import * as Y from "yjs";
import WebSocket from "ws";
import { createHash, randomUUID } from "node:crypto";

// ── Yjs binary wire protocol (y-websocket) ────────────────────────────────────

const MESSAGE_SYNC = 0;
const SYNC_STEP1 = 0;
const SYNC_STEP2 = 1;
const SYNC_UPDATE = 2;

function writeVarInt(n: number): number[] {
  const out: number[] = [];
  while (n >= 0x80) { out.push((n & 0x7f) | 0x80); n >>>= 7; }
  out.push(n);
  return out;
}

function writeVarUint8Array(data: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(writeVarInt(data.length)), Buffer.from(data)]);
}

function encodeSyncStep1(ydoc: Y.Doc): Buffer {
  return Buffer.concat([
    Buffer.from([MESSAGE_SYNC, SYNC_STEP1]),
    writeVarUint8Array(Y.encodeStateVector(ydoc)),
  ]);
}

function encodeSyncStep2(ydoc: Y.Doc, remoteStateVector?: Uint8Array): Buffer {
  return Buffer.concat([
    Buffer.from([MESSAGE_SYNC, SYNC_STEP2]),
    writeVarUint8Array(Y.encodeStateAsUpdate(ydoc, remoteStateVector)),
  ]);
}

function encodeYjsUpdate(update: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from([MESSAGE_SYNC, SYNC_UPDATE]), writeVarUint8Array(update)]);
}

function readVarInt(buf: Buffer, offset: number): [number, number] {
  let result = 0, shift = 0;
  while (offset < buf.length) {
    const byte = buf[offset++];
    result |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) break;
    shift += 7;
  }
  return [result, offset];
}

function readVarUint8Array(buf: Buffer, offset: number): [Uint8Array, number] {
  const [len, next] = readVarInt(buf, offset);
  return [buf.slice(next, next + len), next + len];
}

// ── Block ID encoding ─────────────────────────────────────────────────────────

/**
 * Encode a Y.XmlElement's intrinsic Yjs clock ID as a stable blockId string.
 * Format: "client:clock" — e.g. "42:7".
 * This ID is assigned at insertion time by the CRDT and never changes.
 */
function encodeBlockId(element: Y.XmlElement): string {
  // _item is the internal Yjs Item. Its id {client, clock} is immutable.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const id = (element as any)._item?.id;
  if (!id) return `unknown:${randomUUID()}`;
  return `${id.client}:${id.clock}`;
}

/**
 * Parse a blockId string into {client, clock}.
 * Returns null if the string is not in "client:clock" format.
 */
export function decodeBlockId(blockId: string): { client: number; clock: number } | null {
  const colon = blockId.lastIndexOf(":");
  if (colon <= 0) return null;
  const client = parseInt(blockId.slice(0, colon), 10);
  const clock = parseInt(blockId.slice(colon + 1), 10);
  if (isNaN(client) || isNaN(clock)) return null;
  return { client, clock };
}

export function fingerprintOf(text: string): string {
  return "sha256:" + createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// ── InSyncYjsClient ───────────────────────────────────────────────────────────

export interface YjsBlock {
  /** Stable Yjs clock ID — "client:clock". Never changes across reorders or concurrent edits. */
  blockId: string;
  /** Current positional index. Changes if blocks are inserted/deleted above this one. */
  index: number;
  /** ProseMirror node type (heading, paragraph, bulletList, etc.) */
  type: string;
  /** SHA-256 fingerprint of the element's serialised content. */
  fingerprint: string;
}

type SyncWaiter = { resolve: () => void; reject: (err: Error) => void };

export class InSyncYjsClient {
  readonly ydoc: Y.Doc;
  private ws: WebSocket;
  private _synced = false;
  private _closed = false;
  private _waiters: SyncWaiter[] = [];
  lastUsedAt = Date.now();

  constructor(wsUrl: string, roomId: string, authToken: string, userId: string) {
    this.ydoc = new Y.Doc();

    // Forward local Y.Doc mutations to the sync service.
    this.ydoc.on("update", (update: Uint8Array) => {
      if (this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(encodeYjsUpdate(update));
      }
    });

    this.ws = new WebSocket(`${wsUrl}/${roomId}`);

    this.ws.on("open", () => {
      // InSync requires a JSON auth frame before any Yjs protocol messages.
      this.ws.send(JSON.stringify({
        type: "auth",
        token: authToken,
        userId,
        editorInstanceId: `mcp-${randomUUID()}`,
      }));
      // Initiate Yjs sync handshake.
      this.ws.send(encodeSyncStep1(this.ydoc));
    });

    this.ws.on("message", (data: Buffer) => this._handleMessage(data));

    // Fail fast: reject all pending sync waiters on connection error or close.
    const onFail = (err?: Error) => {
      this._synced = false;
      const waiters = this._waiters.splice(0);
      const reason = err ?? new Error("WebSocket closed before sync completed");
      for (const w of waiters) w.reject(reason);
    };

    this.ws.on("error", (err: Error) => onFail(err));
    this.ws.on("close", () => onFail());
  }

  private _handleMessage(data: Buffer) {
    if (data.length < 2 || data[0] !== MESSAGE_SYNC) return;
    const msgType = data[1];
    const [payload] = readVarUint8Array(data, 2);

    if (msgType === SYNC_STEP1) {
      this.ws.send(encodeSyncStep2(this.ydoc, payload));
    } else if (msgType === SYNC_STEP2 || msgType === SYNC_UPDATE) {
      Y.applyUpdate(this.ydoc, payload);
      if (msgType === SYNC_STEP2 && !this._synced) {
        this._synced = true;
        const waiters = this._waiters.splice(0);
        for (const w of waiters) w.resolve();
      }
    }
  }

  /**
   * Wait for the initial Yjs sync handshake.
   * Rejects immediately if the WebSocket is already closed.
   * Rejects after timeoutMs if sync never completes.
   */
  waitForSync(timeoutMs = 3000): Promise<void> {
    if (this._synced) return Promise.resolve();

    // Fail-fast if WebSocket is already dead.
    const state = this.ws.readyState;
    if (state === WebSocket.CLOSED || state === WebSocket.CLOSING) {
      return Promise.reject(new Error("WebSocket is closed"));
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Yjs sync timeout after ${timeoutMs}ms`)),
        timeoutMs,
      );
      this._waiters.push({
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
    });
  }

  get synced() { return this._synced; }
  get closed() { return this._closed; }

  close() {
    this._closed = true;
    this.ws.close();
  }

  // ── Block API ───────────────────────────────────────────────────────────────

  /**
   * Read all top-level XmlElement blocks from the fragment.
   * Each block gets a stable blockId from its Yjs clock ID.
   */
  readBlocks(): YjsBlock[] {
    this.lastUsedAt = Date.now();
    const blocks: YjsBlock[] = [];
    this.ydoc.getXmlFragment("default").toArray().forEach((item, index) => {
      if (!(item instanceof Y.XmlElement)) return;
      blocks.push({
        blockId: encodeBlockId(item),
        index,
        type: item.nodeName,
        fingerprint: fingerprintOf(item.toString()),
      });
    });
    return blocks;
  }

  /**
   * Find the current positional index of the element with the given stable blockId.
   * Returns null if the block does not exist (deleted, or blockId malformed).
   */
  findBlockPosition(blockId: string): number | null {
    this.lastUsedAt = Date.now();
    const decoded = decodeBlockId(blockId);
    if (!decoded) return null;

    const items = this.ydoc.getXmlFragment("default").toArray();
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!(item instanceof Y.XmlElement)) continue;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const id = (item as any)._item?.id;
      if (id && id.client === decoded.client && id.clock === decoded.clock) {
        return i;
      }
    }
    return null;
  }
}

// ── InSyncDocPool ─────────────────────────────────────────────────────────────

const IDLE_TIMEOUT_MS = 10 * 60 * 1000; // disconnect after 10 minutes of no tool calls

export class InSyncDocPool {
  private clients = new Map<string, InSyncYjsClient>();
  private readonly wsBaseUrl: string;
  private readonly authToken: string;

  constructor(syncUrl: string, authToken: string) {
    this.wsBaseUrl = syncUrl.replace(/^http/, "ws") + "/ws";
    this.authToken = authToken;
    // Idle cleanup every minute.
    setInterval(() => this._cleanup(), 60_000).unref();
  }

  /**
   * Get or create a synced Y.Doc client for the given document.
   * Throws if the sync service is unreachable.
   * Callers should catch and fall back to REST-only behaviour.
   */
  async getOrCreate(docId: string): Promise<InSyncYjsClient> {
    const existing = this.clients.get(docId);

    if (existing && !existing.closed) {
      // If already synced, return immediately.
      if (existing.synced) return existing;

      // Check if the WebSocket is still alive and can sync.
      try {
        await existing.waitForSync(1000);
        return existing;
      } catch {
        // Dead client — remove and create a fresh one below.
        this.clients.delete(docId);
      }
    }

    const roomId = docId.startsWith("insync-doc-") ? docId : `insync-doc-${docId}`;
    const client = new InSyncYjsClient(this.wsBaseUrl, roomId, this.authToken, "mcp-system");
    this.clients.set(docId, client);
    // Throws on connection failure or timeout.
    await client.waitForSync();
    return client;
  }

  private _cleanup() {
    const now = Date.now();
    for (const [docId, client] of this.clients) {
      if (client.closed || now - client.lastUsedAt > IDLE_TIMEOUT_MS) {
        client.close();
        this.clients.delete(docId);
      }
    }
  }

  closeAll() {
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
  }
}
