import type { RichTextNode } from "../types/rich-text.js";
// When the WASM module is built via `wasm-pack build --target web`, 
// it will generate JS bindings that we import here.
import initWasm, { markdownToRichText, richTextToMarkdown } from "insync-markdown-wasm";

let wasmInitialized = false;
let wasmInitPromise: Promise<any> | null = null;

export async function initMarkdownWasm() {
  if (wasmInitialized) return;
  if (!wasmInitPromise) {
    wasmInitPromise = initWasm().then(() => {
      wasmInitialized = true;
    });
  }
  return wasmInitPromise;
}

export interface MarkdownProjection {
  markdown: string;
  snapshotVersion?: string;
}

export function normalizeMarkdownForImport(markdown: string): string {
  return markdown.replace(/\r\n/g, "\n").trimEnd();
}

export function richTextJsonToMarkdown(document: RichTextNode): string {
  // Use the Rust-based WASM parser
  return normalizeMarkdownForImport(richTextToMarkdown(document));
}

export function markdownToRichTextJson(markdown: string): RichTextNode {
  // Use the Rust-based WASM parser
  return markdownToRichText(markdown) as RichTextNode;
}
