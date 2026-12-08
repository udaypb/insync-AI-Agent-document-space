// Real signed quick-link expiry/rotation gate. Build target/debug/insync-sync first.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "../apps/benchmark/node_modules/ws/wrapper.mjs";
import * as Y from "../apps/benchmark/node_modules/yjs/dist/yjs.mjs";
import { decodeFrame, frame, paragraph } from "../apps/benchmark/protocol.js";
import { eventually as poll } from "./e2e-utils.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const children = [];
const logs = [];
let scratch;
const sockets = [];
let lastServerDate;
async function eventually(check, description, timeout = 120_000) {
  let last;
  const wallStart = Date.now(), monotonicStart = performance.now();
  try {
    await poll(description, async () => {
      try { await check(); return true; } catch (error) { last = error; return false; }
    }, timeout);
  } catch (error) {
    if (last) error.cause = last;
    console.error(JSON.stringify({ check: description, wallElapsedMs: Date.now() - wallStart,
      monotonicElapsedMs: Math.round(performance.now() - monotonicStart), lastServerDate }));
    throw error;
  }
}
async function freePort() {
  const server = createServer();
  await new Promise((yes, no) => server.listen(0, "127.0.0.1", yes).once("error", no));
  const port = server.address().port;
  await new Promise((yes) => server.close(yes));
  return port;
}
function start(name, command, args, env) {
  const child = spawn(command, args, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const log = { name, text: "" };
  logs.push(log);
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (bytes) => {
      // Keep mutation/error diagnostics instead of thousands of successful polls.
      const useful = bytes.toString().split("\n").filter(line =>
        !(/GET .*\/(?:audit|validate-token).*HTTP\/1\.1" 200/.test(line))).join("\n");
      log.text = (log.text + useful).slice(-12_000);
    });
  }
  return child;
}
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((yes) => { child.once("exit", yes); child.kill("SIGKILL"); });
}
async function ready(url, child) {
  await eventually(async () => {
    assert.equal(child.exitCode, null, "service stays alive");
    assert.equal((await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) })).status, 200);
  }, "service readiness", 20_000);
}
function assertAuditDiff(event, before, after) {
  const lines = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  for (const item of event.diff.filter(item => item.operation === "delete").sort((a, b) => b.oldIndex - a.oldIndex)) {
    assert.equal(lines[item.oldIndex], item.value, "audit deletion matches its canonical baseline");
    lines.splice(item.oldIndex, 1);
  }
  for (const item of event.diff.filter(item => item.operation === "insert").sort((a, b) => a.newIndex - b.newIndex)) {
    lines.splice(item.newIndex, 0, item.value);
  }
  assert.equal(lines.join(""), after, "audit diff reconstructs the exact canonical projection");
}

async function main() {
  scratch = await mkdtemp(join(tmpdir(), "insync-sync-expiry-"));
  const apiPort = await freePort(), syncPort = await freePort();
  assert.notEqual(apiPort, syncPort);
  const apiUrl = `http://127.0.0.1:${apiPort}`, syncUrl = `http://127.0.0.1:${syncPort}`;
  const secret = randomBytes(24).toString("hex");
  const env = {
    ...process.env, ENVIRONMENT: "local", AUTH_PROVIDER: "dev",
    INSYNC_ENABLE_DEV_AUTH: "false", INSYNC_ENABLE_DEMO_AUTH: "false",
    INSYNC_ENABLE_LEGACY_SYNC_MCP: "false", INSYNC_ALLOW_UNSIGNED_DOCLINKS: "false",
    INSYNC_METADATA_STORE: "local", INSYNC_METADATA_FILE: join(scratch, "metadata.json"),
    INTERNAL_SERVICE_TOKEN: secret, SYNC_SYSTEM_TOKEN: secret,
    INSYNC_SYNC_SNAPSHOT_DIR: join(scratch, "checkpoints"),
    API_URL: apiUrl, SYNC_URL: syncUrl, BUCKET_NAME: "", TABLE_NAME: "",
    AWS_PROFILE: "", AWS_ACCESS_KEY_ID: "", AWS_SECRET_ACCESS_KEY: "", AWS_SESSION_TOKEN: "",
  };
  const api = start("api", "python3", ["apps/api/main.py"], { ...env, PORT: String(apiPort) });
  const sync = start("sync", process.env.INSYNC_E2E_SYNC_BINARY ?? join(root, "target/debug/insync-sync"), [], { ...env, PORT: String(syncPort) });
  await Promise.all([ready(apiUrl, api), ready(syncUrl, sync)]);
  async function request(method, path, body, token, expected = 200) {
    const response = await fetch(`${apiUrl}${path}`, {
      method, signal: AbortSignal.timeout(3000), headers: {
        "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}),
      }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    lastServerDate = response.headers.get("date");
    const payload = await response.json();
    assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(payload)}`);
    return payload;
  }
  const { token } = await request("POST", "/api/auth/demo-session", undefined, undefined, 201);
  const owner = (await request("PATCH", "/api/auth/me", { displayName: "Expiry gate owner" }, token)).user;
  const { workspaceId } = await request("POST", "/api/workspaces", { name: "Expiry gate" }, token, 201);
  const { documentId } = await request("POST", "/api/documents", { workspaceId, title: "Expiry gate" }, token, 201);
  const readProjection = async (target = documentId) => {
    const response = await fetch(`${syncUrl}/documents/${target}/markdown`, {
      headers: { "x-insync-service-token": secret }, signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const readAudits = async (target = documentId) => (await request("GET", `/api/documents/${target}/audit`, undefined, token)).audit;
  async function connect(bearer, pageId, doc = new Y.Doc(), target = documentId, replay = false) {
    const ws = new WebSocket(`${syncUrl.replace("http:", "ws:")}/ws/insync-doc-${target}`);
    sockets.push(ws);
    const state = { ws, doc, frames: 0, step1: false, closed: false, pageId };
    ws.on("close", () => { state.closed = true; });
    ws.on("message", bytes => {
      const decoded = decodeFrame(bytes);
      state.frames++;
      if (decoded.type === 1 || decoded.type === 2) Y.applyUpdate(doc, decoded.payload);
      if (decoded.type === 0) {
        state.step1 = true;
        if (replay) ws.send(frame(1, Y.encodeStateAsUpdate(doc, decoded.payload)));
      }
    });
    await new Promise((yes, no) => { ws.once("open", yes); ws.once("error", no); });
    ws.send(JSON.stringify({ type: "auth", token: bearer, editorInstanceId: pageId }));
    return state;
  }
  const waitReady = state => eventually(() => assert.equal(state.step1, true), "authenticated snapshot and Step1");
  function insert(state, marker) {
    const vector = Y.encodeStateVector(state.doc);
    paragraph(state.doc.getXmlFragment("default"), marker);
    state.ws.send(frame(2, Y.encodeStateAsUpdate(state.doc, vector)));
  }
  const peer = await connect(token, "expiry-owner");
  await waitReady(peer);
  const initialProjection = await readProjection();
  const { documentId: foreignId } = await request("POST", "/api/documents", {
    workspaceId, title: "Protected foreign document",
  }, token, 201);
  const foreignOwner = await connect(token, "foreign-owner", new Y.Doc(), foreignId);
  await waitReady(foreignOwner);
  const foreignMarker = `Private foreign content ${randomBytes(5).toString("hex")}`;
  insert(foreignOwner, foreignMarker);
  await eventually(async () => {
    assert.ok((await readProjection(foreignId)).markdown.includes(foreignMarker));
    const edits = (await readAudits(foreignId)).filter(event => event.bucketId);
    assert.equal(edits.length, 1);
    assert.equal(edits[0].status, "done");
  }, "protected foreign document seeded and audited");
  const foreignProjection = await readProjection(foreignId), foreignAudits = await readAudits(foreignId);
  // Base expiry on the real API's clock, not a potentially skewed Node host clock.
  // HTTP Date has second precision; the actual server validates expiry below.
  const clockResponse = await fetch(`${apiUrl}/health`, { signal: AbortSignal.timeout(3000) });
  assert.equal(clockResponse.status, 200);
  const serverNow = Date.parse(clockResponse.headers.get("date"));
  assert.ok(Number.isFinite(serverNow), "API supplies a valid server Date header");
  // A real server-issued signed credential; no clock mocks or metadata rewrites.
  const link = await request("POST", `/api/documents/${documentId}/agent-link`, {
    capability: "edit", expiresAt: new Date(serverNow + 12000).toISOString(),
  }, token, 201);
  const bearer = `doclink:edit:${documentId}:${link.token.secret}`;
  const reader = await connect(bearer, "expiry-reader");
  const writer = await connect(bearer, "expiry-writer");
  await Promise.all([waitReady(reader), waitReady(writer)]);
  const beforeMarker = `Before expiry ${randomBytes(5).toString("hex")}`;
  insert(writer, beforeMarker);
  await eventually(async () => assert.ok((await readProjection()).markdown.includes(beforeMarker)), "pre-expiry authorized write");
  await eventually(async () => {
    const response = await fetch(`${apiUrl}/internal/validate-token?documentId=${documentId}`, {
      headers: { authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(3000),
    });
    lastServerDate = response.headers.get("date");
    if (response.status === 200) throw Error("credential still valid");
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, "token_expired");
  }, "actual API credential expiry");
  console.log("ok - real signed credential authenticated and committed before confirmed expiry");
  const beforeDenied = await readProjection();
  const writerFrameCount = writer.frames;
  const queuedMarker = `Queued after expiry ${randomBytes(5).toString("hex")}`;
  insert(writer, queuedMarker);
  await eventually(() => assert.equal(writer.closed, true), "expired inbound writer closes");
  assert.equal(writer.frames, writerFrameCount, "expired writer receives no protected frame");
  assert.deepEqual(await readProjection(), beforeDenied, "expired write cannot change canonical projection/hash");
  const peerMarker = `Peer after expiry ${randomBytes(5).toString("hex")}`;
  const frameCount = reader.frames;
  insert(peer, peerMarker);
  await eventually(async () => assert.ok((await readProjection()).markdown.includes(peerMarker)), "owner peer edit commits");
  await eventually(() => assert.equal(reader.closed, true), "expired outbound reader closes");
  assert.equal(reader.frames, frameCount, "expired reader receives no peer frame");
  const rejected = await connect(bearer, "expiry-rejected-handshake");
  await eventually(() => assert.equal(rejected.closed, true), "expired fresh handshake closes");
  assert.equal(rejected.frames, 0, "expired handshake receives no protected state");
  await eventually(async () => {
    const edits = (await readAudits()).filter(event => event.bucketId);
    assert.equal(edits.length, 2, JSON.stringify(edits.map(event => ({
      actorId: event.actorId, actorType: event.actorType, bucketVersion: event.bucketVersion, status: event.status,
    }))));
    assert.deepEqual(new Set(edits.map(event => event.actorId)), new Set([`doclink:edit:${documentId}`, owner.userId]));
    assert.ok(edits.every(event => event.status === "done"));
    const agent = edits.find(event => event.actorType === "agent");
    assert.equal(agent.bucketVersion, 1);
    assertAuditDiff(agent, initialProjection.markdown, beforeDenied.markdown);
    assert.ok(!JSON.stringify(edits).includes(queuedMarker), "denied local edit has no audit entry");
    const human = edits.find(event => event.actorType === "human");
    assert.equal(human.actor.userId, owner.userId);
    assert.equal(human.actor.displayName, owner.displayName);
    assert.equal(human.bucketVersion, 1);
    assertAuditDiff(human, beforeDenied.markdown, (await readProjection()).markdown);
  }, "only authorized pre-expiry and owner audits finalize");
  const preRotationEdits = (await readAudits()).filter(event => event.bucketId);
  const originalAgent = preRotationEdits.find(event => event.actorType === "agent");
  const originalHuman = preRotationEdits.find(event => event.actorType === "human");
  console.log("ok - expired inbound/outbound/handshake denied without canonical or edit-audit mutation");
  const rotated = await request("POST", `/api/documents/${documentId}/agent-link/rotate`, {}, token);
  const freshBearer = `doclink:edit:${documentId}:${rotated.token.secret}`;
  assert.notEqual(freshBearer, bearer);
  const foreign = await connect(freshBearer, "expiry-foreign", new Y.Doc(), foreignId);
  await eventually(() => assert.equal(foreign.closed, true), "fresh credential remains document scoped");
  assert.equal(foreign.frames, 0);
  assert.deepEqual(await readProjection(foreignId), foreignProjection);
  assert.deepEqual(await readAudits(foreignId), foreignAudits);
  const renewed = await connect(freshBearer, "expiry-writer", writer.doc, documentId, true);
  await waitReady(renewed);
  await eventually(async () => {
    const projection = await readProjection();
    for (const marker of [beforeMarker, queuedMarker, peerMarker]) assert.equal(projection.markdown.split(marker).length - 1, 1);
    assert.equal(peer.doc.getXmlFragment("default").toString(), renewed.doc.getXmlFragment("default").toString());
  }, "fresh Step2 replay converges retained local and peer edits exactly once");
  await eventually(async () => {
    const edits = (await readAudits()).filter(event => event.bucketId);
    assert.equal(edits.length, 2);
    const agent = edits.find(event => event.actorType === "agent");
    assert.equal(agent.bucketVersion, 2);
    assert.equal(agent.status, "done");
    assert.equal(agent.actorType, "agent");
    assert.equal(agent.actorId, `doclink:edit:${documentId}`);
    assert.equal(agent.actor.agentId, agent.actorId);
    assert.equal(agent.actor.agentType, "quick_link");
    assert.equal(agent.bucketId, originalAgent.bucketId, "renewal updates the same actor/page bucket");
    assert.equal(agent.sessionId, agent.bucketId);
    assertAuditDiff(agent, initialProjection.markdown, (await readProjection()).markdown);
    const queuedLine = agent.lineChanges.find(line => line.operation === "insert" && line.text === queuedMarker);
    assert.ok(queuedLine, "retained local edit enters audit only after authorized replay");
    assert.equal(queuedLine.actorId, agent.actorId);
    assert.equal(queuedLine.actor.agentId, agent.actorId);
    assert.deepEqual(edits.find(event => event.actorType === "human"), originalHuman,
      "agent replay does not rewrite the human peer audit");
  }, "renewed replay attributed once to quick-link agent, distinct from human owner");
  const stableProjection = await readProjection(), stableEdits = (await readAudits()).filter(event => event.bucketId);
  renewed.ws.terminate();
  const noop = await connect(freshBearer, "expiry-writer", writer.doc, documentId, true);
  await waitReady(noop);
  await delay(6500);
  assert.deepEqual(await readProjection(), stableProjection);
  assert.deepEqual((await readAudits()).filter(event => event.bucketId), stableEdits, "no-op reconnect adds no audit revision");
  assert.deepEqual(await readProjection(foreignId), foreignProjection);
  assert.deepEqual(await readAudits(foreignId), foreignAudits, "denied foreign handshake has no delayed side effects");
  console.log("ok - owner rotation restores scoped convergence and no-op reconnect creates no duplicate audit");
}
try {
  await main();
} catch (error) {
  if (scratch) {
    for (const file of await readdir(join(scratch, "checkpoints")).catch(() => [])) {
      if (!file.endsWith(".yjs-v1")) continue;
      try {
        const bytes = await readFile(join(scratch, "checkpoints", file));
        const checkpoint = JSON.parse(bytes.subarray(40).toString());
        console.error(JSON.stringify({ room: checkpoint.room_id, auditBuckets:
          Object.values(checkpoint.audit.edit_buckets).map(bucket => ({
            bucketId: bucket.bucket_id, actorId: bucket.actor_id,
            editorInstanceId: bucket.editor_instance_id, version: bucket.version,
            deliveredVersion: bucket.delivered_version, lastActivityAt: bucket.last_activity_at,
          })) }));
      } catch (diagnosticError) {
        console.error(`Checkpoint diagnostics unavailable: ${diagnosticError.message}`);
      }
    }
  }
  for (const log of logs) console.error(`${log.name}:\n${log.text}`);
  throw error;
} finally {
  for (const socket of sockets) socket.terminate();
  await Promise.all(children.map(stop));
  if (scratch) await rm(scratch, { recursive: true, force: true });
}
