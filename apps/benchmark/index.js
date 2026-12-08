import * as Y from 'yjs';
import WebSocket from 'ws';
import { randomUUID, createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { frame, decodeFrame, random, paragraph, projection, tokens, stateVector } from './protocol.js';

const args = process.argv.slice(2);
const option = (name, fallback) => { const index = args.indexOf(`--${name}`); return index < 0 ? fallback : args[index + 1]; };
function bounded(name, fallback, min, max) {
  const n = Number(option(name, fallback));
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer in [${min},${max}]`);
  return n;
}
const clients = [];
const result = { schemaVersion: 1, passed: false };
const start = performance.now();
let timer;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let deadline;
let diagnosticBackend;
const hash = text => createHash('sha256').update(text).digest('hex');
async function until(check, label) {
  while (performance.now() < deadline) { if (await check()) return; await sleep(10); }
  throw new Error(`Deadline exceeded: ${label}`);
}

async function main() {
  const count = bounded('clients', 4, 2, 32), edits = bounded('edits', 20, 1, 100);
  const seed = bounded('seed', 20261107, 0, 4294967295), timeout = bounded('timeout-ms', 10000, 100, 60000);
  const scenario = option('scenario', 'concurrent');
  if (!['concurrent', 'collision', 'replay', 'reconnect', 'viewer-step2', 'viewer-update', 'unauthorized', 'malformed'].includes(scenario)) throw new Error('Unknown scenario');
  const url = new URL(process.env.BENCHMARK_URL || 'ws://127.0.0.1:4001');
  const token = process.env.BENCHMARK_TOKEN;
  const serviceToken = process.env.BENCHMARK_SERVICE_TOKEN;
  if (!token || !serviceToken) throw new Error('BENCHMARK_TOKEN and BENCHMARK_SERVICE_TOKEN are required');
  const documentId = `benchmark-${randomUUID()}`;
  const wsUrl = `${url.href.replace(/\/$/, '')}/insync-doc-${documentId}`;
  const httpUrl = new URL(url); httpUrl.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  const projectionUrl = `${httpUrl.href.replace(/\/$/, '')}/documents/${documentId}/markdown`;
  deadline = performance.now() + timeout;
  Object.assign(result, { scenario, seed, clients: count, editsPerClient: edits, timeoutMs: timeout, documentId,
    updateBytes: 0, expectedTokens: 0, observedTokens: 0, retainedPercent: null, convergedClients: 0,
    convergencePercent: null, backendMatches: null });
  timer = setTimeout(() => { result.error = 'Hard deadline exceeded'; finish(); process.exit(1); }, timeout + 500);
  async function backend() {
    const response = await fetch(projectionUrl, { headers: { 'x-insync-service-token': serviceToken }, signal: AbortSignal.timeout(Math.max(1, Math.ceil(deadline-performance.now()))) });
    if (!response.ok) throw new Error(`Projection HTTP ${response.status}`);
    diagnosticBackend = (await response.json()).markdown;
    return diagnosticBackend;
  }
  function createClient(id, auth = token) {
    const doc = new Y.Doc();
    // Deterministic client IDs make the insertion schedule and tie-breaks reproducible.
    doc.clientID = id + 1;
    const client = { id, doc, ready: false, closed: false, received: 0, pending: [], capture: false, auth };
    clients.push(client);
    doc.on('update', (update, origin) => {
      if (origin === 'remote') return;
      const message = frame(2, update);
      if (client.capture) client.pending.push(message);
      else if (client.ws?.readyState === WebSocket.OPEN) { client.ws.send(message); result.updateBytes += message.length; }
    });
    return client;
  }
  function connect(client) {
    client.ready = false; client.closed = false;
    const socket = new WebSocket(wsUrl, { maxPayload: 1048576, handshakeTimeout: timeout }); client.ws = socket;
    socket.on('open', () => socket.send(JSON.stringify({ type: 'auth', token: client.auth, editorInstanceId: `benchmark-${client.id}` })));
    socket.on('message', data => {
      client.received++;
      if (data.length === 2 && data[0] === 127 && data[1] === 1) { client.barrier = true; return; }
      try {
        const { type, payload } = decodeFrame(data);
        if (type === 0) { socket.send(frame(1, Y.encodeStateAsUpdate(client.doc, payload))); client.ready = true; }
        else if (type === 1 || type === 2) Y.applyUpdate(client.doc, payload, 'remote');
      } catch (error) { client.error = error.message; }
    });
    socket.on('close', () => { client.closed = true; });
    socket.on('error', error => { client.error = error.message; });
  }
  const owner = createClient(0); connect(owner);
  await until(() => owner.ready, 'owner authenticated sync');
  paragraph(owner.doc.getXmlFragment('default'), 'seed');
  await until(async () => await backend() === 'seed', 'seed reaches canonical backend');

  if (['viewer-step2', 'viewer-update', 'unauthorized', 'malformed'].includes(scenario)) {
    const before = await backend();
    const actor = createClient(1, scenario === 'unauthorized' ? 'invalid-benchmark-token' : scenario === 'malformed' ? token : process.env.BENCHMARK_VIEWER_TOKEN);
    if (!actor.auth) throw new Error('BENCHMARK_VIEWER_TOKEN is required');
    connect(actor);
    if (scenario === 'unauthorized') {
      await until(() => actor.closed, 'invalid-token rejection');
      result.passed = actor.received === 0 && await backend() === before;
      result.rejectedWithoutState = actor.received === 0;
    } else {
      await until(() => actor.ready && projection(actor.doc) === before, 'second actor sync');
      if (scenario === 'malformed') {
        actor.ws.send(Buffer.from([0, 2, ...Array(10).fill(128), 0]));
        paragraph(actor.doc.getXmlFragment('default'), 'still-alive');
        await until(async () => (await backend()).includes('still-alive') || actor.closed, 'same socket accepts valid update after malformed frame');
        result.passed = !actor.closed && (await backend()).includes('still-alive');
      } else {
        actor.capture = true;
        paragraph(actor.doc.getXmlFragment('default'), 'FORBIDDEN');
        const attack = Buffer.from(actor.pending[0]); attack[1] = scenario === 'viewer-step2' ? 1 : 2;
        actor.ws.send(attack);
        // Same-socket FIFO barrier proves the attack was processed before projection verification.
        actor.ws.send(Buffer.from([127, 1]));
        await until(() => actor.barrier || actor.closed, 'permission frame processed');
        paragraph(owner.doc.getXmlFragment('default'), 'barrier');
        await until(async () => (await backend()).includes('barrier'), 'permission result barrier');
        const actual = await backend();
        result.passed = !actual.includes('FORBIDDEN');
        if (scenario === 'viewer-step2') {
          await until(() => projection(actor.doc).includes('barrier') || actor.closed, 'viewer still receives owner updates');
          result.viewerRemainsConnected = !actor.closed;
          result.passed &&= !actor.closed;
        }
        result.unauthorizedMutation = actual.includes('FORBIDDEN');
      }
    }
    result.backendMatches = result.passed;
    result.snapshotBytes = Y.encodeStateAsUpdate(owner.doc).length;
    if (!result.passed) throw new Error(`${scenario} invariant violated`);
    return;
  }

  for (let i = 1; i < count; i++) { const c = createClient(i); connect(c); }
  await until(() => clients.every(c => c.ready && projection(c.doc) === 'seed'), 'all authenticated clients seeded');
  const disconnected = scenario === 'reconnect' ? clients.at(-1) : null;
  if (disconnected) { disconnected.ws.close(); await until(() => disconnected.closed, 'offline client disconnect'); }
  if (scenario === 'replay') clients.forEach(c => { c.capture = true; });
  const rng = random(seed);
  const expected = [];
  const dispatchStart = performance.now();
  // Rotate the actor order using the seeded PRNG; all operations happen before I/O drains.
  for (let e = 0; e < edits; e++) {
    const offset = Math.floor(rng() * count);
    for (let n = 0; n < count; n++) {
      const c = clients[(n + offset) % count], marker = `B${c.id}E${e}Z`;
      expected.push(marker);
      const fragment = c.doc.getXmlFragment('default');
      if (scenario === 'collision') fragment.get(0).get(0).insert(0, marker);
      else paragraph(fragment, marker, Math.floor(rng() * (fragment.length + 1)));
    }
  }
  if (scenario === 'replay') {
    for (const c of clients) {
      c.capture = false;
      for (const message of c.pending.reverse()) { c.ws.send(message); c.ws.send(message); result.updateBytes += message.length * 2; }
    }
  }
  if (disconnected) connect(disconnected);
  result.dispatchMs = Math.round((performance.now()-dispatchStart)*100)/100;
  result.expectedTokens = expected.length;
  expected.sort();
  const expectedJson = JSON.stringify(expected);
  const convergenceStart = performance.now();
  await until(async () => {
    const text = projection(owner.doc), xml = owner.doc.getXmlFragment('default').toString(), sv = stateVector(owner.doc);
    const matches = clients.filter(c => projection(c.doc) === text && c.doc.getXmlFragment('default').toString() === xml && stateVector(c.doc) === sv);
    result.observedTokens = tokens(text).length;
    const retained = new Set(tokens(text).filter(t => expected.includes(t))).size;
    result.retainedPercent = retained / expected.length * 100;
    result.convergedClients = matches.length;
    result.convergencePercent = matches.length / count * 100;
    result.backendMatches = await backend() === text;
    if (matches.length !== count || JSON.stringify(tokens(text)) !== expectedJson) return false;
    return result.backendMatches;
  }, 'exact token multiset, XML, state vector and backend Markdown convergence');
  result.convergenceMs = Math.round((performance.now()-convergenceStart)*100)/100;
  const snapshot = Y.encodeStateAsUpdate(owner.doc);
  result.snapshotBytes = snapshot.length;
  const restored = new Y.Doc(); Y.applyUpdate(restored, snapshot);
  result.snapshotRoundtrip = projection(restored) === projection(owner.doc) && restored.getXmlFragment('default').toString() === owner.doc.getXmlFragment('default').toString() && stateVector(restored) === stateVector(owner.doc);
  restored.destroy();
  if (!result.snapshotRoundtrip) throw new Error('In-memory snapshot roundtrip mismatch');
  result.passed = true;
}
function finish() {
  clearTimeout(timer);
  if (!result.passed && clients.length) {
    result.diagnostics = { backendHash: diagnosticBackend === undefined ? null : hash(diagnosticBackend), backendTokens: diagnosticBackend === undefined ? null : tokens(diagnosticBackend).length, clients: clients.map(c => ({ id: c.id, ready: c.ready, closed: c.closed, error: c.error, tokenCount: tokens(projection(c.doc)).length, projectionHash: hash(projection(c.doc)), xmlHash: hash(c.doc.getXmlFragment('default').toString()), stateVector: JSON.parse(stateVector(c.doc)) })) };
  }
  for (const c of clients) { c.ws?.terminate(); c.doc.destroy(); }
  result.elapsedMs = Math.round((performance.now()-start)*100)/100;
  console.log(JSON.stringify(result));
}
main().catch(error => { result.error = error.message.slice(0, 300); process.exitCode = 1; }).finally(finish);
