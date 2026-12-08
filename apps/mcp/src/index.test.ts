import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as Y from "yjs";
import { createApp, createDocLinkServer, createMcpServer } from "./index.js";
import {
  dbAddColumn,
  dbAddRow,
  initDatabase,
} from "@insync/shared/document/inline-database";

// ── Doc-link block tool helpers ───────────────────────────────────────────────

type FetchCall = { url: string; method: string; body: unknown; headers?: HeadersInit };

/** Spin up a doc-link server with `cap=edit`, wire a client, stub fetch. */
async function makeEditSession(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createDocLinkServer("doc-123", "Test Doc", "edit");
  const client = new Client({ name: "test-edit", version: "1.0.0" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl as typeof fetch;
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    restore: async () => {
      globalThis.fetch = originalFetch;
      await client.close();
    },
  };
}

function makeBlocksResponse(blocks: Array<{ type: string; markdown: string }>) {
  return {
    ok: true, status: 200,
    json: async () => ({
      documentId: "doc-123",
      blockCount: blocks.length,
      blocks: blocks.map((b, i) => ({
        blockId: String(i),
        index: i,
        type: b.type,
        markdown: b.markdown,
        fingerprint: `sha256:fp-${i}`,
      })),
    }),
  } as Response;
}

function parseToolResult(result: Awaited<ReturnType<Client["callTool"]>>): any {
  const text = (result.content as Array<{ type: string; text: string }>)[0].text;
  return JSON.parse(text);
}

function seedInlineDatabaseDoc() {
  const ydoc = new Y.Doc();
  const databaseId = "launch";
  initDatabase(ydoc, databaseId);
  dbAddColumn(ydoc, databaseId, { name: "Owner", type: "text" }, "user");
  dbAddRow(ydoc, databaseId, { Name: "Security review", Status: "In progress", Owner: "Uday" }, "user");

  ydoc.transact(() => {
    const frag = ydoc.getXmlFragment("default");
    const paragraph = new Y.XmlElement("paragraph");
    const database = new Y.XmlElement("inlineDatabase");
    database.setAttribute("databaseId", databaseId);
    frag.push([paragraph, database]);
  });

  return { ydoc, databaseId };
}

async function makeDatabaseSession(cap: "read" | "edit" = "edit") {
  const { ydoc, databaseId } = seedInlineDatabaseDoc();
  const fakePool = {
    getOrCreate: async () => ({ ydoc }),
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createDocLinkServer("doc-123", "Test Doc", cap, undefined, undefined, undefined, fakePool as any);
  const client = new Client({ name: "test-database", version: "1.0.0" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => ({}) }) as Response) as typeof fetch;
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    ydoc,
    databaseId,
    restore: async () => {
      globalThis.fetch = originalFetch;
      await client.close();
    },
  };
}

test("each MCP server session retains its own bearer token", async () => {
  const originalFetch = globalThis.fetch;
  const seenTokens: string[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const authorization = (init?.headers as Record<string, string>).authorization;
    seenTokens.push(authorization);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        documents: [{
          documentId: authorization.endsWith("token-a") ? "doc-a" : "doc-b",
          workspaceId: "workspace-1",
          title: "Authorized document",
          updatedAt: "2026-06-27T00:00:00Z",
          grantId: "grant-1",
          scopes: ["documents:read"],
        }],
      }),
    } as Response;
  }) as typeof fetch;

  const [clientTransportA, serverTransportA] = InMemoryTransport.createLinkedPair();
  const [clientTransportB, serverTransportB] = InMemoryTransport.createLinkedPair();
  const serverA = createMcpServer("token-a");
  const serverB = createMcpServer("token-b");
  const clientA = new Client({ name: "test-a", version: "1.0.0" });
  const clientB = new Client({ name: "test-b", version: "1.0.0" });

  try {
    await Promise.all([
      serverA.connect(serverTransportA),
      serverB.connect(serverTransportB),
      clientA.connect(clientTransportA),
      clientB.connect(clientTransportB),
    ]);
    const [resultA, resultB] = await Promise.all([
      clientA.callTool({ name: "insync.documents.list", arguments: {} }),
      clientB.callTool({ name: "insync.documents.list", arguments: {} }),
    ]);

    assert.match(JSON.stringify(resultA), /doc-a/);
    assert.match(JSON.stringify(resultB), /doc-b/);
    assert.deepEqual(seenTokens.sort(), ["Bearer token-a", "Bearer token-b"]);
  } finally {
    globalThis.fetch = originalFetch;
    await Promise.all([clientA.close(), clientB.close()]);
  }
});

test("documents.list forwards an explicit persona selector", async () => {
  const originalFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    seenUrls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ documents: [] }) } as Response;
  }) as typeof fetch;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer("connection-token");
  const client = new Client({ name: "persona-list-test", version: "1.0.0" });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await client.callTool({ name: "insync.documents.list", arguments: { agentProfileId: "prof-a" } });
    assert.ok(seenUrls.some((url) => url.endsWith("/api/connector/v1/documents?agentProfileId=prof-a")));
  } finally {
    globalThis.fetch = originalFetch;
    await client.close();
  }
});

test("doc-link validation sends the sentinel credential only in Authorization", async () => {
  const originalFetch = globalThis.fetch;
  const sentinel = "temp_agt_SENTINEL_SECRET_DO_NOT_LOG_0123456789abcdef";
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ token: { documentId: "doc-123", capability: "read" } }),
    } as Response;
  }) as typeof fetch;

  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await originalFetch(
      `http://127.0.0.1:${address.port}/mcp/doc/doc-123/blocks?token=${sentinel}`,
    );
    assert.equal(response.status, 403);
    assert.equal(calls.length, 1);
    assert.ok(calls[0]?.url.endsWith("/api/agent-link/validate"));
    assert.ok(!calls[0]?.url.includes(sentinel));
    const headers = calls[0]?.init?.headers as Record<string, string>;
    assert.equal(headers.Authorization, `Bearer ${sentinel}`);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("old unsigned document MCP links fail as invalid links on GET and POST", async () => {
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/mcp/doc/doc-123?cap=edit`;
    for (const method of ["GET", "POST"] as const) {
      const response = await fetch(url, method === "POST" ? {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      } : { method });
      assert.equal(response.status, 400, `${method} status`);
      assert.equal(response.headers.get("www-authenticate"), null, `${method} must not trigger OAuth`);
      const body = await response.json() as { error: string; message?: string; hint?: string };
      assert.equal(body.error, "quick_link_token_required");
      assert.match(body.message ?? body.hint ?? "", /generate a new quick link/i);
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("generated document quick links still use their validated capability", async () => {
  const originalFetch = globalThis.fetch;
  const token = "temp_agt_VALID_QUICK_LINK_0123456789abcdef";
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  globalThis.fetch = (async (_url: string | URL | Request, _init?: RequestInit) => ({
    ok: true,
    status: 200,
    json: async () => ({ token: { documentId: "doc-123", capability: "read" } }),
  }) as Response) as typeof fetch;
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await originalFetch(`http://127.0.0.1:${address.port}/mcp/doc/doc-123?cap=edit&token=${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("www-authenticate"), null);
    const body = await response.json() as { cap: string };
    assert.equal(body.cap, "read");
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("revoked quick links do not trigger account OAuth", async () => {
  const originalFetch = globalThis.fetch;
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  globalThis.fetch = (async () => ({ ok: false, status: 403 }) as Response) as typeof fetch;
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await originalFetch(`http://127.0.0.1:${address.port}/mcp/doc/doc-123?token=temp_agt_REVOKED_0123456789abcdef`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("www-authenticate"), null);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("document MCP sessions reject a different quick-link credential", async () => {
  const originalFetch = globalThis.fetch;
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const firstToken = "temp_agt_FIRST_0123456789abcdef";
  const otherToken = "temp_agt_OTHER_0123456789abcdef";
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).startsWith(base)) return originalFetch(url, init);
    if (String(url).endsWith("/api/agent-link/validate")) {
      return { ok: true, status: 200, json: async () => ({ token: { documentId: "doc-123", capability: "read" } }) } as Response;
    }
    return { ok: true, status: 200, json: async () => ({ document: { title: "Test" } }) } as Response;
  }) as typeof fetch;
  const client = new Client({ name: "doc-link-session-test", version: "1.0.0" });
  try {
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp/doc/doc-123?token=${firstToken}`));
    await client.connect(transport);
    assert.ok(transport.sessionId);
    const response = await originalFetch(`${base}/mcp/doc/doc-123?token=${otherToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "mcp-session-id": transport.sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json() as { error: string }).error, "mcp_session_token_mismatch");
  } finally {
    await client.close().catch(() => {});
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("account MCP endpoint still challenges missing credentials with OAuth metadata", async () => {
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, { method: "POST" });
    assert.equal(response.status, 401);
    assert.match(response.headers.get("www-authenticate") ?? "", /resource_metadata=/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("document quick-link bearer cannot initialize the account MCP connection", async () => {
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer temp_agt_VALID_QUICK_LINK_0123456789abcdef",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "quick-link-test", version: "1.0.0" } },
      }),
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json() as { error: string }).error, "quick_link_not_account_connection");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("account MCP endpoint rejects OAuth bearer in query string", async () => {
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp?token=insync_at_query_secret`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "query-test", version: "1.0.0" } },
      }),
    });
    assert.equal(response.status, 401);
    assert.equal((await response.json() as { error: string }).error, "authorization_header_required");
    const withHeader = await fetch(`http://127.0.0.1:${address.port}/mcp?token=insync_at_query_secret`, {
      method: "POST",
      headers: { authorization: "Bearer insync_at_header_secret", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(withHeader.status, 401);
    const sse = await fetch(`http://127.0.0.1:${address.port}/mcp/sse?token=insync_at_query_secret`);
    assert.equal(sse.status, 401);
    const message = await fetch(`http://127.0.0.1:${address.port}/mcp/message?sessionId=missing&token=insync_at_query_secret`, { method: "POST" });
    assert.equal(message.status, 401);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

// ── Doc-link block tool tests ─────────────────────────────────────────────────

test("doc-link edit cap exposes read_blocks, edit_block, append_block, rewrite tools", async () => {
  const { client, restore } = await makeEditSession(async () => ({ ok: true, status: 200, json: async () => ({}) }) as Response);
  try {
    const result = await client.listTools();
    const names = result.tools.map((t) => t.name);
    assert.ok(names.includes("insync.document.read_blocks"), "read_blocks present");
    assert.ok(names.includes("insync.document.edit_block"), "edit_block present");
    assert.ok(names.includes("insync.document.append_block"), "append_block present");
    assert.ok(names.includes("insync.document.rewrite"), "rewrite present");
    assert.ok(names.includes("insync.document.databases.list"), "database list present");
    assert.ok(names.includes("insync.document.databases.read"), "database read present");
    assert.ok(names.includes("insync.document.databases.query"), "database query present");
    assert.ok(names.includes("insync.document.databases.add_row"), "database add_row present");
    assert.ok(names.includes("insync.document.databases.update_row"), "database update_row present");
    assert.ok(names.includes("insync.document.databases.delete_row"), "database delete_row present");
    assert.ok(names.includes("insync.document.databases.add_column"), "database add_column present");
    assert.ok(!names.includes("insync.document.patch"), "patch removed");
    assert.ok(!names.includes("insync.document.append"), "append removed");
  } finally {
    await restore();
  }
});

test("doc-link read cap exposes database read tools but not database mutation tools", async () => {
  const { client, restore } = await makeDatabaseSession("read");
  try {
    const result = await client.listTools();
    const names = result.tools.map((t) => t.name);
    assert.ok(names.includes("insync.document.databases.list"), "database list present");
    assert.ok(names.includes("insync.document.databases.read"), "database read present");
    assert.ok(names.includes("insync.document.databases.query"), "database query present");
    assert.ok(!names.includes("insync.document.databases.add_row"), "database add_row hidden");
    assert.ok(!names.includes("insync.document.databases.update_row"), "database update_row hidden");
    assert.ok(!names.includes("insync.document.databases.delete_row"), "database delete_row hidden");
  } finally {
    await restore();
  }
});

test("database list discovers only anchored inline databases", async () => {
  const { client, databaseId, restore } = await makeDatabaseSession();
  try {
    const parsed = parseToolResult(await client.callTool({
      name: "insync.document.databases.list",
      arguments: {},
    }));
    assert.equal(parsed.documentId, "doc-123");
    assert.equal(parsed.databases.length, 1);
    assert.equal(parsed.databases[0].databaseId, databaseId);
    assert.equal(parsed.databases[0].blockIndex, 1);
    assert.equal(parsed.databases[0].rowCount, 4);
    assert.ok(parsed.databases[0].columns.some((col: any) => col.slug === "owner"));
  } finally {
    await restore();
  }
});

test("database read and query return current CRDT state", async () => {
  const { client, databaseId, restore } = await makeDatabaseSession();
  try {
    const read = parseToolResult(await client.callTool({
      name: "insync.document.databases.read",
      arguments: { databaseId },
    }));
    assert.equal(read.database.id, databaseId);
    assert.ok(read.database.columns.some((col: any) => col.slug === "status" && col.options.length === 3));

    const query = parseToolResult(await client.callTool({
      name: "insync.document.databases.query",
      arguments: {
        databaseId,
        filter: { column: "owner", op: "is", value: "Uday" },
      },
    }));
    assert.equal(query.rows.length, 1);
    assert.equal(query.rows[0].name, "Security review");
    assert.equal(query.rows[0].status, "In progress");
  } finally {
    await restore();
  }
});

test("database row mutation tools edit the live Y.Doc", async () => {
  const { client, databaseId, restore } = await makeDatabaseSession();
  try {
    const add = parseToolResult(await client.callTool({
      name: "insync.document.databases.add_row",
      arguments: {
        databaseId,
        values: { Name: "Token scope pass", Owner: "Agent" },
      },
    }));
    assert.equal(add.ok, true);
    assert.ok(add.rowId);
    assert.ok(add.database.rows.some((row: any) => row.name === "Token scope pass"));

    const update = parseToolResult(await client.callTool({
      name: "insync.document.databases.update_row",
      arguments: {
        databaseId,
        rowId: add.rowId,
        values: { Status: "Done" },
      },
    }));
    assert.equal(update.ok, true);
    assert.equal(update.database.rows.find((row: any) => row._id === add.rowId).status, "Done");

    const del = parseToolResult(await client.callTool({
      name: "insync.document.databases.delete_row",
      arguments: { databaseId, rowId: add.rowId },
    }));
    assert.deepEqual(del, { ok: true, databaseId, rowId: add.rowId });

    const read = parseToolResult(await client.callTool({
      name: "insync.document.databases.read",
      arguments: { databaseId },
    }));
    assert.equal(read.database.rows.some((row: any) => row._id === add.rowId), false);
  } finally {
    await restore();
  }
});

test("database add_column rejects duplicate slug collisions", async () => {
  const { client, databaseId, restore } = await makeDatabaseSession();
  try {
    await client.callTool({
      name: "insync.document.databases.add_column",
      arguments: { databaseId, name: "Risk Level", type: "text" },
    });
    await assert.rejects(
      () => client.callTool({
        name: "insync.document.databases.add_column",
        arguments: { databaseId, name: "risk_level", type: "text" },
      }),
      /collides/,
    );
  } finally {
    await restore();
  }
});

test("database tools reject unanchored database ids", async () => {
  const { client, restore } = await makeDatabaseSession();
  try {
    await assert.rejects(
      () => client.callTool({
        name: "insync.document.databases.read",
        arguments: { databaseId: "missing" },
      }),
      /not anchored/,
    );
  } finally {
    await restore();
  }
});

test("read_blocks calls GET /documents/{id}/blocks and returns block list", async () => {
  const calls: FetchCall[] = [];
  const { client, restore } = await makeEditSession(async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: null, headers: init?.headers });
    return makeBlocksResponse([
      { type: "heading", markdown: "# Title" },
      { type: "paragraph", markdown: "Body text." },
    ]);
  });
  try {
    const result = await client.callTool({ name: "insync.document.read_blocks", arguments: {} });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    const parsed = JSON.parse(text);
    assert.equal(parsed.blockCount, 2);
    assert.equal(parsed.blocks[0].type, "heading");
    assert.equal(parsed.blocks[1].type, "paragraph");
    assert.equal(parsed.blocks[0].fingerprint, "sha256:fp-0");
    assert.equal(calls[0].url, "http://localhost:4001/documents/doc-123/blocks");
    assert.equal((calls[0].headers as Record<string, string>)["x-insync-service-token"], "test-service-token");
  } finally {
    await restore();
  }
});

test("edit_block calls API by-id gateway with correct body", async () => {
  const calls: FetchCall[] = [];
  const { client, restore } = await makeEditSession(async (url, init) => {
    const body = init?.body ? JSON.parse(init.body as string) : null;
    calls.push({ url: String(url), method: init?.method ?? "GET", body, headers: init?.headers });
    if (String(url).includes("/agent-blocks/by-id/blk-1/edit")) {
      return {
        ok: true, status: 200,
        json: async () => ({ status: "applied", editedBlockId: "blk-1", blockCount: 2, blocks: [] }),
      } as Response;
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response;
  });
  try {
    const result = await client.callTool({
      name: "insync.document.edit_block",
      arguments: { blockId: "blk-1", nextMarkdown: "Updated body.", expectedFingerprint: "sha256:fp-1" },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    const parsed = JSON.parse(text);
    assert.equal(parsed.status, "applied");
    assert.equal(parsed.editedBlockId, "blk-1");

    const editCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/agent-blocks/by-id/blk-1/edit"));
    assert.ok(editCall, "POST by-id gateway call made");
    assert.deepEqual(editCall!.body, { nextMarkdown: "Updated body.", expectedFingerprint: "sha256:fp-1" });
    assert.equal((editCall!.headers as Record<string, string>).Authorization, "Bearer doclink:edit:doc-123");
  } finally {
    await restore();
  }
});

test("edit_block without expectedFingerprint is rejected", async () => {
  const { client, restore } = await makeEditSession(async () => ({ ok: true, status: 200, json: async () => ({}) }) as Response);
  try {
    await assert.rejects(
      () => client.callTool({ name: "insync.document.edit_block", arguments: { blockId: "blk-0", nextMarkdown: "Nope." } }),
      /expectedFingerprint/,
    );
  } finally {
    await restore();
  }
});

test("edit_block returns structured error on block_not_found (404)", async () => {
  const { client, restore } = await makeEditSession(async (_url, init) => {
    if (init?.method === "POST") {
      return {
        ok: false, status: 404,
        json: async () => ({ error: "block_not_found", blockId: "missing", blockCount: 2 }),
      } as Response;
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response;
  });
  try {
    const result = await client.callTool({
      name: "insync.document.edit_block",
      arguments: { blockId: "missing", nextMarkdown: "X.", expectedFingerprint: "sha256:old" },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    const parsed = JSON.parse(text);
    assert.equal(parsed.error, "block_not_found");
    assert.equal(parsed.blockId, "missing");
  } finally {
    await restore();
  }
});

test("edit_block returns structured error on block_changed (409)", async () => {
  const { client, restore } = await makeEditSession(async (_url, init) => {
    if (init?.method === "POST") {
      return {
        ok: false, status: 409,
        json: async () => ({
          error: "block_changed",
          blockIndex: 1,
          expectedFingerprint: "sha256:old",
          currentFingerprint: "sha256:new",
          currentBlock: { blockId: "1", markdown: "Current text.", fingerprint: "sha256:new" },
        }),
      } as Response;
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response;
  });
  try {
    const result = await client.callTool({
      name: "insync.document.edit_block",
      arguments: { blockId: "1", nextMarkdown: "New.", expectedFingerprint: "sha256:old" },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    const parsed = JSON.parse(text);
    assert.equal(parsed.error, "block_changed");
    assert.equal(parsed.currentFingerprint, "sha256:new");
    assert.ok(parsed.currentBlock, "current block returned for retry");
  } finally {
    await restore();
  }
});

test("edit_block rejects non-numeric blockId", async () => {
  const { client, restore } = await makeEditSession(async () => ({ ok: true, status: 200, json: async () => ({}) }) as Response);
  try {
    await assert.rejects(
      () => client.callTool({
        name: "insync.document.edit_block",
        arguments: { blockId: "../bad", nextMarkdown: "X.", expectedFingerprint: "sha256:old" },
      }),
      (err: unknown) => {
        // MCP SDK wraps the error — check it's a -32602 InvalidParams
        assert.ok(err instanceof Error, "expected an Error");
        assert.ok(err.message.includes("-32602"), `expected -32602 in: ${err.message}`);
        return true;
      },
    );
  } finally {
    await restore();
  }
});

test("append_block calls API agent-blocks gateway", async () => {
  const calls: FetchCall[] = [];
  const { client, restore } = await makeEditSession(async (url, init) => {
    const body = init?.body ? JSON.parse(init.body as string) : null;
    calls.push({ url: String(url), method: init?.method ?? "GET", body, headers: init?.headers });
    return {
      ok: true, status: 200,
      json: async () => ({ status: "applied", blockCount: 3, blocks: [] }),
    } as Response;
  });
  try {
    const result = await client.callTool({
      name: "insync.document.append_block",
      arguments: { content: "## New Section\n\nNew paragraph." },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    const parsed = JSON.parse(text);
    assert.equal(parsed.status, "applied");

    const postCall = calls.find((c) => c.method === "POST" && String(c.url).endsWith("/agent-blocks"));
    assert.ok(postCall, "POST /agent-blocks called");
    assert.deepEqual(postCall!.body, { nextMarkdown: "## New Section\n\nNew paragraph." });
    assert.equal((postCall!.headers as Record<string, string>).Authorization, "Bearer doclink:edit:doc-123");
  } finally {
    await restore();
  }
});

test("rewrite calls API agent-rewrite gateway", async () => {
  const calls: FetchCall[] = [];
  const { client, restore } = await makeEditSession(async (url, init) => {
    const body = init?.body ? JSON.parse(init.body as string) : null;
    calls.push({ url: String(url), method: init?.method ?? "GET", body, headers: init?.headers });
    return {
      ok: true,
      status: 200,
      json: async () => ({ status: "applied", projection: { markdownHash: "sha256:new" } }),
    } as Response;
  });
  try {
    const result = await client.callTool({
      name: "insync.document.rewrite",
      arguments: { nextMarkdown: "# Updated", baseMarkdownHash: "sha256:old" },
    });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    const parsed = JSON.parse(text);
    assert.equal(parsed.status, "applied");

    const rewriteCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/agent-rewrite"));
    assert.ok(rewriteCall, "POST /agent-rewrite called");
    assert.equal((rewriteCall!.headers as Record<string, string>).Authorization, "Bearer doclink:edit:doc-123");
  } finally {
    await restore();
  }
});

test("append_block returns empty_content error on 422 from sync service", async () => {
  // The sync service (not requireStringArg) rejects content that parses to zero blocks.
  // Simulate this: pass a valid non-empty string, but the sync stub returns 422.
  const { client, restore } = await makeEditSession(async (_url, init) => {
    if (init?.method === "POST") {
      return {
        ok: false, status: 422,
        json: async () => ({ error: "empty_content", message: "nextMarkdown produced no content blocks." }),
      } as Response;
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response;
  });
  try {
    const result = await client.callTool({ name: "insync.document.append_block", arguments: { content: "non-empty but sync rejects" } });
    const text = (result.content as Array<{ type: string; text: string }>)[0].text;
    const parsed = JSON.parse(text);
    assert.equal(parsed.error, "empty_content");
  } finally {
    await restore();
  }
});

// ── Original account-level tests ──────────────────────────────────────────────

test("trusted connector tool discovery exposes access and context workflow", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer("tool-discovery-token");
  const client = new Client({ name: "tool-test", version: "1.0.0" });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.listTools();
    assert.deepEqual(
      result.tools.map((tool) => tool.name),
      [
        "insync.agent.whoami",
        "insync.agent.start_pairing",
        "insync.agent.check_pairing",
        "insync.documents.list",
        "insync.documents.request_access",
        "insync.documents.check_access",
        "insync.documents.connect",
        "insync.documents.read_markdown",
        "insync.documents.comment",
        "insync.documents.comments.list",
        "insync.documents.comments.reply",
        "insync.documents.apply_markdown",
        "insync.documents.propose_markdown_patch",
      ],
    );
  } finally {
    await client.close();
  }
});

test("whoami returns the server-resolved persona without a document grant", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init?.headers as Record<string, string> });
    return { ok: true, status: 200, json: async () => ({
      connection: { connectionId: "conn-1", clientName: "Claude Code", workspaceId: "ws-1", status: "active" },
      persona: { agentProfileId: "prof-1", displayName: "Researcher", isDefault: true },
    }) } as Response;
  }) as typeof fetch;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer("oauth-bearer", "mcp-session-one", "mcp-service-secret");
  const client = new Client({ name: "identity-test", version: "1.0.0" });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = parseToolResult(await client.callTool({ name: "insync.agent.whoami", arguments: {} }));
    assert.equal(result.persona.agentProfileId, "prof-1");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, `${process.env.API_URL || "http://localhost:4000"}/api/connector/v1/identity`);
    assert.equal(calls[0]?.headers["x-insync-mcp-session-id"], "mcp-session-one");
    assert.equal(calls[0]?.headers["x-insync-service-token"], "mcp-service-secret");
    assert.ok(!JSON.stringify(result).includes("grant"));
  } finally {
    globalThis.fetch = originalFetch;
    await client.close();
  }
});

test("pairing tools carry a code only on start and poll the same MCP session", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init?.headers as Record<string, string> });
    return {
      ok: true,
      status: 200,
      json: async () => String(url).endsWith("/session-pairings")
        ? { pairing: { pairingId: "pair-1", status: "pending", expiresAt: "later" }, code: "ABCDEFGHJK" }
        : { pairing: { pairingId: "pair-1", status: "approved", agentProfileId: "prof-1", expiresAt: "later" } },
    } as Response;
  }) as typeof fetch;
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer("oauth-test-bearer", "mcp-test-session", "test-pairing-token");
  const client = new Client({ name: "pairing-test", version: "1.0.0" });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const started = parseToolResult(await client.callTool({ name: "insync.agent.start_pairing", arguments: {} }));
    const checked = parseToolResult(await client.callTool({ name: "insync.agent.check_pairing", arguments: { pairingId: "pair-1" } }));
    assert.equal(started.code, "ABCDEFGHJK");
    assert.equal(checked.pairing.agentProfileId, "prof-1");
    assert.ok(!JSON.stringify(checked).includes("ABCDEFGHJK"));
    assert.equal(calls.length, 2);
    assert.ok(calls.every((call) => call.headers["x-insync-mcp-session-id"] === "mcp-test-session"));
    assert.ok(calls.every((call) => call.headers["x-insync-service-token"] === "test-pairing-token"));
  } finally {
    globalThis.fetch = originalFetch;
    await client.close();
  }
});
