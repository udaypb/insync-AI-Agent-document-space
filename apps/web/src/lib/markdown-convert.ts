// JS-based Markdown <-> Rich Text conversion utilities.
// Used as a fallback until the markdown-core WASM module (packages/markdown-core) is built.
// When WASM is available, swap the implementations here — callers don't change.

import TurndownService from 'turndown';
// @ts-ignore
import { gfm } from 'turndown-plugin-gfm';
import { marked } from 'marked';

const turndown = new TurndownService({
  headingStyle: 'atx',       // # H1 not underline style
  bulletListMarker: '-',      // - item
  codeBlockStyle: 'fenced',   // ``` blocks
  emDelimiter: '_',
  strongDelimiter: '**',
});

turndown.use(gfm);

function decodeHtmlEntities(value: string): string {
  if (typeof document !== 'undefined') {
    const textarea = document.createElement('textarea');
    textarea.innerHTML = value;
    return textarea.value;
  }

  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlAttribute(value: string): string {
  return escapeHtml(value).replace(/"/g, '&quot;');
}

function mermaidCodeFromElement(node: Node): string {
  const element = node as HTMLElement;
  return element.getAttribute('data-mermaid-code') || element.textContent || '';
}

function mermaidNodeHtml(code: string): string {
  return `<div data-type="mermaid" data-mermaid-code="${escapeHtmlAttribute(code)}">${escapeHtml(code)}</div>`;
}

function hydrateMermaidFences(html: string): string {
  return html.replace(
    /<pre><code class="language-mermaid">([\s\S]*?)<\/code><\/pre>/gi,
    (_match, encodedCode: string) => mermaidNodeHtml(decodeHtmlEntities(encodedCode).trimEnd())
  );
}

// Preserve Mermaid diagrams as fenced Mermaid blocks when switching back to
// Markdown. The rich-text editor renders these as dedicated Mermaid nodes.
turndown.addRule('mermaidDiagram', {
  filter(node) {
    return (
      node.nodeType === 1 &&
      (node as HTMLElement).getAttribute('data-type') === 'mermaid'
    );
  },
  replacement(_content, node) {
    const code = mermaidCodeFromElement(node).trimEnd();
    return `\n\`\`\`mermaid\n${code}\n\`\`\`\n`;
  },
});

// Preserve task list checkboxes when converting rich text HTML → Markdown
turndown.addRule('taskListItem', {
  filter(node) {
    return (
      node.nodeName === 'LI' &&
      node.firstElementChild?.nodeName === 'INPUT' &&
      (node.firstElementChild as HTMLInputElement).type === 'checkbox'
    );
  },
  replacement(content, node) {
    const checkbox = (node as HTMLElement).querySelector(
      'input[type="checkbox"]'
    ) as HTMLInputElement | null;
    const checked = checkbox?.checked ? 'x' : ' ';
    const text = content.replace(/^\s*\[.\]\s*/, '').trim();
    return `- [${checked}] ${text}\n`;
  },
});

// Preserve fenced code blocks with language hint
turndown.addRule('fencedCodeBlock', {
  filter(node) {
    return (
      node.nodeName === 'PRE' &&
      node.firstElementChild?.nodeName === 'CODE'
    );
  },
  replacement(_content, node) {
    const code = node.firstElementChild as HTMLElement;
    const lang = code.className.replace('language-', '') || '';
    return `\n\`\`\`${lang}\n${code.textContent ?? ''}\n\`\`\`\n`;
  },
});

// Preserve underlines
turndown.addRule('underline', {
  filter: ['u'],
  replacement(content) {
    return `<u>${content}</u>`;
  }
});

// Preserve text color
turndown.addRule('textColor', {
  filter(node) {
    return node.nodeName === 'SPAN' && node.style.color !== '';
  },
  replacement(content, node) {
    const el = node as HTMLElement;
    return `<span style="color: ${el.style.color}">${content}</span>`;
  }
});

// Preserve highlight colors
turndown.addRule('highlight', {
  filter(node) {
    return node.nodeName === 'MARK';
  },
  replacement(content, node) {
    const el = node as HTMLElement;
    const color = el.getAttribute('data-color');
    if (color) {
      return `<mark data-color="${color}">${content}</mark>`;
    }
    return `<mark>${content}</mark>`;
  }
});

// Preserve comment highlights
turndown.addRule('commentMark', {
  filter(node) {
    return node.nodeName === 'SPAN' && node.hasAttribute('data-comment-id');
  },
  replacement(content, node) {
    const el = node as HTMLElement;
    const commentId = el.getAttribute('data-comment-id');
    return `<span class="commentMark" data-comment-id="${commentId}">${content}</span>`;
  }
});

// Preserve empty paragraphs
turndown.addRule('emptyParagraph', {
  filter(node) {
    return node.nodeName === 'P' && (node.innerHTML.trim() === '' || node.innerHTML.trim() === '<br>');
  },
  replacement() {
    return '<br>\n\n';
  }
});

turndown.addRule('br', {
  filter: 'br',
  replacement() {
    return '  \n';
  }
});

function tableCellMarkdown(cell: HTMLTableCellElement): string {
  const clone = cell.cloneNode(true) as HTMLTableCellElement;

  // Visual-only Tiptap marks have no portable GFM equivalent. Keeping their
  // spans makes otherwise valid Markdown tables render as raw HTML.
  clone.querySelectorAll('span').forEach((span) => {
    span.replaceWith(...Array.from(span.childNodes));
  });

  return turndown
    .turndown(clone.innerHTML)
    .trim()
    .replace(/\s*\n+\s*/g, '<br>')
    .replace(/\|/g, '\\|');
}

function tableColumnAlignment(cell: HTMLTableCellElement | undefined): string {
  const alignment = cell?.getAttribute('align') || cell?.style.textAlign;
  if (alignment === 'left') return ':---';
  if (alignment === 'right') return '---:';
  if (alignment === 'center') return ':---:';
  return '---';
}

// The GFM plugin assumes table cells contain inline HTML. Tiptap wraps cell
// content in paragraphs, which causes that rule to emit blank lines and an
// invalid table. Serialize the complete table so cell blocks stay on one row.
turndown.addRule('tiptapTable', {
  filter: 'table',
  replacement(_content, node) {
    const table = node as HTMLTableElement;
    const rows = Array.from(table.rows);
    const firstRow = rows[0];
    if (!firstRow || firstRow.cells.length === 0) return '';

    const columnCount = Math.max(...rows.map((row) => row.cells.length));
    const renderRow = (row: HTMLTableRowElement) => {
      const cells = Array.from(row.cells, tableCellMarkdown);
      while (cells.length < columnCount) cells.push('');
      return `| ${cells.join(' | ')} |`;
    };

    const headerCells = Array.from(firstRow.cells);
    const separator = Array.from(
      { length: columnCount },
      (_, index) => tableColumnAlignment(headerCells[index])
    );
    const lines = [renderRow(firstRow), `| ${separator.join(' | ')} |`];
    lines.push(...rows.slice(1).map(renderRow));

    return `\n\n${lines.join('\n')}\n\n`;
  },
});

/**
 * Convert Rich Text HTML (from Tiptap's editor.getHTML()) → Markdown string.
 * JS fallback — no WASM required.
 */
export function htmlToMarkdown(html: string): string {
  // Preserve spaces from tip-tap before turndown collapses them
  let preservedHtml = html.replace(/&nbsp;/g, '\xA0');
  
  // Tiptap sometimes outputs <p></p> without a <br>. Turndown's blankRule ignores them.
  // Convert them to <p><br></p> so our emptyParagraph rule catches them.
  preservedHtml = preservedHtml.replace(/<p>\s*<\/p>/gi, '<p><br></p>');
  
  return turndown.turndown(preservedHtml);
}

/**
 * Convert a Markdown string → HTML string suitable for loading into Tiptap
 * via editor.commands.setContent(html, true).
 * JS fallback — no WASM required.
 */
export function markdownToHtml(markdown: string): string {
  let md = markdown;
  
  // Preserve consecutive newlines as <br> (marked drops them otherwise)
  md = md.replace(/\n(\n+)/g, (match, newlines) => {
    if (newlines.length > 1) {
      return '\n\n' + '<br>\n\n'.repeat(newlines.length - 1);
    }
    return match;
  });

  // marked.parse with async:false returns a string synchronously
  let html = marked.parse(md, { async: false, gfm: true, breaks: true }) as string;
  html = hydrateMermaidFences(html);
  
  // Convert literal non-breaking spaces back to &nbsp; to ensure Tiptap parses them correctly
  html = html.replace(/\xA0/g, '&nbsp;');
  
  return html;
}
