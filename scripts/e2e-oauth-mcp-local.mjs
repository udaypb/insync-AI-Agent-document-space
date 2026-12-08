import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, access, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "../apps/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "../apps/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";
import WebSocket from "../apps/benchmark/node_modules/ws/wrapper.mjs";
import * as Y from "../apps/benchmark/node_modules/yjs/dist/yjs.mjs";
import { eventually } from "./e2e-utils.mjs";
import { decodeFrame, frame, paragraph } from "../apps/benchmark/protocol.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const syncBinary = join(root, "target/debug/insync-sync");
const mcpBinary = join(root, "apps/mcp/dist/index.js");
const children = [];
const clients = [];
const sessionIds = new WeakMap();
const logs = new Map();
let browser;
let scratch;

function checkpoint(name) {
  console.log(`ok - ${name}`);
}

async function freePort() {
  const server = createServer();
  await new Promise((yes, no) => server.listen(0, "127.0.0.1", yes).once("error", no));
  const port = server.address().port;
  await new Promise((yes) => server.close(yes));
  return port;
}

async function ensureSyncBinary() {
  console.log("Building local Rust sync service...");
  const result = spawnSync("cargo", ["build", "--manifest-path", "apps/sync/Cargo.toml"], {
    cwd: root, stdio: "inherit", env: { ...process.env, CARGO_TERM_COLOR: "never" },
  });
  if (result.status !== 0) throw new Error("Rust sync build failed");
  await access(syncBinary);
  await access(mcpBinary);
}

function start(name, command, args, env) {
  const child = spawn(command, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  logs.set(name, "");
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (bytes) => {
      logs.set(name, (logs.get(name) + bytes.toString()).slice(-4000));
    });
  }
  return child;
}

async function ready(url, child, name) {
  const until = performance.now() + 20_000;
  while (performance.now() < until) {
    if (child.exitCode !== null) throw new Error(`${name} exited early: ${logs.get(name)}`);
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok) return;
    } catch { /* service is still starting */ }
    await delay(150);
  }
  throw new Error(`${name} did not become ready: ${logs.get(name)}`);
}

async function request(base, method, path, body, token, contentType = "application/json") {
  const headers = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = contentType;
  const response = await fetch(`${base}${path}`, {
    method, headers,
    body: body === undefined ? undefined : contentType.startsWith("application/json") ? JSON.stringify(body) : body,
    redirect: "manual", signal: AbortSignal.timeout(10_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${JSON.stringify(payload)}`);
  return { payload, response };
}

function toolPayload(result) {
  const text = result.content?.find((item) => item.type === "text")?.text;
  assert.ok(text, "MCP tool returned JSON text");
  const payload = JSON.parse(text);
  if (result.isError) throw new Error(`MCP tool error: ${JSON.stringify(payload)}`);
  return payload;
}

async function call(client, name, args = {}) {
  return toolPayload(await client.callTool({ name, arguments: args }));
}

async function expectToolError(client, name, code, args = {}) {
  let result;
  try {
    result = await client.callTool({ name, arguments: args });
  } catch (error) {
    assert.match(String(error), new RegExp(code), `${name} should report ${code}`);
    return;
  }
  assert.equal(result.isError, true, `${name} should fail`);
  const text = result.content?.find((item) => item.type === "text")?.text ?? "";
  assert.match(text, new RegExp(code), `${name} should report ${code}`);
}

async function connect(mcpUrl, accessToken, name) {
  const client = new Client({ name, version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${mcpUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
  });
  await client.connect(transport);
  assert.ok(transport.sessionId, "MCP initialize created a real transport session");
  sessionIds.set(client, transport.sessionId);
  clients.push(client);
  return client;
}

async function stop(child, signal = "SIGTERM") {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolveExit) => {
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 3000);
    child.once("exit", () => {
      clearTimeout(killTimer);
      resolveExit();
    });
    child.kill(signal);
  });
}

async function openEditor(webUrl, apiUrl, syncUrl, documentId, token, expectedText) {
  const context = await browser.newContext();
  // The production edge routes this same-origin auth endpoint to the API.
  await context.route(`${webUrl}/api/auth/me`, async (route) => {
    await route.fulfill({ response: await route.fetch({ url: `${apiUrl}/api/auth/me` }) });
  });
  await context.addInitScript((demoToken) => {
    localStorage.setItem("insync_auth_mode", "demo");
    localStorage.setItem("insync_demo_session_token", demoToken);
  }, token);
  // Observe the real provider without replacing its transport or editing Yjs state.
  // Explicitly closing tracked sockets is necessary: offline emulation alone can
  // leave an already-open WebSocket connected in Chromium.
  await context.addInitScript((syncOrigin) => {
    const NativeWebSocket = window.WebSocket;
    const observed = { sockets: [], step2Sent: 0, updatesSent: 0 };
    window.__insyncE2eSync = observed;
    window.WebSocket = class extends NativeWebSocket {
      constructor(url, protocols) {
        super(url, protocols);
        if (new URL(url).origin === syncOrigin) observed.sockets.push(this);
      }
      send(data) {
        const result = super.send(data);
        if (observed.sockets.includes(this) && typeof data !== "string") {
          const bytes = data instanceof ArrayBuffer ? new Uint8Array(data)
            : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : [];
          if (bytes[0] === 0 && bytes[1] === 1) observed.step2Sent += 1;
          if (bytes[0] === 0 && bytes[1] === 2) observed.updatesSent += 1;
        }
        return result;
      }
    };
  }, syncUrl.replace("http:", "ws:"));
  const page = await context.newPage();
  await page.goto(`${webUrl}/document/?id=${encodeURIComponent(documentId)}`);
  const editor = page.getByRole("region", { name: "Rich Text editor" }).locator(".ProseMirror");
  await editor.getByText(expectedText, { exact: true }).waitFor({ timeout: 30_000 });
  await page.waitForFunction(() => window.__insyncE2eSync.step2Sent > 0);
  return { context, page, editor };
}

async function disconnectEditor({ context, page }) {
  await context.setOffline(true);
  const step2Sent = await page.evaluate(() => {
    const observed = window.__insyncE2eSync;
    for (const socket of observed.sockets) socket.close();
    return observed.step2Sent;
  });
  await page.waitForFunction(() => window.__insyncE2eSync.sockets.every(
    (socket) => socket.readyState === WebSocket.CLOSED,
  ));
  return step2Sent;
}

async function reconnectEditor({ context, page }, previousStep2Sent) {
  await context.setOffline(false);
  await page.waitForFunction((previous) => window.__insyncE2eSync.step2Sent > previous,
    previousStep2Sent, { timeout: 20_000 });
}

async function verifySocketRevocation({ apiUrl, syncUrl, documentId, humanToken, marker, readProjection }) {
  const shares = `/api/documents/${documentId}/shares`;
  const editorToken = (await request(apiUrl, "POST", "/api/auth/demo-session")).payload.token;
  const editor = (await request(apiUrl, "GET", "/api/auth/me", undefined, editorToken)).payload.user;
  const grant = (await request(apiUrl, "POST", shares, {
    userId: editor.userId, displayName: editor.displayName, role: "editor",
  }, humanToken)).payload.share;
  assert.equal(grant.role, "editor");

  const sockets = [];
  function connectSocket(label, token) {
    const url = new URL(`/ws/insync-doc-${documentId}`, syncUrl.replace("http:", "ws:"));
    const socket = new WebSocket(url, { handshakeTimeout: 5000 });
    const doc = new Y.Doc();
    const client = { socket, doc, frames: 0, synced: false, error: null };
    sockets.push(client);
    socket.on("open", () => socket.send(JSON.stringify({ type: "auth", token, editorInstanceId: label })));
    socket.on("error", (error) => { client.error = error; });
    socket.on("message", (bytes) => {
      client.frames += 1;
      try {
        const { type, payload } = decodeFrame(bytes);
        if (type === 0) client.synced = true;
        if (type === 1 || type === 2) Y.applyUpdate(doc, payload);
      } catch (error) {
        client.error = error;
      }
    });
    return client;
  }

  function append(client, type, value) {
    const scratchDoc = new Y.Doc();
    try {
      Y.applyUpdate(scratchDoc, Y.encodeStateAsUpdate(client.doc));
      const baseline = Y.encodeStateVector(scratchDoc);
      paragraph(scratchDoc.getXmlFragment("default"), value);
      assert.equal(client.socket.readyState, WebSocket.OPEN, "send on the original authenticated socket");
      client.socket.send(frame(type, Y.encodeStateAsUpdate(scratchDoc, baseline)));
    } finally {
      scratchDoc.destroy();
    }
  }

  try {
    const owner = connectSocket("revocation-owner", humanToken);
    const peer = connectSocket("revocation-authorized-peer", humanToken);
    const observer = connectSocket("revocation-passive-editor", editorToken);
    const update = connectSocket("revocation-update", editorToken);
    const step2 = connectSocket("revocation-step2", editorToken);
    await eventually("all original sockets to receive the authenticated baseline", () =>
      sockets.every(({ synced, doc }) => synced && doc.getXmlFragment("default").toString().includes(marker)));

    const sharePath = `${shares}/${editor.userId}`;
    const beforeDowngrade = await readProjection();
    await request(apiUrl, "PATCH", sharePath, { role: "viewer" }, humanToken);
    append(observer, 1, "Downgraded Step 2 must never commit");
    const viewerEdit = `Owner edit visible to viewer ${randomBytes(4).toString("hex")}`;
    append(owner, 2, viewerEdit);
    await eventually("all sockets, including the downgraded viewer, to receive the owner's update", () =>
      sockets.every(({ doc }) => doc.getXmlFragment("default").toString().includes(viewerEdit)));
    const baseline = await readProjection();
    assert.equal(baseline.markdown, `${beforeDowngrade.markdown}\n\n${viewerEdit}`);

    await request(apiUrl, "PATCH", sharePath, { role: "editor" }, humanToken);
    const observerFrames = observer.frames;
    assert.equal((await request(apiUrl, "DELETE", sharePath, undefined, humanToken)).payload.success, true);
    assert.equal(observer.socket.readyState, WebSocket.OPEN, "observer is still on the original socket after revoke");
    append(update, 2, "Revoked Update must never commit");
    append(step2, 1, "Revoked Step 2 must never commit");
    await eventually("both revoked write sockets to close", () =>
      [update, step2].every(({ socket }) => socket.readyState === WebSocket.CLOSED));
    assert.deepEqual(await readProjection(), baseline, "revoked Update and Step 2 preserve canonical content");

    const privateEdit = `Owner edit after revocation ${randomBytes(4).toString("hex")}`;
    append(owner, 2, privateEdit);
    await eventually("authorized peer and MCP to see the post-revocation edit", async () =>
      peer.doc.getXmlFragment("default").toString().includes(privateEdit)
      && (await readProjection()).markdown.includes(privateEdit));
    await eventually("revoked observer to close or receive a frame", () =>
      observer.socket.readyState === WebSocket.CLOSED || observer.frames !== observerFrames);
    assert.equal(observer.frames, observerFrames, "idle revoked socket must receive no subsequent peer state");
    assert.equal(observer.socket.readyState, WebSocket.CLOSED, "revoked observer closes on the next broadcast");

    const reconnect = connectSocket("revocation-reconnect", editorToken);
    await eventually("revoked reconnect to close", () => reconnect.socket.readyState === WebSocket.CLOSED);
    assert.equal(reconnect.frames, 0, "revoked reconnect receives no initial state");

    const ownerUser = (await request(apiUrl, "GET", "/api/auth/me", undefined, humanToken)).payload.user;
    const afterPrivateEdit = await readProjection();
    const audit = await eventually("owner's post-revocation edit audit", async () => {
      const entries = (await request(apiUrl, "GET", `/api/documents/${documentId}/audit`, undefined, humanToken)).payload.audit;
      return entries.some((entry) => entry.actorId === ownerUser.userId && entry.status === "done"
        && entry.diff?.some((item) => item.operation === "insert" && item.value.includes(privateEdit))) && entries;
    });
    const ownerEdits = audit.filter((entry) => entry.diff?.some((item) => item.value.includes(privateEdit)));
    assert.equal(ownerEdits.length, 1, "post-revoke change has exactly one edit audit row");
    const ownerEdit = ownerEdits[0];
    assert.equal(ownerEdit.actorType, "human");
    assert.equal(ownerEdit.actorId, ownerUser.userId);
    assert.equal(ownerEdit.actor.actorType, "human");
    assert.equal(ownerEdit.actor.userId, ownerUser.userId);
    assert.equal(ownerEdit.actor.displayName, ownerUser.displayName);
    assert.equal(ownerEdit.bucketVersion, 2, "both accepted owner updates share one page bucket");
    assert.equal(ownerEdit.sessionId, ownerEdit.bucketId);
    // This page bucket starts before the viewer-visible edit and ends after
    // the private edit. Its diff must explain precisely those canonical writes.
    const reconstructedLines = beforeDowngrade.markdown.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    for (const item of ownerEdit.diff.filter((item) => item.operation === "delete").sort((a, b) => b.oldIndex - a.oldIndex)) {
      assert.equal(reconstructedLines[item.oldIndex], item.value);
      reconstructedLines.splice(item.oldIndex, 1);
    }
    for (const item of ownerEdit.diff.filter((item) => item.operation === "insert").sort((a, b) => a.newIndex - b.newIndex)) {
      reconstructedLines.splice(item.newIndex, 0, item.value);
    }
    assert.equal(reconstructedLines.join(""), afterPrivateEdit.markdown,
      "owner audit reconstructs exactly the accepted canonical changes");
    assert.ok(!audit.some((entry) => entry.bucketId && entry.actorId === editor.userId),
      "rejected edits create no edit audit");
    assert.ok(sockets.every(({ error }) => !error), "all socket frames decode without transport errors");
    checkpoint("viewer downgrade preserves reads and revocation blocks open-socket Update, Step 2, peer state, and reconnect");
  } finally {
    for (const { socket, doc } of sockets) {
      socket.terminate();
      doc.destroy();
    }
  }
}

async function authorizeOAuth({ apiUrl, mcpUrl, workspaceId, humanToken }) {
  const redirectUri = "http://127.0.0.1/callback";
  const clientId = (await request(apiUrl, "POST", "/oauth/register", {
    client_name: "Local E2E harness", redirect_uris: [redirectUri],
  })).payload.client_id;
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorize = new URL(`${apiUrl}/oauth/authorize`);
  for (const [key, value] of Object.entries({
    client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge,
    code_challenge_method: "S256", scope: "documents:list documents:request_access documents:read documents:comment documents:propose_edit",
    state: "local-harness", response_type: "code", resource: `${mcpUrl}/mcp`,
  })) authorize.searchParams.set(key, value);
  const authResponse = await fetch(authorize, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  assert.equal(authResponse.status, 302);
  const requestId = new URL(authResponse.headers.get("location")).searchParams.get("requestId");
  assert.ok(requestId);
  const redirect = (await request(apiUrl, "POST", "/oauth/approve", {
    requestId, workspaceId, decision: "approve",
  }, humanToken)).payload.redirectUrl;
  const code = new URL(redirect).searchParams.get("code");
  assert.ok(code);
  const exchange = new URLSearchParams({
    grant_type: "authorization_code", code, code_verifier: verifier,
    client_id: clientId, redirect_uri: redirectUri,
  }).toString();
  const first = await request(apiUrl, "POST", "/oauth/token", exchange, undefined,
    "application/x-www-form-urlencoded; charset=UTF-8");
  assert.equal(first.payload.token_type, "Bearer");
  assert.ok(first.payload.access_token && first.payload.refresh_token);
  assert.match(first.response.headers.get("cache-control") ?? "", /no-store/);
  const refreshed = await request(apiUrl, "POST", "/oauth/token", new URLSearchParams({
    grant_type: "refresh_token", refresh_token: first.payload.refresh_token,
  }).toString(), undefined, "application/x-www-form-urlencoded");
  assert.notEqual(refreshed.payload.access_token, first.payload.access_token);
  assert.notEqual(refreshed.payload.refresh_token, first.payload.refresh_token);
  const stale = await fetch(`${apiUrl}/oauth/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: first.payload.refresh_token }),
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(stale.status, 400, "old refresh token is single-use");
  return refreshed.payload.access_token;

}

// Compare public MCP error status/code rather than accepting any rejection.
async function expectConnectorError(client, name, args, status, errorCode) {
  await assert.rejects(() => client.callTool({ name, arguments: args }), (error) => {
    assert.deepEqual(error.data, { status, errorCode });
    return true;
  }, `${name} must reject with ${status} ${errorCode}`);
}

async function documentEffects(apiUrl, documentId, humanToken, ignoreLinkValidation = false) {
  const paths = [
    `/api/documents/${documentId}/markdown`, `/api/documents/${documentId}/comments`,
    `/api/documents/${documentId}/proposals`, `/api/documents/${documentId}/audit`,
    "/api/connector/v1/access-requests", "/api/connector/v1/grants",
  ];
  return Promise.all(paths.map(async (path) => {
    const payload = (await request(apiUrl, "GET", path, undefined, humanToken)).payload;
    // A valid signed credential emits quick_link.used before capability dispatch.
    // Keep every mutation/audit event; exclude only these expected validation reads.
    if (ignoreLinkValidation && payload.audit) return { ...payload, audit: payload.audit.filter((entry) => entry.eventType !== "quick_link.used") };
    return payload;
  }));
}

async function verifyOwnerBoundary({ apiUrl, mcpUrl, pairingSecret, first }) {
  const humanToken = (await request(apiUrl, "POST", "/api/auth/demo-session")).payload.token;
  const owner = (await request(apiUrl, "GET", "/api/auth/me", undefined, humanToken)).payload.user;
  const firstOwner = (await request(apiUrl, "GET", "/api/auth/me", undefined, first.humanToken)).payload.user;
  assert.notEqual(owner.userId, firstOwner.userId);
  const workspace = (await request(apiUrl, "POST", "/api/workspaces", { name: "Other OAuth owner" }, humanToken)).payload;
  const document = (await request(apiUrl, "POST", "/api/documents", {
    workspaceId: workspace.workspaceId, title: "Other owner's private document", template: "prd",
  }, humanToken)).payload;
  assert.notEqual(workspace.workspaceId, first.workspaceId);
  const accessToken = await authorizeOAuth({ apiUrl, mcpUrl, workspaceId: workspace.workspaceId, humanToken });
  const client = await connect(mcpUrl, accessToken, "other-owner-session");
  const identity = await call(client, "insync.agent.whoami");
  const profileId = identity.persona.agentProfileId;
  const connection = (await request(apiUrl, "GET", "/api/connector/v1/connections", undefined, humanToken)).payload.connections[0];
  assert.notEqual(connection.connectionId, first.connectionId);
  assert.notEqual(profileId, first.profileId);
  assert.deepEqual((await call(client, "insync.documents.list")).documents, []);
  const requestedScopes = ["documents:read", "documents:comment", "documents:propose_edit"];
  const accessRequest = (await call(client, "insync.documents.request_access", {
    documentId: document.documentId, requestedScopes,
  })).accessRequest;
  const grant = (await request(apiUrl, "POST", `/api/connector/v1/access-requests/${accessRequest.requestId}/approve`, {
    scopes: requestedScopes,
  }, humanToken)).payload.grant;
  const contextId = (await call(client, "insync.documents.connect", { documentId: document.documentId })).context.contextId;
  const second = { client, contextId, humanToken, accessToken, documentId: document.documentId,
    workspaceId: workspace.workspaceId, profileId, connectionId: connection.connectionId, grantId: grant.grantId };

  // Own-document positive controls establish that neither connection is simply broken.
  for (const actor of [first, second]) {
    const before = (await call(actor.client, "insync.documents.read_markdown", { contextId: actor.contextId })).document;
    const marker = `Owner boundary positive ${randomBytes(4).toString("hex")}`;
    const comment = (await call(actor.client, "insync.documents.comment", { contextId: actor.contextId, body: marker })).comment;
    const proposal = (await call(actor.client, "insync.documents.propose_markdown_patch", {
      contextId: actor.contextId, nextMarkdown: `${before.markdown.trimEnd()}\n\n${marker}\n`,
    })).proposal;
    assert.ok(comment.commentId && proposal.proposalId);
    const after = (await call(actor.client, "insync.documents.read_markdown", { contextId: actor.contextId })).document;
    assert.equal(after.markdownHash, before.markdownHash, "proposing never mutates canonical content");
    const audit = (await request(apiUrl, "GET", `/api/documents/${actor.documentId}/audit`, undefined, actor.humanToken)).payload.audit;
    for (const event of [
      audit.find((entry) => entry.eventType === "comment.created" && entry.payload?.commentId === comment.commentId),
      audit.find((entry) => entry.eventType === "block.proposed" && entry.payload?.proposalId === proposal.proposalId),
    ]) {
      assert.equal(event?.actor?.actorType, "agent");
      assert.equal(event.actor.connectionId, actor.connectionId);
      assert.equal(event.actor.agentProfileId, actor.profileId);
      assert.equal(event.actor.integrationType, "connector");
      assert.ok(event.actor.personaName);
    }
  }
  checkpoint("two distinct owners and OAuth personas have approved grants and attributed own-document controls");

  // Include connector records to prove denied requests create no hidden context or audit.
  const connectorRecords = async () => JSON.parse(await readFile(join(scratch, "metadata.json"), "utf8")).connector_records;
  const recordsBefore = await connectorRecords();
  for (const actor of [first, second]) {
    const grantAudit = Object.values(recordsBefore).find((record) =>
      record.eventType === "connector.access_approved" && record.grantId === actor.grantId);
    assert.equal(grantAudit?.actorType, "human");
    assert.equal(grantAudit.actorId, actor === first ? firstOwner.userId : owner.userId);
    assert.equal(grantAudit.connectionId, actor.connectionId);
    assert.equal(grantAudit.agentProfileId, actor.profileId);
  }
  const before = await Promise.all([first, second].map((actor) => documentEffects(apiUrl, actor.documentId, actor.humanToken)));
  for (const [actor, target] of [[first, second], [second, first]]) {
    const listed = (await call(actor.client, "insync.documents.list")).documents;
    assert.deepEqual(listed.map((entry) => entry.documentId), [actor.documentId]);
    assert.ok(!JSON.stringify(listed).includes(target.documentId));
    for (const documentId of [target.documentId, `missing-${randomBytes(8).toString("hex")}`]) {
      await expectConnectorError(actor.client, "insync.documents.connect", { documentId }, 404, "document_not_found");
      await expectConnectorError(actor.client, "insync.documents.request_access", { documentId, requestedScopes }, 404, "document_not_found");
      for (const path of [`/api/connector/v1/documents/${documentId}/connect`, "/api/connector/v1/access-requests"]) {
        const response = await fetch(`${apiUrl}${path}`, {
          method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${actor.accessToken}`,
            "x-insync-service-token": pairingSecret, "x-insync-mcp-session-id": sessionIds.get(actor.client) },
          body: JSON.stringify({ documentId, requestedScopes }), signal: AbortSignal.timeout(10_000),
        });
        assert.equal(response.status, 404);
        assert.deepEqual(await response.json(), { error: "document_not_found" });
      }
    }
    // A known document ID must not work in place of a context; replaying an actual
    // context from the other connection must have the same not-found response.
    for (const contextId of [target.contextId, target.documentId]) {
      await expectConnectorError(actor.client, "insync.documents.read_markdown", { contextId }, 404, "document_context_not_found");
      await expectConnectorError(actor.client, "insync.documents.comment", { contextId, body: "Forbidden cross-owner comment" }, 404, "document_context_not_found");
      await expectConnectorError(actor.client, "insync.documents.propose_markdown_patch", {
        contextId, nextMarkdown: "# Forbidden cross-owner proposal\n",
      }, 404, "document_context_not_found");
    }
  }
  assert.deepEqual(await Promise.all([first, second].map((actor) => documentEffects(apiUrl, actor.documentId, actor.humanToken))), before);
  assert.deepEqual(await connectorRecords(), recordsBefore);
  checkpoint("bidirectional owner isolation hides foreign IDs and denies context replay without side effects");
  return second;
}

async function verifyQuickLinkWrites({ apiUrl, mcpUrl, first, second }) {
  const linkPath = `/api/documents/${second.documentId}/agent-link`;
  async function createClient(capability) {
    const link = (await request(apiUrl, "POST", linkPath, { capability }, second.humanToken)).payload;
    assert.ok(link.token.secret, "new quick link returns a signed bearer secret");
    const client = new Client({ name: "Boundary quick-link agent", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${mcpUrl}/mcp/doc/${second.documentId}?token=${encodeURIComponent(link.token.secret)}`));
    await client.connect(transport);
    clients.push(client);
    return { client, secret: link.token.secret };
  }
  const proposalOnly = await createClient("propose_edit");
  assert.ok(!(await proposalOnly.client.listTools()).tools.some((tool) => tool.name === "insync.document.edit_block"));
  const target = (await call(proposalOnly.client, "insync.document.read_blocks")).blocks.find((block) => block.blockId && block.markdown);
  assert.ok(target?.fingerprint);
  const write = { blockId: target.blockId, expectedFingerprint: target.fingerprint, nextMarkdown: "# Quick-link versioned direct edit" };
  const beforeDenial = await documentEffects(apiUrl, second.documentId, second.humanToken, true);
  await expectToolError(proposalOnly.client, "insync.document.edit_block", "Unknown tool", write);
  const scopeDenied = await fetch(`${apiUrl}/api/documents/${second.documentId}/agent-blocks/by-id/${target.blockId}/edit`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer doclink:propose_edit:${second.documentId}:${proposalOnly.secret}` },
    body: JSON.stringify(write), signal: AbortSignal.timeout(10_000),
  });
  assert.equal(scopeDenied.status, 403);
  assert.deepEqual(await scopeDenied.json(), { error: "insufficient_scope" });
  assert.deepEqual(await documentEffects(apiUrl, second.documentId, second.humanToken, true), beforeDenial);

  const edit = await createClient("edit");
  assert.ok((await edit.client.listTools()).tools.some((tool) => tool.name === "insync.document.edit_block"));
  const result = await call(edit.client, "insync.document.edit_block", write);
  assert.equal(result.applyReport.status, "applied");
  const projection = (await call(second.client, "insync.documents.read_markdown", { contextId: second.contextId })).document;
  assert.ok(projection.markdown.includes(write.nextMarkdown));
  const audit = (await request(apiUrl, "GET", `/api/documents/${second.documentId}/audit`, undefined, second.humanToken)).payload.audit;
  const directWrites = audit.filter((entry) => entry.eventType === "mcp.direct_write");
  assert.equal(directWrites.length, 1);
  const event = directWrites[0];
  assert.equal(event.actor.actorType, "agent");
  assert.equal(event.actor.integrationType, "quick_link");
  assert.equal(event.actor.cap, "edit");
  assert.equal(event.actor.agentId, `doclink:edit:${second.documentId}`);
  for (const key of ["connectionId", "agentProfileId", "personaName"]) assert.equal(event.actor[key], null);
  assert.equal(event.payload.blockId, target.blockId);
  assert.equal(event.payload.expectedFingerprint, target.fingerprint);
  const beforeStale = await documentEffects(apiUrl, second.documentId, second.humanToken, true);
  assert.equal((await call(edit.client, "insync.document.edit_block", write)).error, "block_changed");
  assert.deepEqual(await documentEffects(apiUrl, second.documentId, second.humanToken, true), beforeStale);

  const foreignBefore = await documentEffects(apiUrl, first.documentId, first.humanToken);
  const replay = await fetch(`${mcpUrl}/mcp/doc/${first.documentId}/content?token=${encodeURIComponent(edit.secret)}`, { signal: AbortSignal.timeout(10_000) });
  assert.equal(replay.status, 403);
  assert.equal((await replay.json()).error, "quick_link_forbidden");
  const forbiddenWrite = await fetch(`${apiUrl}/api/documents/${first.documentId}/agent-blocks/by-id/${target.blockId}/edit`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer doclink:edit:${second.documentId}:${edit.secret}` },
    body: JSON.stringify(write), signal: AbortSignal.timeout(10_000),
  });
  assert.equal(forbiddenWrite.status, 403);
  assert.equal((await forbiddenWrite.json()).error, "forbidden");
  assert.deepEqual(await documentEffects(apiUrl, first.documentId, first.humanToken), foreignBefore);

  const currentTarget = (await call(edit.client, "insync.document.read_blocks")).blocks.find((block) => block.blockId === target.blockId);
  assert.ok(currentTarget?.fingerprint);
  await request(apiUrl, "DELETE", linkPath, undefined, second.humanToken);
  const beforeRevokedWrite = await documentEffects(apiUrl, second.documentId, second.humanToken, true);
  await assert.rejects(() => edit.client.callTool({ name: "insync.document.edit_block", arguments: {
    ...write, expectedFingerprint: currentTarget.fingerprint, nextMarkdown: "# Revoked write must fail",
  } }), (error) => {
    assert.equal(error.code, 400);
    assert.match(error.message, /"error":"quick_link_token_required"/);
    return true;
  });
  assert.deepEqual(await documentEffects(apiUrl, second.documentId, second.humanToken, true), beforeRevokedWrite);
  checkpoint("signed quick links enforce proposal-only, versioned edit, attribution, cross-document binding, and revocation");
  return projection;
}

async function main() {
  assert.ok(process.env.INSYNC_E2E_BROWSER_CRASH !== "1" || process.env.INSYNC_E2E_BROWSER === "1",
    "INSYNC_E2E_BROWSER_CRASH=1 requires INSYNC_E2E_BROWSER=1");
  await ensureSyncBinary();
  scratch = await mkdtemp(join(tmpdir(), "insync-oauth-mcp-e2e-"));
  const [apiPort, syncPort, mcpPort] = await Promise.all([freePort(), freePort(), freePort()]);
  assert.equal(new Set([apiPort, syncPort, mcpPort]).size, 3, "isolated service ports");
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  const syncUrl = `http://127.0.0.1:${syncPort}`;
  const mcpUrl = `http://127.0.0.1:${mcpPort}`;
  const webUrl = process.env.INSYNC_E2E_BROWSER === "1" ? `http://127.0.0.1:${await freePort()}` : null;
  const serviceSecret = randomBytes(24).toString("hex");
  const pairingSecret = randomBytes(24).toString("hex");
  // Explicitly override cloud settings: the harness starts only loopback services
  // and writes one throwaway JSON metadata store under the OS temp directory.
  const env = {
    ...process.env, NODE_ENV: "test", ENVIRONMENT: "local", AUTH_PROVIDER: "dev",
    INSYNC_ENABLE_DEV_AUTH: "false", INSYNC_ENABLE_DEMO_AUTH: "false",
    INSYNC_ENABLE_LEGACY_SYNC_MCP: "false", INSYNC_ALLOW_UNSIGNED_DOCLINKS: "false",
    INSYNC_METADATA_STORE: "local", INSYNC_METADATA_FILE: join(scratch, "metadata.json"),
    INTERNAL_SERVICE_TOKEN: serviceSecret, SYNC_SYSTEM_TOKEN: serviceSecret, MCP_PAIRING_SERVICE_TOKEN: pairingSecret,
    INSYNC_SYNC_SNAPSHOT_DIR: join(scratch, "canonical-checkpoints"),
    INSYNC_ALLOWED_ORIGINS: webUrl ?? "",
    API_URL: apiUrl, SYNC_URL: syncUrl, BASE_URL: apiUrl,
    MCP_URL: `${mcpUrl}/mcp`, WEB_URL: apiUrl, OAUTH_METADATA_URL: `${apiUrl}/.well-known/oauth-protected-resource`,
    BUCKET_NAME: "", TABLE_NAME: "", AWS_PROFILE: "", AWS_ACCESS_KEY_ID: "",
    AWS_SECRET_ACCESS_KEY: "", AWS_SESSION_TOKEN: "",
  };
  const api = start("api", "python3", ["apps/api/main.py"], { ...env, PORT: String(apiPort) });
  await ready(`${apiUrl}/health`, api, "api");
  const syncEnv = { ...env, PORT: String(syncPort) };
  const sync = start("sync", syncBinary, [], syncEnv);
  await ready(`${syncUrl}/health`, sync, "sync");
  const mcp = start("mcp", "node", [mcpBinary], { ...env, NODE_ENV: "local", PORT: String(mcpPort) });
  await ready(`${mcpUrl}/health`, mcp, "mcp");
  checkpoint("isolated API, sync, and MCP services started");
  const humanToken = (await request(apiUrl, "POST", "/api/auth/demo-session")).payload.token;
  assert.ok(humanToken?.startsWith("insync_demo_"));
  if (webUrl) {
    const { chromium } = await import("playwright");
    browser = await chromium.launch();
    const web = start("web", process.execPath, [
      "apps/web/node_modules/next/dist/bin/next", "dev", "apps/web",
      "--hostname", "127.0.0.1", "--port", new URL(webUrl).port,
    ], {
      ...env, NODE_ENV: "development", NEXT_PUBLIC_AUTH_PROVIDER: "dev",
      NEXT_PUBLIC_API_URL: apiUrl, NEXT_PUBLIC_SYNC_URL: syncUrl.replace("http:", "ws:"),
      NEXT_PUBLIC_MCP_URL: mcpUrl, NEXT_TELEMETRY_DISABLED: "1",
    });
    await ready(`${webUrl}/`, web, "web");
  }

  const workspace = (await request(apiUrl, "POST", "/api/workspaces", { name: "OAuth MCP Harness" }, humanToken)).payload;
  const workspaceId = workspace.workspaceId;
  assert.ok(workspaceId);
  const document = (await request(apiUrl, "POST", "/api/documents", {
    workspaceId, title: "Harness document", template: "prd",
  }, humanToken)).payload;
  const documentId = document.documentId;
  assert.ok(documentId);
  checkpoint("throwaway workspace and document created");

  const accessToken = await authorizeOAuth({ apiUrl, mcpUrl, workspaceId, humanToken });
  checkpoint("PKCE authorization, form-encoded exchange, refresh rotation, and replay rejection");

  const sessionA = await connect(mcpUrl, accessToken, "harness-session-a");
  const sessionB = await connect(mcpUrl, accessToken, "harness-session-b");
  const tools = (await sessionA.listTools()).tools.map((tool) => tool.name);
  for (const required of ["insync.agent.start_pairing", "insync.documents.list", "insync.documents.connect",
    "insync.documents.read_markdown", "insync.documents.propose_markdown_patch"]) {
    assert.ok(tools.includes(required), `${required} is available`);
  }
  assert.deepEqual((await call(sessionA, "insync.documents.list")).documents, []);
  assert.deepEqual((await call(sessionB, "insync.documents.list")).documents, []);
  assert.equal((await call(sessionB, "insync.documents.connect", { documentId })).status, "access_required");

  const connection = (await request(apiUrl, "GET", "/api/connector/v1/connections", undefined, humanToken))
    .payload.connections[0];
  assert.ok(connection?.connectionId);
  const profiles = (await request(apiUrl, "GET",
    `/api/connector/v1/profiles?connectionId=${encodeURIComponent(connection.connectionId)}`, undefined, humanToken))
    .payload.agentProfiles;
  assert.ok(profiles[0]?.agentProfileId);
  const profileId = profiles[0].agentProfileId;
  const identity = await call(sessionB, "insync.agent.whoami");
  assert.equal(identity.persona.agentProfileId, profileId);
  const pairingA = await call(sessionA, "insync.agent.start_pairing");
  assert.ok(pairingA.code && pairingA.pairing?.pairingId);
  await request(apiUrl, "POST", `/api/connector/v1/session-pairings/${pairingA.pairing.pairingId}/approve`, {
    code: pairingA.code, agentProfileId: profileId,
  }, humanToken);
  assert.equal((await call(sessionA, "insync.agent.check_pairing", { pairingId: pairingA.pairing.pairingId }))
    .pairing.status, "approved");
  assert.deepEqual((await call(sessionA, "insync.documents.list")).documents, []);
  assert.deepEqual((await call(sessionB, "insync.documents.list")).documents, []);
  checkpoint("OAuth resolves a default persona without pairing; optional pairing grants no document");

  const requestedScopes = ["documents:read", "documents:comment", "documents:propose_edit"];
  const accessRequest = (await call(sessionA, "insync.documents.request_access", {
    documentId, requestedScopes,
  })).accessRequest;
  assert.equal(accessRequest.status, "pending");
  const grant = (await request(apiUrl, "POST", `/api/connector/v1/access-requests/${accessRequest.requestId}/approve`, {
    scopes: requestedScopes,
  }, humanToken)).payload.grant;
  assert.ok(grant.grantId);
  const listed = (await call(sessionA, "insync.documents.list")).documents;
  assert.ok(listed.some((item) => item.documentId === documentId));
  const connectedA = await call(sessionA, "insync.documents.connect", {
    documentId, requestedScopes,
  });
  const contextA = connectedA.context?.contextId;
  assert.ok(contextA);
  const before = (await call(sessionA, "insync.documents.read_markdown", { contextId: contextA })).document;
  assert.ok(before.markdownHash);
  const forged = await fetch(`${apiUrl}/api/connector/v1/contexts/${contextA}/document`, {
    headers: {
      authorization: `Bearer ${accessToken}`,
      "x-insync-mcp-session-id": sessionIds.get(sessionA),
    },
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(forged.status, 401, "direct API caller cannot assert an MCP session with only the OAuth bearer");
  assert.equal((await forged.json()).error, "unauthorized_service");
  checkpoint("explicit document grant, connect, and canonical Markdown read");

  const pairingB = await call(sessionB, "insync.agent.start_pairing");
  await request(apiUrl, "POST", `/api/connector/v1/session-pairings/${pairingB.pairing.pairingId}/approve`, {
    code: pairingB.code, agentProfileId: profileId,
  }, humanToken);
  assert.equal((await call(sessionB, "insync.agent.check_pairing", { pairingId: pairingB.pairing.pairingId }))
    .pairing.status, "approved");
  let crossSessionReplayAccepted = false;
  try {
    await call(sessionB, "insync.documents.read_markdown", { contextId: contextA });
    crossSessionReplayAccepted = true;
  } catch (error) {
    assert.match(String(error), /document_context_session_mismatch/);
  }
  const contextB = (await call(sessionB, "insync.documents.connect", { documentId })).context.contextId;
  assert.notEqual(contextB, contextA);
  checkpoint("second session reuses persona and gets a distinct context");

  const marker = `Harness accepted ${randomBytes(4).toString("hex")}`;
  const comment = await call(sessionA, "insync.documents.comment", { contextId: contextA, body: marker });
  assert.equal(comment.comment.body, marker);
  const nextMarkdown = `${before.markdown.trimEnd()}\n\n${marker}\n`;
  const proposed = await call(sessionA, "insync.documents.propose_markdown_patch", { contextId: contextA, nextMarkdown });
  const proposalId = proposed.proposal?.proposalId;
  assert.ok(proposalId);
  const accepted = (await request(apiUrl, "POST",
    `/api/documents/${documentId}/proposals/${proposalId}/accept`, {}, humanToken)).payload;
  assert.equal(accepted.proposal.status, "accepted");
  assert.equal(accepted.applyReport.status, "applied");
  const after = (await call(sessionB, "insync.documents.read_markdown", { contextId: contextB })).document;
  assert.ok(after.markdown.includes(marker));
  assert.notEqual(after.markdownHash, before.markdownHash);
  const audit = (await request(apiUrl, "GET", `/api/documents/${documentId}/audit`, undefined, humanToken)).payload.audit;
  const commentAudit = audit.find((entry) => entry.eventType === "comment.created" && entry.payload?.commentId === comment.comment.commentId);
  const proposedAudit = audit.find((entry) => entry.eventType === "block.proposed" && entry.payload?.proposalId === proposalId);
  const acceptedAudit = audit.find((entry) => entry.eventType === "block.proposal.accepted" && entry.payload?.proposalId === proposalId);
  assert.equal(commentAudit?.actor?.actorType, "agent");
  assert.equal(commentAudit?.actor?.agentProfileId, profileId);
  assert.equal(proposedAudit?.actor?.actorType, "agent");
  assert.equal(proposedAudit.actor.connectionId, connection.connectionId);
  assert.equal(proposedAudit.actor.agentProfileId, profileId);
  assert.equal(acceptedAudit?.actor?.actorType, "human");
  const acceptingOwner = (await request(apiUrl, "GET", "/api/auth/me", undefined, humanToken)).payload.user;
  assert.equal(acceptedAudit.actor.userId, acceptingOwner.userId);
  assert.equal(acceptedAudit.payload.proposerActor.connectionId, connection.connectionId);
  assert.equal(acceptedAudit.payload.proposerActor.agentProfileId, profileId);
  assert.equal(acceptedAudit.diffDetail, "complete");
  assert.ok(acceptedAudit.diff.some((part) => part.operation === "insert" && part.value.includes(marker)));
  checkpoint("agent proposal, human acceptance, second-session reread, and distinct audit actors");
  assert.equal(crossSessionReplayAccepted, false,
    "P0: session B replayed session A's context ID with the same OAuth bearer and persona");

  const boundaryFirst = { client: sessionA, contextId: contextA, humanToken, accessToken, documentId, workspaceId,
    connectionId: connection.connectionId, profileId, grantId: grant.grantId };
  const boundarySecond = await verifyOwnerBoundary({ apiUrl, mcpUrl, pairingSecret, first: boundaryFirst });
  const secondProjection = await verifyQuickLinkWrites({ apiUrl, mcpUrl, first: boundaryFirst, second: boundarySecond });

  // Kill without a shutdown flush and reread before any browser can repopulate the room.
  await stop(sync, "SIGKILL");
  const restartedSync = start("restarted sync", syncBinary, [], syncEnv);
  await ready(`${syncUrl}/health`, restartedSync, "restarted sync");
  const recovered = (await call(sessionB, "insync.documents.read_markdown", { contextId: contextB })).document;
  assert.equal(recovered.markdown, after.markdown);
  assert.equal(recovered.markdownHash, after.markdownHash);
  checkpoint("canonical Markdown and hash survive an abrupt sync restart");

  if (webUrl) {
    const owner = (await request(apiUrl, "GET", "/api/auth/me", undefined, humanToken)).payload.user;
    const editorToken = (await request(apiUrl, "POST", "/api/auth/demo-session")).payload.token;
    const editorUser = (await request(apiUrl, "PATCH", "/api/auth/me", {
      displayName: "Offline reconnect editor",
    }, editorToken)).payload.user;
    assert.notEqual(editorUser.userId, owner.userId, "offline editor has a distinct authenticated identity");
    const collaborator = (await request(apiUrl, "POST", `/api/documents/${documentId}/collaborators`, {
      userId: editorUser.userId, displayName: editorUser.displayName, role: "editor",
    }, humanToken)).payload.collaborator;
    assert.equal(collaborator.role, "editor");
    const editorA = await openEditor(webUrl, apiUrl, syncUrl, documentId, humanToken, marker);
    const editorB = await openEditor(webUrl, apiUrl, syncUrl, documentId, editorToken, marker);
    const browserEdit = `Browser edit ${randomBytes(4).toString("hex")}`;
    await editorA.editor.getByText(marker, { exact: true }).click();
    await editorA.editor.press("End");
    await editorA.editor.press("Enter");
    await editorA.editor.pressSequentially(browserEdit);
    await editorB.editor.getByText(browserEdit, { exact: true }).waitFor({ timeout: 20_000 });
    const readProjection = async () => (await call(sessionA, "insync.documents.read_markdown", { contextId: contextA })).document;
    const readAudit = async () => (await request(apiUrl, "GET", `/api/documents/${documentId}/audit`, undefined, humanToken)).payload.audit;
    const browserProjection = await readProjection();
    assert.ok(browserProjection.markdown.includes(browserEdit));
    await eventually("online edit audit to settle before the offline baseline", async () =>
      (await readAudit()).find((entry) => entry.actorId === owner.userId && entry.status === "done"
        && entry.diff?.some((item) => item.operation === "insert" && item.value.includes(browserEdit))));
    const baselineAudit = await readAudit();
    const baselineIds = new Set(baselineAudit.map((entry) => entry.id ?? entry.eventId));
    assert.equal(baselineAudit.filter((entry) => entry.bucketId && entry.actorId === editorUser.userId).length, 0);

    const previousStep2Sent = await disconnectEditor(editorB);
    const offlineEdit = `Offline edit ${randomBytes(4).toString("hex")}`;
    await editorB.editor.getByText(browserEdit, { exact: true }).click();
    await editorB.editor.press("End");
    await editorB.editor.press("Enter");
    await editorB.editor.pressSequentially(offlineEdit);
    await editorB.editor.getByText(offlineEdit, { exact: true }).waitFor();
    assert.equal(await editorA.editor.getByText(offlineEdit, { exact: true }).count(), 0);
    assert.deepEqual(await readProjection(), browserProjection, "offline change has not reached canonical MCP projection");
    assert.deepEqual(await readAudit(), baselineAudit, "offline change has not reached the audit service");
    checkpoint("distinct permitted editor types offline while peer, MCP, and audit remain unchanged");

    const offlineUpdatesSent = await editorB.page.evaluate(() => window.__insyncE2eSync.updatesSent);
    await reconnectEditor(editorB, previousStep2Sent);
    await editorA.editor.getByText(offlineEdit, { exact: true }).waitFor({ timeout: 20_000 });
    const offlineProjection = await eventually("MCP projection to include the reconnected edit", async () => {
      const projection = await readProjection();
      return projection.markdown.includes(offlineEdit) && projection;
    });
    assert.equal(offlineProjection.markdown.split(offlineEdit).length - 1, 1);
    assert.equal(await editorA.editor.innerText(), await editorB.editor.innerText(), "browser peers converge");
    assert.equal(offlineProjection.markdown.trimEnd(), `${browserProjection.markdown.trimEnd()}\n\n${offlineEdit}`);
    const offlineAudit = await eventually("one offline editor audit row", async () =>
      (await readAudit()).find((entry) => entry.actorId === editorUser.userId && entry.status === "done"));
    const afterOfflineAudit = await readAudit();
    assert.deepEqual(afterOfflineAudit.filter((entry) => !baselineIds.has(entry.id ?? entry.eventId)), [offlineAudit],
      "reconnect creates exactly one audit event");
    assert.equal(offlineAudit.actorType, "human");
    assert.equal(offlineAudit.actor.actorType, "human");
    assert.equal(offlineAudit.actor.userId, editorUser.userId);
    assert.equal(offlineAudit.actor.displayName, editorUser.displayName);
    assert.equal(offlineAudit.name, editorUser.displayName);
    assert.equal(offlineAudit.bucketVersion, 1, "one changed reconnect Step 2 is audited once");
    assert.ok(offlineAudit.createdAt && offlineAudit.bucketId);
    assert.equal(offlineAudit.sessionId, offlineAudit.bucketId);
    assert.equal(await editorB.page.evaluate(() => window.__insyncE2eSync.updatesSent), offlineUpdatesSent,
      "offline text was uploaded via reconnect Step 2, with no normal Update frames");
    // The line diff replaces the former final unterminated line when a paragraph
    // is appended. Reconstruct using its indices rather than assuming insert-only.
    const reconstructedLines = browserProjection.markdown.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    for (const item of offlineAudit.diff.filter((item) => item.operation === "delete").sort((a, b) => b.oldIndex - a.oldIndex)) {
      assert.equal(reconstructedLines[item.oldIndex], item.value, "audit deletion matches the baseline line");
      reconstructedLines.splice(item.oldIndex, 1);
    }
    for (const item of offlineAudit.diff.filter((item) => item.operation === "insert").sort((a, b) => a.newIndex - b.newIndex)) {
      reconstructedLines.splice(item.newIndex, 0, item.value);
    }
    assert.equal(reconstructedLines.join(""), offlineProjection.markdown, "audit diff reconstructs the exact canonical change");
    const changedLine = offlineAudit.lineChanges.find((line) => line.operation === "insert" && line.text === offlineEdit);
    assert.ok(changedLine, "line attribution includes the offline insertion");
    assert.equal(changedLine.actorId, editorUser.userId);
    assert.equal(changedLine.actor.userId, editorUser.userId);
    assert.equal(changedLine.actor.actorType, "human");
    assert.equal(changedLine.eventId, offlineAudit.id);
    assert.equal(changedLine.bucketId, offlineAudit.bucketId);

    const noOpStep2Sent = await disconnectEditor(editorB);
    await reconnectEditor(editorB, noOpStep2Sent);
    // Observe beyond the production five-second debounce. Compare the complete
    // rows as well as the count: upserting a duplicate bucket must also fail.
    const duplicateDeadline = performance.now() + 6500;
    do {
      assert.deepEqual(await readAudit(), afterOfflineAudit, "no-op reconnect must not add or mutate audit rows");
      assert.deepEqual(await readProjection(), offlineProjection, "no-op reconnect preserves canonical state");
      await delay(200);
    } while (performance.now() < duplicateDeadline);
    checkpoint("authenticated reconnect converges through Step 2 with one attributed diff and no duplicate on idle reconnect");
    if (process.env.INSYNC_E2E_BROWSER_CRASH === "1") {
      const { chromium } = await import("playwright");
      const { verifyBrowserCrash } = await import("./e2e-browser-crash.mjs");
      await verifyBrowserCrash({ chromium, scratch, freePort, webUrl, apiUrl, syncUrl,
        documentId, token: editorToken, user: editorUser, peer: editorA,
        readProjection, readAudit, checkpoint });
    }
    const finalBrowserProjection = await readProjection();
    await Promise.all([editorA.context.close(), editorB.context.close()]);
    await stop(restartedSync, "SIGKILL");
    const browserRestart = start("sync after browser edit", syncBinary, [], syncEnv);
    await ready(`${syncUrl}/health`, browserRestart, "sync after browser edit");
    const afterBrowserRestart = (await call(sessionA, "insync.documents.read_markdown", { contextId: contextA })).document;
    assert.equal(afterBrowserRestart.markdownHash, finalBrowserProjection.markdownHash);
    checkpoint("two fresh browser contexts converge and browser edits survive another restart");
  }

  await verifySocketRevocation({
    apiUrl, syncUrl, documentId, humanToken, marker,
    readProjection: async () => (await call(sessionA, "insync.documents.read_markdown", { contextId: contextA })).document,
  });
  await request(apiUrl, "POST", `/api/connector/v1/grants/${grant.grantId}/revoke`, {}, humanToken);
  await expectToolError(sessionA, "insync.documents.read_markdown", "document_grant_revoked", { contextId: contextA });
  await expectToolError(sessionB, "insync.documents.comment", "document_grant_revoked", { contextId: contextB, body: marker });
  assert.deepEqual((await call(sessionA, "insync.documents.list")).documents, []);
  assert.deepEqual((await call(boundarySecond.client, "insync.documents.list")).documents.map((entry) => entry.documentId), [boundarySecond.documentId]);
  const survivingProjection = (await call(boundarySecond.client, "insync.documents.read_markdown", { contextId: boundarySecond.contextId })).document;
  assert.equal(survivingProjection.markdown, secondProjection.markdown);
  assert.equal(survivingProjection.markdownHash, secondProjection.markdownHash);
  checkpoint("grant revocation removes both same-owner sessions while the other owner's grant remains usable");
  console.log(JSON.stringify({ ok: true, workspaceId, documentId, proposalId }, null, 2));
}

async function cleanup() {
  await Promise.allSettled(clients.map((client) => client.close()));
  await browser?.close();
  await Promise.all(children.map((child) => stop(child)));
  if (scratch) await rm(scratch, { recursive: true, force: true });
}

try {
  await main();
} catch (error) {
  console.error(error);
  for (const [name, output] of logs) console.error(`[${name}] ${output}`);
  process.exitCode = 1;
} finally {
  await cleanup();
}
