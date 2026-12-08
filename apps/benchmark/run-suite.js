import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const exec = promisify(execFile);
const args = process.argv.slice(2);
const option = (name, fallback) => { const index = args.indexOf(`--${name}`); return index < 0 ? fallback : args[index + 1]; };
const repetitions = Number(option('repeat', 1));
if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 10) throw new Error('repeat must be in [1,10]');
const root = fileURLToPath(new URL('../../', import.meta.url));
const bind = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const api = createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url.startsWith('/internal/validate-token?documentId=benchmark-')) {
    const token = req.headers.authorization;
    if (!['Bearer benchmark-token', 'Bearer benchmark-viewer-token'].includes(token)) { res.writeHead(401).end('{}'); return; }
    const canWrite = token === 'Bearer benchmark-token';
    res.end(JSON.stringify({ userId: canWrite ? 'benchmark-editor' : 'benchmark-viewer', displayName: 'Local test identity', actorType: 'human', role: canWrite ? 'editor' : 'viewer', canWrite }));
  } else if (/^\/internal\/documents\/benchmark-.*\/edit-event$/.test(req.url) && req.method === 'POST') {
    // This fixture tests sync protocol behavior, not production API ACLs or audit persistence.
    req.resume(); res.end(JSON.stringify({ eventId: 'fixture-only' }));
  } else { res.writeHead(404).end('{}'); }
});
let sync, snapshotDir, logs = '';
const result = { schemaVersion: 1, fixture: 'real Rust sync; isolated local token-validation/audit API stub; no external services', cases: [], passed: false };
const hardDeadline = setTimeout(() => { sync?.kill('SIGKILL'); api.close(); console.error('Suite deadline exceeded'); process.exit(1); }, 180000);
try {
  await bind(api);
  const reservation = createTcpServer(); await bind(reservation);
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const env = { ...process.env, PORT: String(port), API_URL: `http://127.0.0.1:${api.address().port}`, INTERNAL_SERVICE_TOKEN: 'benchmark-service-token',
    BENCHMARK_TOKEN: 'benchmark-token', BENCHMARK_VIEWER_TOKEN: 'benchmark-viewer-token', BENCHMARK_SERVICE_TOKEN: 'benchmark-service-token', BENCHMARK_URL: `ws://127.0.0.1:${port}` };
  delete env.BUCKET_NAME;
  snapshotDir = await mkdtemp(resolve(tmpdir(), 'insync-benchmark-'));
  env.INSYNC_SYNC_SNAPSHOT_DIR = snapshotDir;
  sync = spawn(process.env.BENCHMARK_SYNC_BINARY || resolve(root, 'target/debug/insync-sync'), [], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  sync.on('error', error => { logs += error.message; });
  for (const stream of [sync.stdout, sync.stderr]) stream.on('data', chunk => { logs = (logs + chunk.toString()).slice(-8192); });
  let healthy = false;
  for (let i = 0; i < 100; i++) {
    try { healthy = (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(100) })).ok; } catch {}
    if (healthy) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (!healthy) throw new Error(`Sync startup failed: ${logs}`);
  let cases = [
    ['concurrent', 2, 10], ['concurrent', 4, 20], ['concurrent', 8, 30],
    ['collision', 4, 20], ['replay', 4, 20], ['reconnect', 4, 20],
    ['viewer-step2', 2, 1], ['viewer-update', 2, 1], ['unauthorized', 2, 1], ['malformed', 2, 1],
  ];
  const selected = option('scenario', null);
  if (selected) cases = cases.filter(([scenario]) => scenario === selected);
  if (!cases.length) throw new Error('No matching scenarios');
  if (cases.length * repetitions > 12) throw new Error('Suite is limited to 12 cases');
  cases = Array.from({ length: repetitions }, () => cases).flat();
  for (const [scenario, clients, edits] of cases) {
    const args = [resolve(root, 'apps/benchmark/index.js'), '--scenario', scenario, '--clients', String(clients), '--edits', String(edits), '--seed', '20261107', '--timeout-ms', '10000'];
    try {
      const { stdout } = await exec(process.execPath, args, { env, timeout: 12000, maxBuffer: 65536 });
      result.cases.push(JSON.parse(stdout.trim()));
    } catch (error) {
      try { result.cases.push(JSON.parse(error.stdout.trim())); }
      catch { result.cases.push({ scenario, clients, editsPerClient: edits, passed: false, error: error.message.slice(0, 300) }); }
    }
  }
  result.passedCases = result.cases.filter(c => c.passed).length;
  result.totalCases = result.cases.length;
  result.passPercent = result.passedCases / result.totalCases * 100;
  result.passed = result.passedCases === result.totalCases;
  // Expose only bounded diagnostic logs on failure; never credentials.
  if (!result.passed) result.serverLogTail = logs.slice(-4096);
} catch (error) { result.error = error.message.slice(0, 1000); }
finally {
  clearTimeout(hardDeadline);
  if (sync?.pid && sync.exitCode === null && sync.signalCode === null) {
    await new Promise(resolve => {
      sync.once('exit', resolve);
      sync.kill('SIGKILL');
    });
  }
  api.closeAllConnections(); api.close();
  if (snapshotDir) await rm(snapshotDir, { recursive: true, force: true });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.passed ? 0 : 1;
}
