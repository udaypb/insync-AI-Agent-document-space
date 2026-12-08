// Real-process crash/outage gate. Build target/debug/insync-sync first.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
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
let socket;
async function eventually(check, description, timeout = 20_000) {
  let last;
  try {
    await poll(description, async () => {
      try { await check(); return true; } catch (error) { last = error; return false; }
    }, timeout);
  } catch (error) {
    if (last) error.cause = last;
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
    stream.on("data", (bytes) => { log.text = (log.text + bytes.toString()).slice(-12_000); });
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

async function main() {
  scratch = await mkdtemp(join(tmpdir(), "insync-audit-recovery-"));
  const apiPort = await freePort();
  const syncPort = await freePort();
  assert.notEqual(apiPort, syncPort);
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  const syncUrl = `http://127.0.0.1:${syncPort}`;
  const secret = randomBytes(24).toString("hex");
  const env = {
    ...process.env, ENVIRONMENT: "local", AUTH_PROVIDER: "dev",
    INSYNC_ENABLE_DEV_AUTH: "false", INSYNC_ENABLE_DEMO_AUTH: "false",
    INSYNC_ENABLE_LEGACY_SYNC_MCP: "false", INSYNC_METADATA_STORE: "local",
    INSYNC_METADATA_FILE: join(scratch, "metadata.json"),
    INTERNAL_SERVICE_TOKEN: secret, SYNC_SYSTEM_TOKEN: secret,
    INSYNC_SYNC_SNAPSHOT_DIR: join(scratch, "checkpoints"),
    API_URL: apiUrl, SYNC_URL: syncUrl, BUCKET_NAME: "", TABLE_NAME: "",
    AWS_PROFILE: "", AWS_ACCESS_KEY_ID: "", AWS_SECRET_ACCESS_KEY: "", AWS_SESSION_TOKEN: "",
  };
  const startApi = () => start("api", "python3", ["apps/api/main.py"], { ...env, PORT: String(apiPort) });
  const startSync = () => start("sync", process.env.INSYNC_E2E_SYNC_BINARY ?? join(root, "target/debug/insync-sync"), [], { ...env, PORT: String(syncPort) });
  let api = startApi();
  await ready(apiUrl, api);
  let sync = startSync();
  await ready(syncUrl, sync);
  async function request(method, path, body, token) {
    const response = await fetch(`${apiUrl}${path}`, {
      method, signal: AbortSignal.timeout(3000), headers: {
        "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}),
      }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const payload = await response.json();
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(payload)}`);
    return payload;
  }
  const { token } = await request("POST", "/api/auth/demo-session");
  const user = (await request("PATCH", "/api/auth/me", { displayName: "Crash recovery editor" }, token)).user;
  const { workspaceId } = await request("POST", "/api/workspaces", { name: "Audit recovery gate" }, token);
  const { documentId } = await request("POST", "/api/documents", { workspaceId, title: "Crash recovery gate" }, token);
  const readProjection = async () => {
    const response = await fetch(`${syncUrl}/documents/${documentId}/markdown`, {
      headers: { "x-insync-service-token": secret }, signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const readAudits = async () => (await request("GET", `/api/documents/${documentId}/audit`, undefined, token)).audit;
  const before = await readProjection();
  const document = new Y.Doc();
  let received = false;
  socket = new WebSocket(`${syncUrl.replace("http:", "ws:")}/ws/insync-doc-${documentId}`);
  socket.on("message", (bytes) => {
    const decoded = decodeFrame(bytes);
    if (decoded.type === 1 || decoded.type === 2) {
      Y.applyUpdate(document, decoded.payload);
      received = true;
    }
  });
  await new Promise((yes, no) => { socket.once("open", yes); socket.once("error", no); });
  socket.send(JSON.stringify({ type: "auth", token, userId: "spoofed-user", editorInstanceId: "crash-gate-page" }));
  await eventually(() => assert.equal(received, true), "authenticated initial document");
  const marker = `Committed before crash ${randomBytes(6).toString("hex")}`;
  const vector = Y.encodeStateVector(document);
  paragraph(document.getXmlFragment("default"), marker);
  const editedAt = performance.now();
  socket.send(frame(2, Y.encodeStateAsUpdate(document, vector)));
  let committed;
  await eventually(async () => {
    committed = await readProjection();
    assert.ok(committed.markdown.includes(marker));
  }, "canonical visibility before crash");
  await stop(sync);
  socket.terminate();
  assert.ok(performance.now() - editedAt < 4500, "SIGKILL occurs before five-second audit debounce");
  assert.equal((await readAudits()).filter((event) => event.bucketId).length, 0);
  console.log("ok - authenticated update durably visible, killed before audit debounce");

  await stop(api);
  sync = startSync();
  await ready(syncUrl, sync);
  // Exhaust a delivery attempt while API is down; pending records must survive.
  await delay(1500);
  api = startApi();
  await ready(apiUrl, api);
  let edit;
  await eventually(async () => {
    const edits = (await readAudits()).filter((event) => event.bucketId);
    assert.equal(edits.length, 1);
    [edit] = edits;
    assert.equal(edit.status, "done");
  }, "startup replays audit after API recovery without any document reopen", 20_000);
  assert.equal(edit.sessionId, edit.bucketId);
  assert.equal(edit.actorType, "human");
  assert.equal(edit.actorId, user.userId);
  assert.equal(edit.actor.userId, user.userId);
  assert.equal(edit.actor.displayName, user.displayName);
  assert.equal(edit.bucketVersion, 1);
  let rebuilt = before.markdown;
  const ordered = [...edit.diff].sort((a, b) => b.oldIndex - a.oldIndex || (a.operation === "delete" ? -1 : 1));
  for (const part of ordered) {
    if (part.operation === "delete") {
      assert.equal(rebuilt.slice(part.oldIndex, part.oldIndex + part.value.length), part.value);
      rebuilt = rebuilt.slice(0, part.oldIndex) + rebuilt.slice(part.oldIndex + part.value.length);
    } else {
      assert.equal(part.operation, "insert");
      rebuilt = rebuilt.slice(0, part.oldIndex) + part.value + rebuilt.slice(part.oldIndex);
    }
  }
  assert.equal(rebuilt, committed.markdown);
  const recovered = await readProjection();
  assert.equal(recovered.markdown, committed.markdown);
  assert.equal(recovered.markdownHash, committed.markdownHash);
  console.log("ok - startup audit replay survives API outage with exact actor, version and diff");
  for (const filename of await readdir(join(scratch, "checkpoints/canonical"))) {
    const bytes = await readFile(join(scratch, "checkpoints/canonical", filename));
    assert.equal(JSON.parse(bytes.subarray(40).toString()).room_id, `insync-doc-${documentId}`);
    assert.equal(bytes.includes(Buffer.from(token)), false, "browser credential absent from checkpoint");
    assert.equal(bytes.includes(Buffer.from(secret)), false, "service credential absent from checkpoint");
  }
  await stop(sync);
  sync = startSync();
  await ready(syncUrl, sync);
  await delay(6500);
  const edits = (await readAudits()).filter((event) => event.bucketId);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].id, edit.id);
  assert.equal(edits[0].bucketVersion, 1);
  assert.deepEqual(edits[0].diff, edit.diff);
  console.log("ok - repeated abrupt restart preserves one audit and checkpoints omit credentials");
}
try {
  await main();
} catch (error) {
  for (const log of logs) console.error(`${log.name}:\n${log.text}`);
  throw error;
} finally {
  socket?.terminate();
  await Promise.all(children.map(stop));
  if (scratch) await rm(scratch, { recursive: true, force: true });
}
