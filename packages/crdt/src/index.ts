import * as Y from "yjs";

export const INSYNC_DOCUMENT_XML_FRAGMENT = "document";

export function createInsyncDocument(): Y.Doc {
  const doc = new Y.Doc();
  doc.getXmlFragment(INSYNC_DOCUMENT_XML_FRAGMENT);
  return doc;
}

export function encodeSnapshot(doc: Y.Doc): string {
  return Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
}

export function applySnapshot(snapshotBase64: string): Y.Doc {
  const doc = createInsyncDocument();
  Y.applyUpdate(doc, Buffer.from(snapshotBase64, "base64"));
  return doc;
}
