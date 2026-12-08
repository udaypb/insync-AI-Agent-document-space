export interface MarkdownProjection {
  markdown: string;
  snapshotVersion?: string;
}

export function normalizeMarkdownForImport(markdown: string): string {
  return markdown.replace(/\r\n/g, "\n").trimEnd();
}
