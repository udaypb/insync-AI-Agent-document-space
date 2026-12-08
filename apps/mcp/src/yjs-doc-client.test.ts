/**
 * Tests for the InSync headless Yjs client.
 *
 * These tests spin up a real in-process WebSocket server that speaks the
 * y-websocket sync protocol, allowing us to test:
 *   - Yjs sync handshake (auth frame + Step 1/2)
 *   - Stable blockId encoding/decoding (Yjs clock IDs)
 *   - findBlockPosition correctly tracks elements across insertions above them
 *   - readBlocks projects the live Y.Doc state
 *   - InSyncDocPool lifecycle (create, reuse, fail-fast on dead connection)
 */

import assert from "node:assert/strict";
import test from "node:test";
import { WebSocketServer } from "ws";
import * as Y from "yjs";
import {
  InSyncYjsClient,
  InSyncDocPool,
  decodeBlockId,
  fingerprintOf,
} from "./yjs-doc-client.js";

// ── Protocol helpers (mirrors yjs-doc-client.ts internals) ────────────────────

function writeVarInt(n: number): number[] {
  const out: number[] = [];
  while (n >= 0x80) { out.push((n & 0x7f) | 0x80); n >>>= 7; }
  out.push(n);
  return out;
}
function wrapVarUint8Array(data: Uint8Array): Buffer {
  return Buffer.concat([Buffer.from(writeVarInt(data.length)), Buffer.from(data)]);
}
function syncStep1(ydoc: Y.Doc) {
  return Buffer.concat([Buffer.from([0, 0]), wrapVarUint8Array(Y.encodeStateVector(ydoc))]);
}
function syncStep2(ydoc: Y.Doc, sv?: Uint8Array) {
  return Buffer.concat([Buffer.from([0, 1]), wrapVarUint8Array(Y.encodeStateAsUpdate(ydoc, sv))]);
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

// ── Mock sync server ──────────────────────────────────────────────────────────

/**
 * Minimal Yjs WebSocket sync server for tests.
 *
 * Each connection gets its own view of the shared serverDoc.
 * Handles the InSync auth frame, then speaks y-websocket protocol.
 * Broadcasts updates from one client to the shared serverDoc.
 */
function createMockSyncServer(serverDoc: Y.Doc) {
  const wss = new WebSocketServer({ port: 0 });
  const sockets = new Set<import("ws").WebSocket>();

  wss.on("connection", (ws) => {
    sockets.add(ws);
    let authenticated = false;

    ws.on("message", (data: Buffer) => {
      if (!authenticated) {
        // First message must be the auth JSON frame — accept any token for tests.
        try {
          const frame = JSON.parse(data.toString());
          if (frame.type === "auth") {
            authenticated = true;
            // Send Sync Step 1 after auth.
            ws.send(syncStep1(serverDoc));
            return;
          }
        } catch { /* fall through to binary handler */ }
      }

      if (!authenticated || data.length < 2 || data[0] !== 0) return;

      const msgType = data[1];
      const [payload] = readVarUint8Array(data, 2);

      if (msgType === 0) {
        // Sync Step 1 from client — respond with Step 2.
        ws.send(syncStep2(serverDoc, payload));
      } else if (msgType === 1 || msgType === 2) {
        // Client update — apply to server doc and broadcast.
        Y.applyUpdate(serverDoc, payload);
      }
    });

    ws.on("close", () => sockets.delete(ws));
  });

  /** Push a server-side update to all connected clients. */
  function broadcastUpdate(update: Uint8Array) {
    const msg = Buffer.concat([Buffer.from([0, 2]), wrapVarUint8Array(update)]);
    for (const ws of sockets) ws.send(msg);
  }

  serverDoc.on("update", (update: Uint8Array) => {
    // Re-broadcast only updates initiated by the test (server side).
    // In production the Rust service handles this; here we simulate it.
    broadcastUpdate(update);
  });

  const port = (wss.address() as { port: number }).port;
  return {
    port,
    close: () => new Promise<void>((res) => wss.close(() => res())),
  };
}

/** Convenience: connect a client to the mock server and wait for sync. */
async function connectClient(port: number, docId = "test-doc"): Promise<InSyncYjsClient> {
  const client = new InSyncYjsClient(
    `ws://localhost:${port}/ws`,
    `insync-doc-${docId}`,
    "test-token",
    "test-user",
  );
  await client.waitForSync(2000);
  return client;
}

/** Seed the server-side Y.Doc with some initial content. */
function seedServerDoc(serverDoc: Y.Doc, nodeTypes: string[]): Y.XmlElement[] {
  const elements: Y.XmlElement[] = [];
  serverDoc.transact(() => {
    const frag = serverDoc.getXmlFragment("default");
    for (const type of nodeTypes) {
      const el = new Y.XmlElement(type);
      frag.push([el]);
      elements.push(el);
    }
  });
  return elements;
}

// ── decodeBlockId ─────────────────────────────────────────────────────────────

test("decodeBlockId: valid clock ID", () => {
  const result = decodeBlockId("42:7");
  assert.ok(result);
  assert.equal(result.client, 42);
  assert.equal(result.clock, 7);
});

test("decodeBlockId: large client and clock values", () => {
  const result = decodeBlockId("9999:12345");
  assert.ok(result);
  assert.equal(result.client, 9999);
  assert.equal(result.clock, 12345);
});

test("decodeBlockId: returns null for plain integer string", () => {
  assert.equal(decodeBlockId("0"), null);
  assert.equal(decodeBlockId("42"), null);
});

test("decodeBlockId: returns null for non-numeric", () => {
  assert.equal(decodeBlockId("not-a-number"), null);
  assert.equal(decodeBlockId("abc:def"), null);
  assert.equal(decodeBlockId(""), null);
});

test("decodeBlockId: colons only at expected position", () => {
  // "blk_abc" has no colon — null
  assert.equal(decodeBlockId("blk_abc"), null);
});

// ── fingerprintOf ─────────────────────────────────────────────────────────────

test("fingerprintOf: deterministic", () => {
  assert.equal(fingerprintOf("hello"), fingerprintOf("hello"));
});

test("fingerprintOf: different inputs produce different hashes", () => {
  assert.notEqual(fingerprintOf("hello"), fingerprintOf("world"));
});

test("fingerprintOf: has sha256: prefix", () => {
  assert.ok(fingerprintOf("test").startsWith("sha256:"));
});

// ── Sync handshake ────────────────────────────────────────────────────────────

test("client syncs with mock server", async () => {
  const serverDoc = new Y.Doc();
  const { port, close } = createMockSyncServer(serverDoc);
  try {
    const client = await connectClient(port);
    assert.ok(client.synced, "should be synced after handshake");
    client.close();
  } finally {
    await close();
  }
});

test("client receives initial document state from server", async () => {
  const serverDoc = new Y.Doc();
  seedServerDoc(serverDoc, ["heading", "paragraph"]);
  const { port, close } = createMockSyncServer(serverDoc);
  try {
    const client = await connectClient(port);
    const blocks = client.readBlocks();
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].type, "heading");
    assert.equal(blocks[1].type, "paragraph");
    client.close();
  } finally {
    await close();
  }
});

// ── Stable blockId ────────────────────────────────────────────────────────────

test("blockId is in client:clock format", async () => {
  const serverDoc = new Y.Doc();
  seedServerDoc(serverDoc, ["paragraph"]);
  const { port, close } = createMockSyncServer(serverDoc);
  try {
    const client = await connectClient(port);
    const blocks = client.readBlocks();
    assert.equal(blocks.length, 1);
    const decoded = decodeBlockId(blocks[0].blockId);
    assert.ok(decoded, `blockId "${blocks[0].blockId}" should decode to client:clock`);
    assert.equal(typeof decoded.client, "number");
    assert.equal(typeof decoded.clock, "number");
    client.close();
  } finally {
    await close();
  }
});

test("blockId is stable across multiple readBlocks calls", async () => {
  const serverDoc = new Y.Doc();
  seedServerDoc(serverDoc, ["heading", "paragraph"]);
  const { port, close } = createMockSyncServer(serverDoc);
  try {
    const client = await connectClient(port);
    const first = client.readBlocks().map(b => b.blockId);
    const second = client.readBlocks().map(b => b.blockId);
    assert.deepEqual(first, second, "blockIds must be identical across reads");
    client.close();
  } finally {
    await close();
  }
});

test("each block gets a distinct blockId", async () => {
  const serverDoc = new Y.Doc();
  seedServerDoc(serverDoc, ["heading", "paragraph", "paragraph"]);
  const { port, close } = createMockSyncServer(serverDoc);
  try {
    const client = await connectClient(port);
    const ids = client.readBlocks().map(b => b.blockId);
    const unique = new Set(ids);
    assert.equal(unique.size, ids.length, "all blockIds must be unique");
    client.close();
  } finally {
    await close();
  }
});

// ── THE KEY TEST: stable reference survives human insertion above ──────────────

test("blockId survives human insertion above the target block", async () => {
  const serverDoc = new Y.Doc();
  const [, para] = seedServerDoc(serverDoc, ["heading", "paragraph"]);
  // The paragraph is at index 1.

  const { port, close } = createMockSyncServer(serverDoc);
  try {
    const client = await connectClient(port);

    // Agent reads blocks, records the paragraph's stable blockId.
    const beforeBlocks = client.readBlocks();
    assert.equal(beforeBlocks.length, 2);
    const paraBlockId = beforeBlocks[1].blockId; // paragraph was at index 1

    // Human inserts a new block ABOVE the paragraph (at index 0 in the fragment).
    // This simulates a concurrent human edit between the agent's read and write.
    await new Promise<void>(resolve => {
      serverDoc.once("update", () => {
        // Give client time to receive and apply the update.
        setTimeout(resolve, 50);
      });
      serverDoc.transact(() => {
        const frag = serverDoc.getXmlFragment("default");
        const newEl = new Y.XmlElement("bulletList");
        frag.insert(0, [newEl]); // insert at position 0 — pushes heading to 1, paragraph to 2
      });
    });

    // Verify server state: paragraph is now at index 2.
    const serverItems = serverDoc.getXmlFragment("default").toArray();
    assert.equal(serverItems.length, 3);

    // The agent's stored blockId should now resolve to index 2 (not 1).
    const afterBlocks = client.readBlocks();
    assert.equal(afterBlocks.length, 3, "client should have received the insertion");

    // ── The core assertion: stable blockId still finds the right element ──────
    const newPos = client.findBlockPosition(paraBlockId);
    assert.ok(newPos !== null, "paragraph blockId must still be findable");
    assert.equal(newPos, 2, "paragraph should now be at index 2 after insertion above");

    // Verify it's actually the paragraph element, not the heading or bullet.
    const resolvedBlock = afterBlocks.find(b => b.blockId === paraBlockId);
    assert.ok(resolvedBlock, "resolved block must exist in readBlocks output");
    assert.equal(resolvedBlock.type, "paragraph", "resolved block must still be the paragraph");

    client.close();
  } finally {
    await close();
  }
});

test("findBlockPosition returns null for deleted block", async () => {
  const serverDoc = new Y.Doc();
  const [, para] = seedServerDoc(serverDoc, ["heading", "paragraph"]);
  void para;

  const { port, close } = createMockSyncServer(serverDoc);
  try {
    const client = await connectClient(port);
    const blocks = client.readBlocks();
    const paraId = blocks[1].blockId;

    // Human deletes the paragraph.
    await new Promise<void>(resolve => {
      serverDoc.once("update", () => setTimeout(resolve, 50));
      serverDoc.transact(() => {
        serverDoc.getXmlFragment("default").delete(1, 1);
      });
    });

    const pos = client.findBlockPosition(paraId);
    assert.equal(pos, null, "deleted block should return null");
    client.close();
  } finally {
    await close();
  }
});

test("findBlockPosition returns null for unknown blockId", async () => {
  const serverDoc = new Y.Doc();
  seedServerDoc(serverDoc, ["paragraph"]);
  const { port, close } = createMockSyncServer(serverDoc);
  try {
    const client = await connectClient(port);
    await client.waitForSync();
    const pos = client.findBlockPosition("9999:9999");
    assert.equal(pos, null, "unknown blockId should return null");
    client.close();
  } finally {
    await close();
  }
});

// ── InSyncDocPool ─────────────────────────────────────────────────────────────

test("pool returns same client for same docId", async () => {
  const serverDoc = new Y.Doc();
  const { port, close } = createMockSyncServer(serverDoc);
  try {
    const pool = new InSyncDocPool(`http://localhost:${port}`, "test-token");
    const a = await pool.getOrCreate("doc-1");
    const b = await pool.getOrCreate("doc-1");
    assert.strictEqual(a, b, "same docId must return same client instance");
    pool.closeAll();
  } finally {
    await close();
  }
});

test("pool creates separate clients for different docIds", async () => {
  const serverDoc = new Y.Doc();
  const { port, close } = createMockSyncServer(serverDoc);
  try {
    const pool = new InSyncDocPool(`http://localhost:${port}`, "test-token");
    const a = await pool.getOrCreate("doc-1");
    const b = await pool.getOrCreate("doc-2");
    assert.notStrictEqual(a, b, "different docIds must have separate clients");
    pool.closeAll();
  } finally {
    await close();
  }
});

test("pool throws when sync service is unreachable", async () => {
  // Port 1 is reserved and will be refused.
  const pool = new InSyncDocPool("http://localhost:1", "test-token");
  await assert.rejects(
    () => pool.getOrCreate("doc-x"),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      return true;
    },
    "should reject when WebSocket cannot connect",
  );
  pool.closeAll();
});

test("pool creates a fresh client after dead connection", async () => {
  const serverDoc = new Y.Doc();
  const { port, close } = createMockSyncServer(serverDoc);
  try {
    const pool = new InSyncDocPool(`http://localhost:${port}`, "test-token");
    const first = await pool.getOrCreate("doc-1");
    // Force close the WebSocket connection.
    first.close();
    // Allow event loop to process the close.
    await new Promise(r => setTimeout(r, 20));
    // Pool should detect the dead client and create a new one.
    const second = await pool.getOrCreate("doc-1");
    assert.notStrictEqual(first, second, "should get a fresh client after the first is closed");
    pool.closeAll();
  } finally {
    await close();
  }
});
