import test from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { frame, decodeFrame, random, paragraph, projection, tokens } from './protocol.js';

test('bounded protocol accepts valid multi-byte lengths and rejects invalid/truncated lengths', () => {
  for (const n of [0, 1, 127, 128, 16384]) {
    const payload = Buffer.alloc(n, 42);
    assert.deepEqual(decodeFrame(frame(2, payload)), { type: 2, payload });
  }
  for (const bytes of [[0, 2, 5, 1], [0, 2, ...Array(10).fill(128), 0], [0, 2, 0, 1], [1, 2, 0]]) assert.throws(() => decodeFrame(Buffer.from(bytes)));
});
test('seeded schedule repeats and canonical XML survives reordered duplicate updates', () => {
  const a = random(42), b = random(42);
  assert.deepEqual(Array.from({length: 100}, a), Array.from({length: 100}, b));
  const source = new Y.Doc(), restored = new Y.Doc(), updates = [];
  source.on('update', update => updates.push(update));
  paragraph(source.getXmlFragment('default'), 'B0E0Z');
  paragraph(source.getXmlFragment('default'), 'B0E1Z');
  for (const update of updates.reverse()) { Y.applyUpdate(restored, update); Y.applyUpdate(restored, update); }
  assert.equal(projection(restored), projection(source));
  assert.deepEqual(tokens(projection(restored)), ['B0E0Z', 'B0E1Z']);
  assert.equal(restored.getXmlFragment('default').toString(), source.getXmlFragment('default').toString());
  source.destroy(); restored.destroy();
});
