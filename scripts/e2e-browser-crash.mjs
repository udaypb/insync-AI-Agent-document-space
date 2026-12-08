// Called by the isolated OAuth harness; never targets a running user browser.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import * as Y from '../apps/benchmark/node_modules/yjs/dist/yjs.mjs';
import { eventually } from './e2e-utils.mjs';

export async function verifyBrowserCrash({ chromium, scratch, freePort, webUrl, apiUrl, syncUrl,
  documentId, token, user, peer, readProjection, readAudit, checkpoint }) {
  const profile = join(scratch, 'crash-browser-profile');
  let child, connection;
  let blockSync = false;
  async function launch() {
    // Preserve origin storage while preventing Chromium from restoring a crashed tab
    // before CDP can install the sync gate on the newly opened page.
    await rm(join(profile, 'Default', 'Sessions'), {recursive:true, force:true});
    const port = await freePort();
    child = spawn(chromium.executablePath(), ['--headless', '--no-sandbox', '--no-first-run',
      '--disable-dev-shm-usage', '--disable-background-networking', '--remote-debugging-address=127.0.0.1',
      `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
    await eventually('owned Chromium debugging endpoint', async () => {
      assert.equal(child.exitCode, null, 'Chromium remains running');
      try { return (await fetch(`http://127.0.0.1:${port}/json/version`, {signal: AbortSignal.timeout(500)})).ok; }
      catch { return false; }
    });
    connection = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const context = connection.contexts()[0];
    assert.ok(context.pages().every(page => ['about:blank', 'chrome://newtab/'].includes(page.url())),
      'no restored document tab may execute before sync routing is installed');
    await context.route(`${webUrl}/api/auth/me`, async route => {
      await route.fulfill({ response: await route.fetch({ url: `${apiUrl}/api/auth/me` }) });
    });
    await context.routeWebSocket(`${syncUrl.replace('http:', 'ws:')}/**`, socket => {
      if (blockSync) socket.close();
      else socket.connectToServer();
    });
    await context.addInitScript(t => {
      localStorage.setItem('insync_auth_mode', 'demo');
      localStorage.setItem('insync_demo_session_token', t);
      const Native = window.WebSocket;
      window.__crashSockets = [];
      window.WebSocket = class extends Native {
        constructor(...args) { super(...args); window.__crashSockets.push(this); }
      };
    }, token);
    const page = await context.newPage();
    await page.goto(`${webUrl}/document/?id=${encodeURIComponent(documentId)}`);
    const editor = page.getByRole('region', {name: 'Rich Text editor'}).locator('.ProseMirror');
    return {context, page, editor};
  }
  async function kill() {
    const exited = once(child, 'exit');
    assert.equal(child.kill('SIGKILL'), true);
    const [code, signal] = await exited;
    assert.equal(code, null);
    assert.equal(signal, 'SIGKILL', 'actual owned browser process died without shutdown flush');
    await eventually('browser CDP disconnect', () => !connection.isConnected());
  }
  try {
    const baseline = await readProjection();
    const auditBefore = await readAudit();
    const first = await launch();
    await eventually('persistent browser initial convergence', async () =>
      (await first.editor.innerText()) === (await peer.editor.innerText()));
    blockSync = true;
    await first.context.setOffline(true);
    await first.page.evaluate(() => window.__crashSockets.forEach(s => s.close()));
    const marker = `Crash recovered ${randomBytes(8).toString('hex')}`;
    await first.editor.locator('p').last().click();
    await first.editor.press('End');
    await first.editor.press('Enter');
    await first.editor.pressSequentially(marker);
    await eventually('offline IndexedDB committed marker', async () => {
      const updates = await first.page.evaluate(name => new Promise((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction('updates', 'readonly');
          const values = tx.objectStore('updates').getAll();
          tx.oncomplete = () => { db.close(); resolve(values.result.map(v => Array.from(new Uint8Array(v)))); };
          tx.onerror = () => { db.close(); reject(tx.error); };
          tx.onabort = () => { db.close(); reject(tx.error || Error('transaction aborted')); };
        };
      }), `insync-doc-${documentId}`);
      const persisted = new Y.Doc();
      try {
        updates.forEach(update => Y.applyUpdate(persisted, Uint8Array.from(update)));
        return persisted.getXmlFragment('default').toString().includes(marker);
      } finally { persisted.destroy(); }
    });
    assert.deepEqual(await readProjection(), baseline, 'offline edit absent from MCP before crash');
    assert.deepEqual(await readAudit(), auditBefore, 'offline edit absent from audit before crash');
    assert.equal(await peer.editor.getByText(marker, {exact:true}).count(), 0);
    await kill();
    checkpoint('offline edit committed in IndexedDB before actual Chromium SIGKILL');
    const restored = await launch();
    await restored.editor.getByText(marker, {exact:true}).waitFor({timeout:30000});
    assert.deepEqual(await readProjection(), baseline, 'same-profile hydration occurs with sync blocked');
    assert.deepEqual(await readAudit(), auditBefore);
    blockSync = false;
    const after = await eventually('recovered edit reaches canonical MCP', async () => {
      const value = await readProjection();
      return value.markdown.includes(marker) && value;
    });
    assert.equal(after.markdown.split(marker).length - 1, 1);
    assert.equal(after.markdown.trimEnd(), `${baseline.markdown.trimEnd()}\n\n${marker}`);
    await peer.editor.getByText(marker, {exact:true}).waitFor({timeout:20000});
    assert.equal(await peer.editor.innerText(), await restored.editor.innerText());
    assert.equal(await restored.editor.getByText(marker, {exact:true}).count(), 1);
    const oldIds = new Set(auditBefore.map(row => row.id ?? row.eventId));
    const row = await eventually('recovered human audit', async () =>
      (await readAudit()).find(row => !oldIds.has(row.id ?? row.eventId) && row.status === 'done'));
    assert.equal(row.actorType, 'human');
    assert.equal(row.actor.userId, user.userId);
    assert.equal(row.actor.displayName, user.displayName);
    assert.equal(row.bucketVersion, 1);
    const changedLine = row.lineChanges.find(line => line.operation === 'insert' && line.text === marker);
    assert.ok(changedLine);
    assert.equal(changedLine.actorId, user.userId);
    assert.equal(changedLine.actor.userId, user.userId);
    assert.equal(changedLine.actor.actorType, 'human');
    assert.equal(changedLine.eventId, row.id);
    assert.equal(changedLine.bucketId, row.bucketId);
    assert.equal(row.sessionId, row.bucketId);
    const lines = baseline.markdown.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    for (const d of row.diff.filter(d => d.operation === 'delete').sort((a,b) => b.oldIndex-a.oldIndex)) {
      assert.equal(lines[d.oldIndex], d.value); lines.splice(d.oldIndex,1);
    }
    for (const d of row.diff.filter(d => d.operation === 'insert').sort((a,b) => a.newIndex-b.newIndex)) lines.splice(d.newIndex,0,d.value);
    assert.equal(lines.join(''), after.markdown, 'audit reconstructs exact canonical change');
    const settled = await readAudit();
    assert.deepEqual(settled.filter(r => !oldIds.has(r.id ?? r.eventId)), [row]);
    await restored.page.reload();
    await restored.editor.getByText(marker, {exact:true}).waitFor({timeout:30000});
    const deadline = performance.now() + 6500;
    do {
      assert.deepEqual(await readProjection(), after, 'reload preserves exact Markdown and hash');
      assert.deepEqual(await readAudit(), settled, 'no duplicate audit after restored page reload');
      await delay(200);
    } while(performance.now() < deadline);
    checkpoint('same-profile offline recovery converges once with exact human audit and no reload duplicates');
  } finally {
    if (connection?.isConnected()) await connection.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
    }
  }
}
