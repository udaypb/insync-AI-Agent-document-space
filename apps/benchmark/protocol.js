import * as Y from 'yjs';

export function frame(type, payload) {
  const bytes = [0, type];
  let n = payload.length;
  do { bytes.push((n % 128) | (n >= 128 ? 128 : 0)); n = Math.floor(n / 128); } while (n);
  return Buffer.concat([Buffer.from(bytes), Buffer.from(payload)]);
}
export function decodeFrame(bytes) {
  if (bytes[0] !== 0 || bytes.length < 3) throw new Error('Invalid sync frame');
  let n = 0, factor = 1, i = 2;
  for (; i < bytes.length && i < 10; i++, factor *= 128) {
    n += (bytes[i] & 127) * factor;
    if (bytes[i] < 128) {
      if (!Number.isSafeInteger(n) || n > 1048576 || i + 1 + n !== bytes.length) throw new Error('Invalid frame length');
      return { type: bytes[1], payload: bytes.subarray(i + 1) };
    }
  }
  throw new Error('Invalid varuint');
}
export function random(seed) {
  let state = seed >>> 0;
  return () => { state = (Math.imul(1664525, state) + 1013904223) >>> 0; return state / 4294967296; };
}
export function paragraph(fragment, value, position = fragment.length) {
  const p = new Y.XmlElement('paragraph');
  const text = new Y.XmlText();
  p.insert(0, [text]); text.insert(0, value); fragment.insert(position, [p]);
}
export function projection(doc) {
  return doc.getXmlFragment('default').toArray().map(p => p.toArray().map(t => t.toString()).join('')).join('\n\n');
}
export function tokens(text) { return [...text.matchAll(/B\d+E\d+Z/g)].map(m => m[0]).sort(); }
export function stateVector(doc) { return JSON.stringify([...Y.decodeStateVector(Y.encodeStateVector(doc))].sort(([a], [b]) => a-b)); }
