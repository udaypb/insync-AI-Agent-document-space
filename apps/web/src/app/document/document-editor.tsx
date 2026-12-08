"use client";

import React, { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { RecentPanel } from "../dashboard/recent-panel.js";
import * as Popover from "@radix-ui/react-popover";
import { DocumentOptions } from "./components/document-options.js";
import { ToolbarButton, EditorToolbarButton as TB } from "./components/toolbar-button.js";
import { toolbarFingerprint } from "./toolbar-state.js";
import { authFetch, getAccessToken } from "../../lib/api.js";
import { createSyncAuthenticator } from "../../lib/sync-auth.js";
import { safeAgentLabel } from "../../lib/agent-label.js";
import * as Y from "yjs";
import { WebsocketProvider } from "y-websocket";
import { IndexeddbPersistence } from "y-indexeddb";
import Collaboration from "@tiptap/extension-collaboration";
import Mention from "@tiptap/extension-mention";
import { ReactRenderer } from "@tiptap/react";
import tippy, { type Instance as TippyInstance } from "tippy.js";
import { EditorContent, useEditor, type Editor, type JSONContent } from "@tiptap/react";
import { BubbleMenu } from "@tiptap/react/menus";
import Placeholder from "@tiptap/extension-placeholder";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import { Table as BaseTable } from "@tiptap/extension-table";
// @ts-ignore — internal export not in types but stable
import { TableView, updateColumns } from "@tiptap/extension-table";
import { TableRow as BaseTableRow } from "@tiptap/extension-table-row";

const BORDER_STYLES = ["default", "none", "outer", "dashed", "striped"] as const;
type TableBorderStyle = typeof BORDER_STYLES[number];

class BorderTableView extends TableView {
  private _editorView: any;

  private _positionResizeHandles(width: string | null) {
    const pixelWidth = width?.match(/^(\d+(?:\.\d+)?)px$/)?.[1];
    if (!pixelWidth) {
      this.dom.style.removeProperty("--table-handle-right");
      this.dom.style.removeProperty("--table-handle-center");
      return;
    }

    const widthValue = Number.parseFloat(pixelWidth);
    this.dom.style.setProperty("--table-handle-right", `${widthValue}px`);
    this.dom.style.setProperty("--table-handle-center", `${widthValue / 2}px`);
  }

  constructor(node: any, cellMinWidth: number, view?: any, htmlAttrs?: any) {
    super(node, cellMinWidth, view, htmlAttrs);
    this._editorView = view;
    this.dom.setAttribute("data-border-style", node.attrs.borderStyle ?? "default");
    this._applyDimensions(node);
    this._addResizeHandles();
  }

  update(node: any) {
    const result = super.update(node);
    if (result) {
      this.dom.setAttribute("data-border-style", node.attrs.borderStyle ?? "default");
      this._applyDimensions(node);
    }
    return result;
  }

  private _applyDimensions(node: any) {
    const w = node.attrs.tableWidth;
    // Drive width via --tw-width on the wrapper.
    // A CSS rule `!important` on the table picks this up, so the
    // columnResizing plugin's inline table.style.width/minWidth writes
    // cannot override it.  The wrapper itself stays at its CSS-computed
    // width (≤ layout width) so only this table area scrolls, not the page.
    if (w) {
      this.dom.style.setProperty("--tw-width", w);
    } else {
      this.dom.style.removeProperty("--tw-width");
    }
    this._positionResizeHandles(w);
    const h = node.attrs.tableMinHeight;
    if (h) {
      this.dom.style.minHeight = h;
      this.table.style.minHeight = h;
    }
  }

  /** Find ProseMirror position of this table node in the doc. */
  private _tablePos(): number | null {
    if (!this._editorView) return null;
    const { state } = this._editorView;
    let pos: number | null = null;
    state.doc.descendants((n: any, p: number) => {
      if (pos !== null) return false;
      if (n.type.name === "table") {
        try {
          // nodeDOM(p) for a NodeView returns nodeView.dom, which is this.dom
          // (the .tableWrapper div), NOT this.table (the inner <table> element).
          const dom = this._editorView.nodeDOM(p);
          if (dom === this.dom) {
            pos = p;
            return false;
          }
        } catch { /* ignore */ }
      }
    });
    return pos;
  }

  private _persistAttrs(attrs: Record<string, string>) {
    if (!this._editorView) return;
    const pos = this._tablePos();
    if (pos === null) return;
    const { state, dispatch } = this._editorView;
    const node = state.doc.nodeAt(pos);
    if (!node) return;
    // Use setNodeMarkup (produces a ReplaceStep) instead of setNodeAttribute
    // (SetNodeAttrStep) because y-prosemirror only reliably syncs ReplaceSteps
    // to the Yjs document — SetNodeAttrStep gets applied in-memory only and
    // is lost on reload.
    dispatch(state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...attrs }));
  }

  private _makeDragHandle(
    className: string,
    onDrag: (dx: number, dy: number, startW: number, startH: number) => void,
    onCommit: (dx: number, dy: number, startW: number, startH: number) => void,
  ) {
    const handle = document.createElement("div");
    handle.className = className;
    handle.setAttribute("contenteditable", "false");
    this.dom.appendChild(handle);

    handle.addEventListener("mousedown", (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startY = e.clientY;
      const startW = this.table.offsetWidth;  // actual rendered table width (respects min-width)
      const startH = this.dom.offsetHeight;
      handle.classList.add("dragging");

      const onMove = (ev: MouseEvent) => onDrag(ev.clientX - startX, ev.clientY - startY, startW, startH);
      const onUp = (ev: MouseEvent) => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        handle.classList.remove("dragging");
        onCommit(ev.clientX - startX, ev.clientY - startY, startW, startH);
      };
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });

    return handle;
  }

  private _addResizeHandles() {
    // Bottom-center handle: height only
    this._makeDragHandle(
      "tableBottomHandle",
      (_, dy, _w, startH) => {
        const h = Math.max(40, startH + dy);
        this.dom.style.minHeight = `${h}px`;
        this.table.style.minHeight = `${h}px`;
      },
      (_, dy, _w, startH) => {
        this._persistAttrs({ tableMinHeight: `${Math.max(40, startH + dy)}px` });
      },
    );

    // Corner handle: width + height (diagonal)
    this._makeDragHandle(
      "tableCornerHandle",
      (dx, dy, startW, startH) => {
        const w = Math.max(120, startW + dx);
        const h = Math.max(40, startH + dy);
        this.dom.style.setProperty("--tw-width", `${w}px`); // live preview via CSS var
        this._positionResizeHandles(`${w}px`);
        this.dom.style.minHeight = `${h}px`;
        this.table.style.minHeight = `${h}px`;
      },
      (dx, dy, startW, startH) => {
        this._persistAttrs({
          tableWidth: `${Math.max(120, startW + dx)}px`,
          tableMinHeight: `${Math.max(40, startH + dy)}px`,
        });
      },
    );
  }
}

const Table = BaseTable.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      borderStyle: {
        default: "default" as TableBorderStyle,
        parseHTML: el => (el.closest("[data-border-style]")?.getAttribute("data-border-style") as TableBorderStyle) ?? "default",
        renderHTML: () => ({}),
      },
      tableWidth: {
        default: null as string | null,
        parseHTML: el => el.getAttribute("data-table-width") || null,
        renderHTML: (attrs: Record<string, any>) => attrs.tableWidth ? { "data-table-width": attrs.tableWidth } : {},
      },
      tableMinHeight: {
        default: null as string | null,
        parseHTML: el => el.getAttribute("data-table-min-height") || null,
        renderHTML: (attrs: Record<string, any>) => attrs.tableMinHeight ? { "data-table-min-height": attrs.tableMinHeight } : {},
      },
    };
  },
  // No addNodeView() override — when resizable:true the columnResizing plugin
  // registers the NodeView using options.View (set to BorderTableView below).
});

const TableRow = BaseTableRow.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      separator: {
        default: false,
        parseHTML: el => el.classList.contains("tableSeparatorRow"),
        renderHTML: attrs => attrs.separator ? { class: "tableSeparatorRow" } : {},
      },
    };
  },
});
import { TableCell as BaseTableCell } from "@tiptap/extension-table-cell";
import { TableHeader as BaseTableHeader } from "@tiptap/extension-table-header";

const cellAttributes = {
  backgroundColor: {
    default: null,
    parseHTML: (element: HTMLElement) => element.style.backgroundColor || null,
    renderHTML: (attributes: Record<string, any>) => {
      if (!attributes.backgroundColor) return {};
      return { style: `background-color: ${attributes.backgroundColor}` };
    },
  },
};

const TableCell = BaseTableCell.extend({
  content: "(paragraph | blockquote | bulletList | orderedList | taskList | codeBlock | heading | horizontalRule | image)+",
  addAttributes() {
    return {
      ...this.parent?.(),
      ...cellAttributes,
    };
  },
});

const TableHeader = BaseTableHeader.extend({
  content: "(paragraph | blockquote | bulletList | orderedList | taskList | codeBlock | heading | horizontalRule | image)+",
  addAttributes() {
    return {
      ...this.parent?.(),
      ...cellAttributes,
    };
  },
});
import Image from "@tiptap/extension-image";
import { Extension, Mark, mergeAttributes } from "@tiptap/core";
import { InlineDatabaseExtension } from "./inline-database.js";
import StarterKit from "@tiptap/starter-kit";
import { Color } from "@tiptap/extension-color";
import { TextStyle } from "@tiptap/extension-text-style";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { CellSelection } from "@tiptap/pm/tables";
import Highlight from "@tiptap/extension-highlight";
import TextAlign from "@tiptap/extension-text-align";
import Subscript from "@tiptap/extension-subscript";
import Superscript from "@tiptap/extension-superscript";
import FontFamily from "@tiptap/extension-font-family";
import Typography from "@tiptap/extension-typography";
import { AnchorExtension } from "./anchor-extension.js";
import { buildOutlineHeadings, getDocumentOutlineLeft, type OutlineHeading } from "./document-outline.js";
import Mermaid, { renderMermaidDiagrams } from "tiptap-mermaid";
import mermaid from "mermaid";

if (typeof window !== "undefined") {
  mermaid.initialize({
    startOnLoad: false,
    theme: "default",
    securityLevel: "strict"
  });
  (window as unknown as { mermaid: typeof mermaid }).mermaid = mermaid;
}

function scheduleMermaidRender() {
  if (typeof window === "undefined") return;
  window.requestAnimationFrame(() => renderMermaidDiagrams());
}
import { useReactToPrint } from "react-to-print";
import {
  Bold,
  CheckSquare,
  Clock,
  FileClock,
  PanelRightClose,
  Code2,
  Copy,
  FileText,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Home,
  Image as ImageIcon,
  Italic,
  Link2,
  Highlighter,
  Palette,
  List,
  ListOrdered,
  LockKeyhole,
  Quote,
  Redo2,
  Save,
  Share2,
  ShieldCheck,
  Table as TableIcon,
  Download,
  FileDown,
  Undo2,
  Check,
  X,
  BotMessageSquare,
  MessageSquarePlus,
  MessageSquare,
  Menu,
  Sparkles,
  Pencil,
  Underline as UnderlineIcon,
  Code,
  SquareCode,
  MousePointer2,
  Bot,
  User,
  UserPlus,
  Settings,
  ArrowRight,
  AlignLeft,
  AlignCenter,
  AlignRight,
  AlignJustify,
  Subscript as SubscriptIcon,
  Superscript as SuperscriptIcon,
  Eraser,
  Minus,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Strikethrough,
  Rows3,
  Columns3,
  Trash2,
  TableCellsMerge,
  TableCellsSplit,
  TableRowsSplit,
  PanelBottomClose,
  PanelLeftClose,
  SeparatorHorizontal,
  Anchor,
  Bookmark,
  Hash,
  Waypoints,
  HelpCircle,
  Search,
  CheckCheck,
  Database as DatabaseIcon,
  Smile,
  LogOut,
  Reply,
} from "lucide-react";
import { Modal, Button, Input } from "../../components/ui/index.js";
import { useCollaborators } from "../../lib/use-collaborators.js";
import { useInsyncAuth } from "../../lib/auth-client.js";
import { apiUrl, getShareUrl, getSyncWebSocketUrl } from "./editor-endpoints.js";
import { ShareModal } from "../components/share-modal.js";
import { EmojiPickerPopover, LUCIDE_EMOJI_MAP } from "./components/emoji-picker.js";
import { ConnectionsExtension, captureSelectionAsFragment, ConnectionsPluginKey, CONNECTION_DELETE_BYPASS as _CONNECTION_DELETE_BYPASS } from "./connections-extension.js";
import { ConnectionsOverlay } from "./connections-overlay.js";
import { ConnectionsSidebar } from "./connections-sidebar.js";
import { DocumentSearchExtension, DocumentSearchPluginKey, findDocumentSearchMatches, type DocumentSearchMatch } from "./search-extension.js";

import CodeMirror from "@uiw/react-codemirror";
import { markdown as codemirrorMarkdown } from "@codemirror/lang-markdown";
import { EditorView } from "@codemirror/view";
// @ts-ignore
import { vscodeDark } from "@uiw/codemirror-theme-vscode";

import { htmlToMarkdown, markdownToHtml } from "../../lib/markdown-convert.js";
import useSWR from "swr";
import type { DocumentLinkSharingPolicy, LinkSharingMode, DocumentMetadata } from "@insync/shared";
import { useComments } from "./use-comments.js";
import type { DraftComment, CommentItem, ReplyItem } from "./comment-types.js";
import { useProposals, type ProposalItem } from "./use-proposals.js";
import { buildHistoryList, exactTime, historyActorKey, type AuditHistoryEvent, type HistoryItem } from "./history-model.js";
import { AuditDiffView } from "./audit-diff-view.js";
import { historyTypeForEvent, type HistoryTypeFilter } from "./audit-diff.js";

import { CommentMark } from "./extensions/comment-mark.js";

type CommentMarkTextRange = { from: number; to: number };

function getCommentMarkRanges(editor: Editor, commentId: string): CommentMarkTextRange[] {
  const markType = editor.state.schema.marks.commentMark;
  if (!markType) return [];

  const ranges: CommentMarkTextRange[] = [];
  editor.state.doc.descendants((node, position) => {
    if (!node.isText) return;
    const hasCommentMark = node.marks.some(mark => mark.type === markType && mark.attrs.commentId === commentId);
    if (!hasCommentMark) return;
    ranges.push({ from: position, to: position + node.nodeSize });
  });

  return ranges.reduce<CommentMarkTextRange[]>((merged, range) => {
    const previous = merged[merged.length - 1];
    if (previous && previous.to === range.from) {
      previous.to = range.to;
    } else {
      merged.push({ ...range });
    }
    return merged;
  }, []);
}

function getEditorRangeClientRects(editor: Editor, from: number, to: number): DOMRect[] {
  if (from >= to) return [];
  try {
    const start = editor.view.domAtPos(from);
    const end = editor.view.domAtPos(to);
    const range = window.document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    const rects = Array.from(range.getClientRects())
      .filter(rect => rect.width > 0 || rect.height > 0);
    range.detach();
    return rects;
  } catch {
    return [];
  }
}

function getCommentConnectorAnchor(editor: Editor, commentId: string, svgRect: DOMRect): { x: number; y: number; lineKey: string } | null {
  const rects = getCommentMarkRanges(editor, commentId)
    .flatMap(range => getEditorRangeClientRects(editor, range.from, range.to))
    .sort((a, b) => (a.top - b.top) || (a.left - b.left));
  if (rects.length === 0) return null;

  const firstLineTop = rects[0]!.top;
  const firstLineRects = rects.filter(rect => Math.abs(rect.top - firstLineTop) < 4);
  const anchorRect = firstLineRects.reduce(
    (best, rect) => rect.right > best.right ? rect : best,
    firstLineRects[0]!,
  );

  return {
    x: anchorRect.right - svgRect.left,
    y: anchorRect.top + anchorRect.height / 2 - svgRect.top,
    lineKey: `${Math.round((anchorRect.top - svgRect.top) / 4) * 4}`,
  };
}

// ── Line permalink ──────────────────────────────────────────────────────────
// Gives every block-level node a stable ID stored in the Yjs document.
// A `::` icon appears in the left margin on hover or when the cursor is on
// that line. Clicking it copies a `#block-<id>` hash URL to the clipboard.

const PERMALINK_BLOCK_TYPES = ["paragraph", "heading", "blockquote", "codeBlock"];
const LinePermalinkPluginKey = new PluginKey("linePermalink");

function generateBlockId(): string {
  return `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

/** Walk the doc and write a blockId onto every block that is missing one. */
function assignMissingBlockIds(editor: Editor) {
  const { state } = editor;
  const tr = state.tr;
  let changed = false;
  state.doc.descendants((node, pos) => {
    if (!PERMALINK_BLOCK_TYPES.includes(node.type.name)) return true;
    if (!node.attrs.blockId) {
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, blockId: generateBlockId() }, node.marks);
      changed = true;
    }
    return false; // don't descend into block children
  });
  if (changed) editor.view.dispatch(tr.setMeta("addToHistory", false));
}

/** Highlight and scroll to the block matching the current URL hash. Returns true if found. */
function applyBlockHash(editor: Editor): boolean {
  const hash = window.location.hash.replace(/^#/, "");
  if (!hash.startsWith("block-")) return false;
  const id = hash.slice("block-".length);
  const el = editor.view.dom.querySelector(`[data-block-id="${id}"]`) as HTMLElement | null;
  if (!el) return false;
  // Scroll the window explicitly — scrollIntoView can stall on overflow:clip ancestors
  const rect = el.getBoundingClientRect();
  const targetScrollY = window.scrollY + rect.top - window.innerHeight / 2 + rect.height / 2;
  window.scrollTo({ top: Math.max(0, targetScrollY), behavior: "smooth" });
  // Flash highlight
  el.classList.remove("blockPermalinkHighlight");
  void el.offsetWidth;
  el.classList.add("blockPermalinkHighlight");
  el.addEventListener("animationend", () => el.classList.remove("blockPermalinkHighlight"), { once: true });
  return true;
}

type FlatTextSegment = {
  textStart: number;
  textEnd: number;
  posStart: number;
};

type FlatTextIndex = {
  text: string;
  segments: FlatTextSegment[];
};

function buildFlatTextIndex(doc: Editor["state"]["doc"]): FlatTextIndex {
  let text = "";
  const segments: FlatTextSegment[] = [];

  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return true;
    const textStart = text.length;
    text += node.text;
    segments.push({
      textStart,
      textEnd: text.length,
      posStart: pos,
    });
    return true;
  });

  return { text, segments };
}

function flatTextOffsetToDocPos(index: FlatTextIndex, offset: number): number | null {
  const segment = index.segments.find(s => offset >= s.textStart && offset < s.textEnd);
  if (!segment) {
    const previous = index.segments[index.segments.length - 1];
    return previous && offset === previous.textEnd
      ? previous.posStart + (previous.textEnd - previous.textStart)
      : null;
  }
  return segment.posStart + (offset - segment.textStart);
}

function findFlatTextMatches(index: FlatTextIndex, needle: string): Array<{ from: number; to: number }> {
  if (!needle) return [];

  const matches: Array<{ from: number; to: number }> = [];
  let searchFrom = 0;
  while (searchFrom <= index.text.length - needle.length) {
    const matchIndex = index.text.indexOf(needle, searchFrom);
    if (matchIndex === -1) break;

    const from = flatTextOffsetToDocPos(index, matchIndex);
    const to = flatTextOffsetToDocPos(index, matchIndex + needle.length);
    if (from !== null && to !== null && from < to) {
      matches.push({ from, to });
    }
    searchFrom = matchIndex + Math.max(needle.length, 1);
  }

  return matches;
}

function occurrenceIndexForRange(index: FlatTextIndex, needle: string, from: number): number {
  const matches = findFlatTextMatches(index, needle);
  const exactIndex = matches.findIndex(match => match.from === from);
  if (exactIndex !== -1) return exactIndex;
  const previousMatches = matches.filter(match => match.from < from);
  return previousMatches.length;
}

// Anchor icon SVG — rendered inline in the permalink widget (no React in PM widgets)
const ANCHOR_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="5" r="3"/><line x1="12" y1="8" x2="12" y2="21"/><path d="M5 12H2a10 10 0 0 0 20 0h-3"/></svg>`;
const CHECKMARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`;

function buildPermalinkWidget(blockId: string): () => HTMLElement {
  return () => {
    const wrap = document.createElement("span");
    wrap.className = "blockPermalinkAnchor";
    wrap.contentEditable = "false";
    const btn = document.createElement("button");
    btn.className = "blockPermalinkBtn";
    btn.type = "button";
    btn.title = "Copy link to this line";
    btn.innerHTML = ANCHOR_SVG;
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const url = `${window.location.href.split("#")[0]}#block-${blockId}`;
      navigator.clipboard.writeText(url).catch(() => {});
      btn.innerHTML = CHECKMARK_SVG;
      btn.classList.add("copied");
      setTimeout(() => { btn.innerHTML = ANCHOR_SVG; btn.classList.remove("copied"); }, 1800);
    });
    wrap.appendChild(btn);
    return wrap;
  };
}

function linePermalinkPlugin(): Plugin {
  // Separate the expensive doc-walk (widgets) from the cheap cursor-block highlight.
  // Widget decorations are rebuilt only when the doc actually changes.
  // The cursor-block node decoration is rebuilt on every transaction but is O(1).
  return new Plugin({
    key: LinePermalinkPluginKey,
    state: {
      init(_config, state) {
        const widgetSet = buildWidgetDecorations(state.doc);
        const cursorBlockPos = getCursorBlockPos(state);
        return { widgetSet, cursorBlockPos, combined: combineSets(state.doc, widgetSet, cursorBlockPos) };
      },
      apply(tr, prev, _oldState, newState) {
        const cursorBlockPos = getCursorBlockPos(newState);
        const widgetSet = tr.docChanged
          ? buildWidgetDecorations(newState.doc)
          : prev.widgetSet.map(tr.mapping, newState.doc);
        // Only recompute combined set when something actually changed
        if (widgetSet === prev.widgetSet && cursorBlockPos === prev.cursorBlockPos) {
          return prev;
        }
        return { widgetSet, cursorBlockPos, combined: combineSets(newState.doc, widgetSet, cursorBlockPos) };
      },
    },
    props: {
      decorations(state) {
        const ps = LinePermalinkPluginKey.getState(state) as {
          combined: DecorationSet;
        } | null;
        return ps?.combined ?? DecorationSet.empty;
      },
    },
  });
}

/** Walk the doc once and build all permalink widget decorations. */
function buildWidgetDecorations(doc: ReturnType<typeof doc_type>): DecorationSet {
  const decs: Decoration[] = [];
  doc.descendants((node: any, pos: number) => {
    if (!PERMALINK_BLOCK_TYPES.includes(node.type.name)) return true;
    const id = node.attrs.blockId as string | null;
    if (!id) return false;
    decs.push(
      Decoration.widget(pos + 1, buildPermalinkWidget(id), {
        side: -1,
        key: `pl-${id}`,
        stopEvent: () => true,
      })
    );
    return false;
  });
  return DecorationSet.create(doc, decs);
}
// TypeScript helper — infer doc type from ProseMirror without importing Node directly
function doc_type() { return null as any; }

/** Merge the widget set with the optional cursor-block node decoration. */
function combineSets(doc: ReturnType<typeof doc_type>, widgetSet: DecorationSet, cursorBlockPos: number): DecorationSet {
  if (cursorBlockPos === -1) return widgetSet;
  const cursorNode = doc.nodeAt(cursorBlockPos);
  if (!cursorNode) return widgetSet;
  return widgetSet.add(doc, [
    Decoration.node(cursorBlockPos, cursorBlockPos + cursorNode.nodeSize, { class: "has-permalink-cursor" }),
  ]);
}

/** O(1) cursor block position lookup — just walk up from $head. */
function getCursorBlockPos(state: { selection: any }): number {
  const { selection } = state;
  if (!selection.empty) return -1;
  const $head = selection.$head;
  for (let d = $head.depth; d >= 0; d--) {
    const node = $head.node(d);
    if (PERMALINK_BLOCK_TYPES.includes(node.type.name)) {
      return $head.before(d);
    }
  }
  return -1;
}

const LinePermalinkExtension = Extension.create({
  name: "linePermalink",

  addGlobalAttributes() {
    return [
      {
        types: PERMALINK_BLOCK_TYPES,
        attributes: {
          blockId: {
            default: null,
            parseHTML: (el: HTMLElement) => el.getAttribute("data-block-id"),
            renderHTML: (attrs: Record<string, any>) =>
              attrs.blockId ? { "data-block-id": attrs.blockId } : {},
          },
        },
      },
    ];
  },

  addStorage() {
    return { hashHandler: null as (() => void) | null };
  },

  onCreate() {
    const editor = this.editor;
    // Closure state — avoids putting custom methods on the extension
    let done = false;
    let rafId: number | null = null;

    const schedule = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          if (done) return;
          if (applyBlockHash(editor)) done = true;
        });
      });
    };

    // Store schedule+done refs on storage so onUpdate/onDestroy can reach them
    (this.storage as any)._schedule = schedule;
    (this.storage as any)._isDone = () => done;
    (this.storage as any)._setDone = (v: boolean) => { done = v; };
    (this.storage as any)._cancelRaf = () => { if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; } };

    this.storage.hashHandler = () => {
      done = false;
      schedule();
    };
    window.addEventListener("hashchange", this.storage.hashHandler);
    schedule();
  },

  onDestroy() {
    if (this.storage.hashHandler) {
      window.removeEventListener("hashchange", this.storage.hashHandler);
    }
    (this.storage as any)._cancelRaf?.();
  },

  onUpdate() {
    assignMissingBlockIds(this.editor);
    if (!(this.storage as any)._isDone?.()) {
      (this.storage as any)._schedule?.();
    }
  },

  addProseMirrorPlugins() {
    return [linePermalinkPlugin()];
  },
});


// ── Numbered headings ────────────────────────────────────────────────────────
// Two behaviours in one extension:
//
// 1. AUTO-CONTINUE — when the cursor is at the end of a heading whose text
//    starts with a number pattern (e.g. "1." "2.3." "1.1.2"), pressing Enter
//    inserts a new heading of the same level with the next number prefix.
//
// 2. CSS COUNTER MODE — a class "numbered-headings" on the editor surface
//    activates CSS counters that visually prepend h1/h2/h3/h4 numbers without
//    touching document content.  Toggle persists to localStorage.

/** Parse a leading number prefix like "1." "2.3." "1.1.2." "3" */
function parseHeadingNumberPrefix(text: string): { prefix: string; rest: string } | null {
  const m = text.match(/^(\d+(?:\.\d+)*\.?)\s/);
  if (!m) return null;
  return { prefix: m[1]!, rest: text.slice(m[0]!.length) };
}

/** Increment the last numeric segment: "1.2" → "1.3", "3." → "4." */
function incrementNumberPrefix(prefix: string): string {
  const trailingDot = prefix.endsWith(".");
  const parts = prefix.replace(/\.$/, "").split(".");
  const last = parseInt(parts[parts.length - 1]!, 10);
  parts[parts.length - 1] = String(last + 1);
  return parts.join(".") + (trailingDot ? "." : "");
}

const NumberedHeadingExtension = Extension.create({
  name: "numberedHeading",

  addKeyboardShortcuts() {
    return {
      // Enter at the end of any heading always exits to a new empty paragraph.
      // This covers numbered headings (where the old behaviour continued the
      // numbered sequence) and ensures non-numbered headings also get a clean
      // paragraph exit even if another extension tries to handle it first.
      Enter: () => {
        const { state, view } = this.editor;
        const { $from, empty } = state.selection;

        if (!empty) return false;
        if ($from.parent.type.name !== "heading") return false;
        if ($from.parentOffset !== $from.parent.content.size) return false;

        const paragraphType = state.schema.nodes["paragraph"];
        if (!paragraphType) return false;

        const insertPos = $from.after();
        const tr = state.tr.insert(insertPos, paragraphType.create());
        tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos + 1)));
        view.dispatch(tr);
        return true;
      },
    };
  },
});

const AuthorshipExtension = Extension.create({
  name: "authorship",
  addGlobalAttributes() {
    return [
      {
        types: ["paragraph", "heading", "bulletList", "orderedList", "taskList"],
        attributes: {
          authorId: {
            default: null,
            parseHTML: (element: HTMLElement) => element.getAttribute("data-author-id"),
            renderHTML: (attributes: Record<string, any>) => {
              if (!attributes.authorId) return {};
              return {
                "data-author-id": attributes.authorId,
                class: `has-author author-${attributes.authorId.startsWith("agent") ? "agent" : "human"}`
              };
            }
          }
        }
      }
    ];
  }
});

// Debounces auto-save to avoid hammering the backend on every keystroke
const SAVE_DELAY_MS = 250;
// Duration the "Copied!" toast stays visible after copying a share link
const LINK_COPY_TOAST_MS = 1800;

type EditorMode = "rich-text" | "markdown";

// ── ToolItem — typed shape for toolbar entries ────────────────────────────────
type ToolItem =
  | { id: string; divider: true }
  | { id: string; custom: "table" | "cursorPicker"; divider?: false }
  | {
      id: string;
      icon: React.ReactNode;
      label: string;
      active?: boolean | undefined;
      disabled?: boolean | undefined;
      onClick: () => void | boolean | undefined;
      divider?: false;
      custom?: never;
    };


// CommentItem and DraftComment types are now imported from ./comment-types.js

const defaultLinkSharingPolicy: DocumentLinkSharingPolicy = {
  enabled: false,
  mode: "read_only",
  allowTransitiveSharing: true,
  updatedAt: ""
};

const linkSharingModes: Array<{
  mode: LinkSharingMode;
  label: string;
  detail: string;
}> = [
  {
    mode: "read_only",
    label: "Read only",
    detail: "Anyone with the link can view the document and agent-readable Markdown."
  },
  {
    mode: "read_edit",
    label: "Read + edit",
    detail: "Anyone with the link can view and edit, including agents acting through scoped tools."
  },
  {
    mode: "read_edit_delete",
    label: "Read, edit + delete",
    detail: "Anyone with the link can view, edit, and delete once backend enforcement is wired."
  }
];

// Turndown and custom HTML parsers have been removed in favor of the Rust WASM module bindings.

function TableDimensionSelector({
  onSelect
}: {
  onSelect: (rows: number, cols: number) => void;
}) {
  const [hoveredRow, setHoveredRow] = useState(0);
  const [hoveredCol, setHoveredCol] = useState(0);
  const maxRows = 10;
  const maxCols = 10;

  return (
    <div className="tableDimensionPopover">
      <div className="tableDimensionGrid" onMouseLeave={() => { setHoveredRow(0); setHoveredCol(0); }}>
        {Array.from({ length: maxRows }).map((_, r) => (
          <div key={`row-${r}`} className="tableDimensionRow">
            {Array.from({ length: maxCols }).map((_, c) => (
              <div
                key={`col-${c}`}
                className={`tableDimensionCell ${r <= hoveredRow && c <= hoveredCol ? "active" : ""}`}
                onMouseEnter={() => {
                  setHoveredRow(r);
                  setHoveredCol(c);
                }}
                onClick={() => onSelect(r + 1, c + 1)}
              />
            ))}
          </div>
        ))}
      </div>
      <div className="tableDimensionLabel">
        {hoveredRow >= 0 && hoveredCol >= 0 ? `${hoveredRow + 1} x ${hoveredCol + 1}` : "Insert Table"}
      </div>
    </div>
  );
}


function useElementWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver((entries) => {
      if (entries.length > 0 && entries[0]) {
        setWidth(entries[0].contentRect.width);
      }
    });
    observer.observe(ref.current);
    setWidth(ref.current.getBoundingClientRect().width);
    return () => observer.disconnect();
  }, []);

  return [ref, width] as const;
}

declare global {
  interface Window {
    __INSYNC_CARET_TYPE?: string;
    __INSYNC_CARET_TEXT?: string;
  }
}

// ── Cursor preset definitions ──────────────────────────────────────────────

type CursorPreset = {
  id: string;
  label: string;
  group: "beam" | "shape" | "emoji";
  color?: string;
  emoji?: string;
};

const CURSOR_PRESETS: CursorPreset[] = [
  // Colored beams
  { id: "beam-blue",   label: "Blue",      group: "beam",  color: "#3b82f6" },
  { id: "beam-green",  label: "Green",     group: "beam",  color: "#10b981" },
  { id: "beam-purple", label: "Purple",    group: "beam",  color: "#a855f7" },
  { id: "beam-orange", label: "Orange",    group: "beam",  color: "#f97316" },
  { id: "beam-pink",   label: "Pink",      group: "beam",  color: "#ec4899" },
  { id: "beam-gold",   label: "Gold",      group: "beam",  color: "#fbbf24" },
  // Shapes
  { id: "block",       label: "Block",     group: "shape" },
  { id: "underscore",  label: "Underline", group: "shape" },
  // Emoji
  { id: "pencil",    label: "Pencil",    group: "emoji", emoji: "✏️" },
  { id: "fire",      label: "Fire",      group: "emoji", emoji: "🔥" },
  { id: "lightning", label: "Lightning", group: "emoji", emoji: "⚡" },
  { id: "star",      label: "Star",      group: "emoji", emoji: "⭐" },
  { id: "magic",     label: "Magic",     group: "emoji", emoji: "🪄" },
  { id: "robot",     label: "Robot",     group: "emoji", emoji: "🤖" },
  { id: "sword",     label: "Sword",     group: "emoji", emoji: "🗡️" },
  { id: "ghost",     label: "Ghost",     group: "emoji", emoji: "👻" },
  { id: "crystal",   label: "Crystal",   group: "emoji", emoji: "🔮" },
  { id: "coffee",    label: "Coffee",    group: "emoji", emoji: "☕" },
  { id: "rocket",    label: "Rocket",    group: "emoji", emoji: "🚀" },
  { id: "diamond",   label: "Diamond",   group: "emoji", emoji: "💎" },
];

const BEAM_COLORS: Record<string, string> = {
  "beam-blue":   "#3b82f6",
  "beam-green":  "#10b981",
  "beam-purple": "#a855f7",
  "beam-orange": "#f97316",
  "beam-pink":   "#ec4899",
  "beam-gold":   "#fbbf24",
};

const EMOJI_MAP: Record<string, string> = Object.fromEntries(
  CURSOR_PRESETS.filter(p => p.group === "emoji").map(p => [p.id, p.emoji!])
);

function buildCaretDOM(caretType: string, caretText: string): HTMLElement | null {
  if (caretType === "default") return null;

  // Wrapper: zero-width inline box that rides the text line.
  // height:1em + vertical-align:text-top anchors it to the top of the cap-height.
  // overflow:visible lets children render outside the box.
  const wrapper = document.createElement("span");
  wrapper.style.cssText =
    "display:inline-block;width:0;height:1em;position:relative;overflow:visible;" +
    "vertical-align:text-top;pointer-events:none;user-select:none;";

  const inner = document.createElement("span");
  inner.className = "custom-blinking-caret";
  inner.style.cssText =
    "position:absolute;pointer-events:none;user-select:none;z-index:10;top:0;left:0;";

  if (caretType === "custom" && caretText) {
    // Beam with a floating name tag — like a collaboration cursor
    const color = "#6366f1";
    inner.style.cssText +=
      `width:2px;height:1em;border-radius:1px;` +
      `background:${color};box-shadow:0 0 8px ${color}88;`;
    const tag = document.createElement("span");
    tag.textContent = caretText;
    tag.style.cssText =
      `position:absolute;top:0;left:2px;transform:translateY(-100%);` +
      `background:${color};color:#fff;` +
      `font-size:9px;font-weight:700;letter-spacing:0.04em;` +
      `padding:1px 5px;border-radius:3px 3px 3px 0;` +
      `white-space:nowrap;line-height:1.5;pointer-events:none;user-select:none;`;
    inner.appendChild(tag);
  } else if (caretType in BEAM_COLORS) {
    const color = BEAM_COLORS[caretType]!;
    inner.style.cssText +=
      `width:2px;height:1em;border-radius:1px;` +
      `background:${color};box-shadow:0 0 8px ${color}88;`;
  } else if (caretType === "block") {
    inner.style.cssText +=
      "width:0.55em;height:1em;background:#94a3b8;opacity:0.55;border-radius:1px;";
  } else if (caretType === "underscore") {
    inner.style.cssText +=
      "width:0.7em;height:2px;top:calc(1em - 2px);background:#94a3b8;border-radius:1px;";
  } else {
    // emoji
    const char = EMOJI_MAP[caretType] ?? "";
    if (!char) return null;
    inner.textContent = char;
    inner.style.cssText += "font-size:0.9em;line-height:1;white-space:nowrap;top:0;";
  }

  wrapper.appendChild(inner);
  return wrapper;
}

// ── Table keyboard shortcuts ─────────────────────────────────────────────────
// Ctrl+A inside a table → select all cells via CellSelection
// Arrow keys → move cursor to adjacent cell
const TableKeyboardExtension = Extension.create({
  name: "tableKeyboard",
  addKeyboardShortcuts() {
    const selectAllCells = () => {
      const { state, dispatch } = this.editor.view;
      const { $from } = state.selection;
      // Walk up to find the table node
      let tableStart: number | null = null;
      let tableNode: any = null;
      for (let d = $from.depth; d >= 0; d--) {
        if ($from.node(d).type.name === "table") {
          tableStart = $from.start(d);
          tableNode = $from.node(d);
          break;
        }
      }
      if (tableStart === null || !tableNode) return false;

      // Build a CellSelection spanning entire table
      try {
        // Find first and last cell positions
        let firstCell: number | null = null;
        let lastCell: number | null = null;
        tableNode.forEach((row: any, rowOffset: number) => {
          row.forEach((_cell: any, cellOffset: number) => {
            const pos = tableStart! + 1 + rowOffset + 1 + cellOffset;
            if (firstCell === null) firstCell = pos;
            lastCell = pos;
          });
        });
        if (firstCell === null || lastCell === null) return false;
        const $first = state.doc.resolve(firstCell);
        const $last = state.doc.resolve(lastCell);
        const sel = CellSelection.create(state.doc, $first.pos, $last.pos);
        dispatch(state.tr.setSelection(sel));
        return true;
      } catch { return false; }
    };

    const moveToCell = (dir: "right" | "left" | "up" | "down") => {
      const { state } = this.editor.view;
      if (!this.editor.isActive("table")) return false;
      if (dir === "right" || dir === "down") {
        return this.editor.commands.goToNextCell();
      }
      return this.editor.commands.goToPreviousCell();
    };

    return {
      "Mod-a": selectAllCells,
      // Arrow navigation only when cursor is at cell boundary
      "Tab": () => this.editor.isActive("table") ? this.editor.commands.goToNextCell() : false,
      "Shift-Tab": () => this.editor.isActive("table") ? this.editor.commands.goToPreviousCell() : false,
    };
  },
});

const CustomCaretPluginKey = new PluginKey("customCaret");

const CustomCaretExtension = Extension.create({
  name: "customCaret",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: CustomCaretPluginKey,
        props: {
          decorations(state) {
            const { selection } = state;
            if (!selection.empty) return DecorationSet.empty;
            const caretType = typeof window !== "undefined" ? (window.__INSYNC_CARET_TYPE ?? "default") : "default";
            const caretText = typeof window !== "undefined" ? (window.__INSYNC_CARET_TEXT ?? "") : "";
            if (caretType === "default") return DecorationSet.empty;
            const dom = buildCaretDOM(caretType, caretText);
            if (!dom) return DecorationSet.empty;
            return DecorationSet.create(state.doc, [
              Decoration.widget(selection.head, dom, { side: -1 }),
            ]);
          },
        },
      }),
    ];
  },
});

function CursorPicker({ editor }: { editor: Editor | null }) {
  const [show, setShow] = useState(false);
  const [cursorType, setCursorType] = useState(
    typeof window !== "undefined" ? (window.__INSYNC_CARET_TYPE ?? localStorage.getItem("insync_cursor_type") ?? "default") : "default"
  );
  const [customText, setCustomText] = useState(
    typeof window !== "undefined" ? (window.__INSYNC_CARET_TEXT ?? localStorage.getItem("insync_cursor_text") ?? "") : ""
  );
  const pickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) setShow(false);
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const applyCursor = (type: string, text = "") => {
    setCursorType(type);
    window.__INSYNC_CARET_TYPE = type;
    window.__INSYNC_CARET_TEXT = text;
    localStorage.setItem("insync_cursor_type", type);
    localStorage.setItem("insync_cursor_text", text);

    let styleEl = document.getElementById("custom-caret-style") as HTMLStyleElement | null;
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = "custom-caret-style";
      document.head.appendChild(styleEl);
    }
    styleEl.innerHTML = type !== "default"
      ? `.ProseMirror { caret-color: transparent !important; }
         @keyframes customCaretBlink { 0%,100%{opacity:1} 50%{opacity:0} }
         .custom-blinking-caret { animation: customCaretBlink 1s step-end infinite; }`
      : "";

    setShow(false);
    if (editor) {
      editor.view.dispatch(editor.state.tr);
      editor.commands.focus();
    }
  };

  const beams = CURSOR_PRESETS.filter(p => p.group === "beam");
  const shapes = CURSOR_PRESETS.filter(p => p.group === "shape");
  const emojis = CURSOR_PRESETS.filter(p => p.group === "emoji");

  const panelStyle: React.CSSProperties = {
    position: "absolute", top: "calc(100% + 8px)", left: 0, zIndex: 200,
    background: "var(--bg-glass)", backdropFilter: "blur(16px)",
    border: "1px solid var(--border-color)", borderRadius: "10px", padding: "14px",
    display: "flex", flexDirection: "column", gap: "12px",
    boxShadow: "var(--shadow-lg)", width: "232px",
  };
  const sectionLabel: React.CSSProperties = {
    fontSize: "10px", fontWeight: 700, letterSpacing: "0.08em",
    textTransform: "uppercase", color: "var(--text-secondary)", marginBottom: "6px",
  };
  const optBtn = (active: boolean): React.CSSProperties => ({
    background: active ? "var(--accent-color)" : "transparent",
    color: active ? "#fff" : "var(--text-primary)",
    border: `1px solid ${active ? "var(--accent-color)" : "var(--border-color)"}`,
    borderRadius: "5px", cursor: "pointer", padding: "4px 6px",
    fontSize: "11px", fontWeight: 500, transition: "all 0.12s",
  });

  return (
    <div style={{ position: "relative" }} ref={pickerRef}>
      <ToolbarButton label="Caret Style" onClick={() => setShow(!show)} active={cursorType !== "default"}>
        <MousePointer2 size={18} />
      </ToolbarButton>

      {show && (
        <div style={panelStyle}>
          {/* Reset */}
          <button
            onClick={() => applyCursor("default")}
            style={{ ...optBtn(cursorType === "default"), width: "100%", textAlign: "left", padding: "6px 8px" }}
          >
            ╷ Default cursor
          </button>

          {/* Colored beams */}
          <div>
            <div style={sectionLabel}>Beam</div>
            <div style={{ display: "flex", gap: "5px", flexWrap: "wrap" }}>
              {beams.map(p => (
                <button
                  key={p.id}
                  onClick={() => applyCursor(p.id)}
                  title={p.label}
                  style={{
                    width: 26, height: 26, borderRadius: "5px", cursor: "pointer",
                    border: cursorType === p.id ? `2px solid ${p.color}` : "1px solid var(--border-color)",
                    background: cursorType === p.id ? `${p.color}22` : "transparent",
                    display: "flex", alignItems: "center", justifyContent: "center",
                    boxShadow: cursorType === p.id ? `0 0 6px ${p.color}66` : "none",
                    transition: "all 0.12s",
                  }}
                >
                  <span style={{ width: 2, height: 14, borderRadius: 1, background: p.color, display: "block" }} />
                </button>
              ))}
            </div>
          </div>

          {/* Shapes */}
          <div>
            <div style={sectionLabel}>Shape</div>
            <div style={{ display: "flex", gap: "5px" }}>
              {shapes.map(p => (
                <button key={p.id} onClick={() => applyCursor(p.id)} style={optBtn(cursorType === p.id)}>
                  {p.id === "block" ? "█" : "_"} {p.label}
                </button>
              ))}
            </div>
          </div>

          {/* Emoji grid */}
          <div>
            <div style={sectionLabel}>Emoji</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(6, 1fr)", gap: "4px" }}>
              {emojis.map(p => (
                <button
                  key={p.id}
                  onClick={() => applyCursor(p.id)}
                  title={p.label}
                  style={{
                    fontSize: "16px", lineHeight: 1, padding: "5px 2px",
                    background: cursorType === p.id ? "var(--bg-secondary)" : "transparent",
                    border: cursorType === p.id ? "1px solid var(--accent-color)" : "1px solid transparent",
                    borderRadius: "5px", cursor: "pointer", transition: "all 0.12s",
                  }}
                >
                  {p.emoji}
                </button>
              ))}
            </div>
          </div>

          {/* Custom name tag beam */}
          <div style={{ overflow: "hidden" }}>
            <div style={sectionLabel}>Name tag beam</div>
            <p style={{ fontSize: "10px", color: "var(--text-secondary)", margin: "0 0 6px", lineHeight: 1.4, whiteSpace: "normal" }}>
              Beam with your name as a floating label. A–Z, 0–9, up to 8 chars.
            </p>
            <div style={{ display: "flex", gap: "5px" }}>
              <input
                type="text"
                value={customText}
                onChange={e => setCustomText(e.target.value.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8))}
                placeholder="e.g. Uday"
                maxLength={8}
                style={{
                  flex: 1, padding: "4px 8px", border: "1px solid var(--border-color)",
                  borderRadius: "5px", background: "var(--bg-secondary)",
                  color: "var(--text-primary)", outline: "none", fontSize: "13px",
                  fontFamily: "monospace",
                }}
              />
              <button
                onClick={() => { if (customText) applyCursor("custom", customText); }}
                disabled={!customText}
                style={{
                  background: customText ? "var(--accent-color)" : "var(--bg-secondary)",
                  color: customText ? "#fff" : "var(--text-secondary)",
                  border: "none", borderRadius: "5px", padding: "4px 10px",
                  cursor: customText ? "pointer" : "not-allowed", fontSize: "12px", fontWeight: 600,
                }}
              >
                Set
              </button>
            </div>
            {customText && (
              <div style={{ marginTop: 8, display: "flex", alignItems: "flex-end", gap: 2, opacity: 0.8 }}>
                <span style={{
                  background: "#6366f1", color: "#fff", fontSize: "9px", fontWeight: 700,
                  padding: "1px 5px", borderRadius: "3px 3px 3px 0", letterSpacing: "0.04em",
                  maxWidth: 120, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                  flexShrink: 0,
                }}>
                  {customText}
                </span>
                <span style={{ flexShrink: 0, width: 2, height: 14, background: "#6366f1", borderRadius: 1, boxShadow: "0 0 6px #6366f188" }} />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function blockHasAnchor(editor: Editor | null): boolean {
  if (!editor) return false;
  const { $from } = editor.state.selection;
  const parent = $from.parent;
  let found = false;
  parent.forEach((node) => { if (node.type.name === "anchor") found = true; });
  return found;
}

function getTableBorderStyle(editor: Editor | null): TableBorderStyle {
  if (!editor) return "default";
  const { $from } = editor.state.selection;
  let depth = $from.depth;
  while (depth > 0 && $from.node(depth).type.name !== "table") depth--;
  return ($from.node(depth)?.attrs?.borderStyle as TableBorderStyle) ?? "default";
}

function setTableBorderStyle(editor: Editor, style: TableBorderStyle) {
  const { $from } = editor.state.selection;
  let depth = $from.depth;
  while (depth > 0 && $from.node(depth).type.name !== "table") depth--;
  if ($from.node(depth).type.name !== "table") return;
  const pos = $from.before(depth);
  editor.chain().focus().command(({ tr }) => {
    tr.setNodeMarkup(pos, undefined, { ...$from.node(depth).attrs, borderStyle: style });
    return true;
  }).run();
}

function toggleRowSeparator(editor: Editor) {
  const { $from } = editor.state.selection;
  let depth = $from.depth;
  while (depth > 0 && $from.node(depth).type.name !== "tableRow") depth--;
  if ($from.node(depth).type.name !== "tableRow") return;
  const pos = $from.before(depth);
  const current = $from.node(depth).attrs.separator as boolean;
  editor.chain().focus().command(({ tr }) => {
    tr.setNodeMarkup(pos, undefined, { ...$from.node(depth).attrs, separator: !current });
    return true;
  }).run();
}

function getRowSeparator(editor: Editor | null): boolean {
  if (!editor) return false;
  const { $from } = editor.state.selection;
  let depth = $from.depth;
  while (depth > 0 && $from.node(depth).type.name !== "tableRow") depth--;
  return $from.node(depth)?.attrs?.separator === true;
}

function EditorToolbar({ 
  editor, 
  onAddComment, 
  onToggleSearch,
  searchOpen,
  canvasRef, 
  onToggleSeparator, 
  numberedHeadings, 
  onToggleNumberedHeadings,
  ydoc,
  pendingConnectionFragment,
  setPendingConnectionFragment,
  pickingConnectionStart,
  setPickingConnectionStart,
  setActiveTab
}: Readonly<{
  editor: Editor | null,
  onAddComment: () => void,
  onToggleSearch: () => void,
  searchOpen: boolean,
  canvasRef: React.RefObject<HTMLElement | null>,
  onToggleSeparator: () => void,
  numberedHeadings: boolean,
  onToggleNumberedHeadings: () => void,
  ydoc?: Y.Doc | null,
  pendingConnectionFragment?: any | null,
  setPendingConnectionFragment?: React.Dispatch<React.SetStateAction<any | null>>,
  pickingConnectionStart?: boolean,
  setPickingConnectionStart?: React.Dispatch<React.SetStateAction<boolean>>,
  setActiveTab?: (tab: "connections") => void
}>) {
  // Re-render only when the active marks/node-type change, not on every keystroke.
  // We snapshot a small fingerprint of what the toolbar cares about and skip the
  // setState call (and resulting full toolbar re-render) when nothing changed.
  const [, setTick] = useState(0);
  const toolbarFpRef = useRef("");
  useEffect(() => {
    if (!editor) return;
    const bump = () => {
      const fp = toolbarFingerprint(editor);
      if (fp !== toolbarFpRef.current) {
        toolbarFpRef.current = fp;
        setTick(t => t + 1);
      }
    };
    bump();
    // Stored marks change in transactions without a document/selection update.
    editor.on("transaction", bump);
    return () => { editor.off("transaction", bump); };
  }, [editor]);

  const [modalState, setModalState] = useState<{
    isOpen: boolean;
    type: "link" | "image" | "color" | "highlight" | null;
    url: string;
  }>({ isOpen: false, type: null, url: "" });
  const [imageUploadPreview, setImageUploadPreview] = useState<string | null>(null);
  const [imageUploadDragging, setImageUploadDragging] = useState(false);
  const imageFileInputRef = useRef<HTMLInputElement>(null);

  const [connectionsHelpOpen, setConnectionsHelpOpen] = useState(false);

  const handleModalSubmit = () => {
    if (!editor || !modalState.type) return;
    const url = modalState.url.trim();
    if (modalState.type === "link") {
      if (url === "") editor.chain().focus().extendMarkRange("link").unsetLink().run();
      else editor.chain().focus().extendMarkRange("link").setLink({ href: url }).run();
    } else if (modalState.type === "image") {
      const src = imageUploadPreview ?? (url !== "" ? url : null);
      if (src) editor.chain().focus().setImage({ src }).run();
      setImageUploadPreview(null);
    } else if (modalState.type === "color") {
      if (url) editor.chain().focus().setColor(url).run();
      else editor.chain().focus().unsetColor().run();
    } else if (modalState.type === "highlight") {
      if (url) editor.chain().focus().toggleHighlight({ color: url }).run();
      else editor.chain().focus().unsetHighlight().run();
    }
    setModalState({ isOpen: false, type: null, url: "" });
    editor?.commands.focus();
  };

  const setLink = useCallback(() => {
    if (!editor) return;
    const prev = editor.getAttributes("link").href as string | undefined;
    setModalState({ isOpen: true, type: "link", url: prev ?? "https://" });
  }, [editor]);

  const addImage = useCallback(() => {
    if (!editor) return;
    setModalState({ isOpen: true, type: "image", url: "https://" });
  }, [editor]);

  const applyInlineCode = useCallback(() => {
    if (!editor) return;
    editor.chain().focus().toggleCode().run();
  }, [editor]);

  const applyCodeBlock = useCallback(() => {
    if (!editor) return;
    const chain = editor.chain().focus();
    if (editor.isActive("code")) {
      chain.unsetCode().toggleCodeBlock().run();
      return;
    }
    chain.toggleCodeBlock().run();
  }, [editor]);

  // Custom heading dropdown
  const [headingOpen, setHeadingOpen] = useState(false);
  const [headingPopoverPos, setHeadingPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const headingBtnRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!headingOpen) return;
    const handler = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!headingBtnRef.current?.contains(t) && !(document.getElementById("tbHeadingPopover")?.contains(t)))
        setHeadingOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [headingOpen]);

  // Table size picker
  const [tablePickerOpen, setTablePickerOpen] = useState(false);
  const [tablePickerPos, setTablePickerPos] = useState<{ top: number; left: number } | null>(null);
  const [tableHover, setTableHover] = useState<{ rows: number; cols: number }>({ rows: 0, cols: 0 });
  const tableBtnRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!tablePickerOpen) return;
    const handler = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!tableBtnRef.current?.contains(t) && !(document.getElementById("tbTablePicker")?.contains(t)))
        setTablePickerOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [tablePickerOpen]);

  const inTable = !!editor?.isActive("table");
  const inBlockquote = !!editor?.isActive("blockquote");
  const HEADING_OPTIONS = inBlockquote ? [
    { value: "p", label: "Normal", style: { fontSize: "13px", fontWeight: 400 as const } },
  ] : [
    { value: "p",  label: "Normal",    style: { fontSize: "13px", fontWeight: 400 as const } },
    ...(!inTable ? [
      { value: "h1", label: "Heading 1", style: { fontSize: "17px", fontWeight: 700 as const } },
      { value: "h2", label: "Heading 2", style: { fontSize: "15px", fontWeight: 700 as const } },
    ] : []),
    { value: "h3", label: "Heading 3", style: { fontSize: "13px", fontWeight: 700 as const } },
    { value: "h4", label: "Heading 4", style: { fontSize: "12px", fontWeight: 600 as const } },
    { value: "cb", label: "Code Block", style: { fontSize: "13px", fontWeight: 400 as const, fontFamily: "monospace" } },
  ];
  const activeHeading = editor?.isActive("heading", { level: 1 }) ? "h1"
    : editor?.isActive("heading", { level: 2 }) ? "h2"
    : editor?.isActive("heading", { level: 3 }) ? "h3"
    : editor?.isActive("heading", { level: 4 }) ? "h4"
    : editor?.isActive("codeBlock") ? "cb"
    : "p";
  const activeHeadingLabel = HEADING_OPTIONS.find(o => o.value === activeHeading)?.label ?? "Normal";

  function openHeadingDropdown() {
    const r = headingBtnRef.current?.getBoundingClientRect();
    if (r) {
      const popoverWidth = 160;
      const left = Math.min(r.left, window.innerWidth - popoverWidth - 8);
      setHeadingPopoverPos({ top: r.bottom + 4, left: Math.max(8, left) });
    }
    setHeadingOpen(v => !v);
  }

  function applyHeading(v: string) {
    setHeadingOpen(false);
    if (!editor) return;
    // Save selection before the dropdown click moves focus
    const { from, to } = editor.state.selection;
    if (v === "p") {
      editor.chain().command(({ tr }) => { tr.setSelection(editor.state.selection); return true; })
        .setParagraph().setTextSelection({ from, to }).run();
    } else if (v === "cb") {
      editor.chain().command(({ tr }) => { tr.setSelection(editor.state.selection); return true; })
        .toggleCodeBlock().run();
    } else {
      const level = parseInt(v.slice(1)) as 1|2|3|4;
      editor.chain().command(({ tr }) => { tr.setSelection(editor.state.selection); return true; })
        .setHeading({ level }).setTextSelection({ from, to }).run();
    }
    editor.view.focus();
  }

  const isRowSeparator = getRowSeparator(editor);
  const currentBorderStyle = getTableBorderStyle(editor);

  const [borderDropdownOpen, setBorderDropdownOpen] = useState(false);
  const [borderDropdownPos, setBorderDropdownPos] = useState<{ top: number; left: number } | null>(null);
  const borderBtnRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!borderDropdownOpen) return;
    const handler = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!borderBtnRef.current?.contains(t) && !(document.getElementById("tbBorderPopover")?.contains(t)))
        setBorderDropdownOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [borderDropdownOpen]);

  const BORDER_STYLE_OPTIONS: { value: TableBorderStyle; label: string; desc: string }[] = [
    { value: "default", label: "Default",    desc: "All cell borders" },
    { value: "none",    label: "No borders", desc: "Clean, borderless" },
    { value: "outer",   label: "Outer only", desc: "Table outline only" },
    { value: "dashed",  label: "Dashed",     desc: "Dashed cell borders" },
    { value: "striped", label: "Striped",    desc: "Alternating row tint" },
  ];

  return (
    <>
      <Modal
        isOpen={modalState.isOpen}
        onClose={() => { setModalState({ isOpen: false, type: null, url: "" }); setImageUploadPreview(null); }}
        title={
          modalState.type === "link" ? "Insert Link"
          : modalState.type === "image" ? "Insert Image"
          : modalState.type === "color" ? "Set Text Color"
          : "Set Highlight Color"
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          {modalState.type === "image" ? (
            <>
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <span style={{ fontSize: "12px", fontWeight: 600, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.05em" }}>From URL</span>
                <Input value={modalState.url} onChange={e => setModalState({ ...modalState, url: e.target.value })}
                  placeholder="https://" autoFocus onKeyDown={e => { if (e.key === "Enter") handleModalSubmit(); }} />
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "10px", color: "var(--text-tertiary)", fontSize: "12px" }}>
                <div style={{ flex: 1, height: "1px", background: "var(--border-color)" }} />
                <span>or</span>
                <div style={{ flex: 1, height: "1px", background: "var(--border-color)" }} />
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <span style={{ fontSize: "12px", fontWeight: 600, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.05em" }}>Upload from device</span>
                <input
                  ref={imageFileInputRef}
                  type="file"
                  accept="image/*"
                  className="uploadFileInputHidden"
                  onChange={e => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    const reader = new FileReader();
                    reader.onload = ev => setImageUploadPreview(ev.target?.result as string);
                    reader.readAsDataURL(file);
                  }}
                />
                {imageUploadPreview ? (
                  <div style={{ position: "relative", borderRadius: "8px", overflow: "hidden", border: "2px solid var(--accent-color)" }}>
                    <img src={imageUploadPreview} alt="Preview" style={{ width: "100%", maxHeight: "180px", objectFit: "contain", display: "block", background: "var(--bg-secondary)" }} />
                    <button
                      onClick={() => { setImageUploadPreview(null); if (imageFileInputRef.current) imageFileInputRef.current.value = ""; }}
                      style={{ position: "absolute", top: "6px", right: "6px", background: "rgba(0,0,0,0.6)", border: "none", borderRadius: "50%", width: "22px", height: "22px", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", color: "#fff", fontSize: "13px", lineHeight: 1 }}
                      aria-label="Remove image"
                    >×</button>
                  </div>
                ) : (
                  <label
                    className={`uploadDropzone${imageUploadDragging ? " uploadDropzoneDragging" : ""}`}
                    style={{ textAlign: "center", cursor: "pointer" }}
                    onDragOver={e => { e.preventDefault(); setImageUploadDragging(true); }}
                    onDragLeave={() => setImageUploadDragging(false)}
                    onDrop={e => {
                      e.preventDefault();
                      setImageUploadDragging(false);
                      const file = e.dataTransfer.files?.[0];
                      if (!file || !file.type.startsWith("image/")) return;
                      const reader = new FileReader();
                      reader.onload = ev => setImageUploadPreview(ev.target?.result as string);
                      reader.readAsDataURL(file);
                    }}
                    onClick={() => imageFileInputRef.current?.click()}
                  >
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "8px", pointerEvents: "none" }}>
                      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.5 }}>
                        <rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><polyline points="21 15 16 10 5 21" />
                      </svg>
                      <span style={{ fontSize: "13px" }}>Drop image here or <span style={{ color: "var(--accent-color)", fontWeight: 600 }}>browse</span></span>
                      <span style={{ fontSize: "11px", opacity: 0.5 }}>PNG, JPG, GIF, WebP</span>
                    </div>
                  </label>
                )}
              </div>
            </>
          ) : (
            <Input value={modalState.url}
              onChange={e => setModalState({ ...modalState, url: e.target.value })}
              placeholder={modalState.type === "highlight" || modalState.type === "color" ? "#000000" : "https://"}
              autoFocus onKeyDown={e => { if (e.key === "Enter") handleModalSubmit(); }} />
          )}
          {(modalState.type === "highlight" || modalState.type === "color") && (
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
              {["#ef4444","#f97316","#eab308","#22c55e","#3b82f6","#a855f7","#ec4899","#000000","#ffffff"].map(c => (
                <button key={c} onClick={() => setModalState({ ...modalState, url: c })}
                  style={{ width: 24, height: 24, backgroundColor: c, border: "1px solid #ccc", borderRadius: "50%", cursor: "pointer" }}
                  aria-label={`Select color ${c}`} />
              ))}
            </div>
          )}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
            <Button variant="ghost" onClick={() => { setModalState({ isOpen: false, type: null, url: "" }); setImageUploadPreview(null); editor?.commands.focus(); }}>Cancel</Button>
            <Button variant="primary" onClick={handleModalSubmit}>Save</Button>
          </div>
        </div>
      </Modal>

      {/* ── Single-row toolbar ── */}
      <div id="document-formatting-toolbar" className="editorToolbar" role="toolbar" aria-label="Formatting toolbar">

        {/* 1 · History */}
        <div className="tbSection" data-label="History">
        <div className="tbGroup">
          <TB editor={editor} label="Undo (⌘Z)" disabled={!editor?.can().undo()} onClick={() => editor?.chain().focus().undo().run()}><Undo2 size={15} /></TB>
          <TB editor={editor} label="Redo (⌘⇧Z)" disabled={!editor?.can().redo()} onClick={() => editor?.chain().focus().redo().run()}><Redo2 size={15} /></TB>
        </div>
        </div>

        <span className="tbDivider" />

        {/* 2 · Heading style dropdown + numbered headings toggle */}
        <div className="tbSection" data-label="Style">
        <div className="tbGroup">
          <button
            ref={headingBtnRef}
            className={`tbHeadingBtn${headingOpen ? " open" : ""}`}
            onMouseDown={(event) => {
              event.preventDefault();
              openHeadingDropdown();
            }}
            onClick={(event) => {
              if (event.detail === 0) openHeadingDropdown();
            }}
            type="button"
            data-tooltip="Text style"
          >
            <span className="tbHeadingLabel">{activeHeadingLabel}</span>
            <ChevronDown size={11} className="tbHeadingChevron" />
          </button>
          <TB editor={editor}
            label={numberedHeadings ? "Numbered headings on" : "Number headings"}
            active={numberedHeadings}
            onClick={onToggleNumberedHeadings}
          >
            <Hash size={14} />
          </TB>
        </div>
        </div>

        <span className="tbDivider" />

        {/* 3 · Inline formatting */}
        <div className="tbSection" data-label="Format">
        <div className="tbGroup">
          <TB editor={editor} label="Bold (⌘B)" active={editor?.isActive("bold")} onClick={() => editor?.chain().focus().toggleBold().run()}><Bold size={15} /></TB>
          <TB editor={editor} label="Italic (⌘I)" active={editor?.isActive("italic")} onClick={() => editor?.chain().focus().toggleItalic().run()}><Italic size={15} /></TB>
          <TB editor={editor} label="Underline (⌘U)" active={editor?.isActive("underline")} onClick={() => editor?.chain().focus().toggleUnderline().run()}><UnderlineIcon size={15} /></TB>
          <TB editor={editor} label="Strikethrough" active={editor?.isActive("strike")} onClick={() => editor?.chain().focus().toggleStrike().run()}><Strikethrough size={15} /></TB>
          <TB editor={editor} label="Inline Code" active={editor?.isActive("code")} onClick={applyInlineCode}><Code size={15} /></TB>
          <TB editor={editor} label="Subscript" active={editor?.isActive("subscript")} onClick={() => editor?.chain().focus().toggleSubscript().run()}><SubscriptIcon size={15} /></TB>
          <TB editor={editor} label="Superscript" active={editor?.isActive("superscript")} onClick={() => editor?.chain().focus().toggleSuperscript().run()}><SuperscriptIcon size={15} /></TB>
        </div>
        </div>

        <span className="tbDivider" />

        {/* 4 · Text appearance */}
        <div className="tbSection" data-label="Color & Align">
        <div className="tbGroup">
          <TB editor={editor} label="Text Color" active={!!editor?.getAttributes("textStyle").color} onClick={() => setModalState({ isOpen: true, type: "color", url: editor?.getAttributes("textStyle").color || "#000000" })}><Palette size={15} /></TB>
          <TB editor={editor} label="Highlight" active={editor?.isActive("highlight")} onClick={() => setModalState({ isOpen: true, type: "highlight", url: editor?.getAttributes("highlight").color || "#eab308" })}><Highlighter size={15} /></TB>
          {(() => {
            const aligns = ["left","center","right"] as const;
            const icons = { left: <AlignLeft size={15}/>, center: <AlignCenter size={15}/>, right: <AlignRight size={15}/> };
            const labels = { left: "Align Left", center: "Align Center", right: "Align Right" };
            const cur = aligns.find(a => editor?.isActive({ textAlign: a })) ?? "left";
            const next = aligns[(aligns.indexOf(cur) + 1) % aligns.length]!;
            return <TB editor={editor} label={`${labels[cur]}, click to cycle`} onClick={() => editor?.chain().focus().setTextAlign(next).run()}>{icons[cur]}</TB>;
          })()}
        </div>
        </div>

        <span className="tbDivider" />

        {/* 5 · Lists */}
        <div className="tbSection" data-label="Lists">
        <div className="tbGroup">
          <TB editor={editor} label="Bullet List" active={editor?.isActive("bulletList")} onClick={() => editor?.chain().focus().toggleBulletList().run()}><List size={15} /></TB>
          <TB editor={editor} label="Numbered List" active={editor?.isActive("orderedList")} onClick={() => editor?.chain().focus().toggleOrderedList().run()}><ListOrdered size={15} /></TB>
          <TB editor={editor} label="Checklist" active={editor?.isActive("taskList")} onClick={() => editor?.chain().focus().toggleTaskList().run()}><CheckSquare size={15} /></TB>
        </div>
        </div>

        <span className="tbDivider" />

        {/* 6 · Block elements */}
        <div className="tbSection" data-label="Blocks">
        <div className="tbGroup">
          <TB editor={editor} label="Blockquote" active={editor?.isActive("blockquote")} onClick={() => editor?.chain().focus().toggleBlockquote().run()}><Quote size={15} /></TB>
          <TB editor={editor} label="Code Block" active={editor?.isActive("codeBlock")} onClick={applyCodeBlock}><SquareCode size={15} /></TB>
        </div>
        </div>

        <span className="tbDivider" />

        {/* 8 · Insert */}
        <div className="tbSection" data-label="Insert">
        <div className="tbGroup">
          <TB editor={editor} label="Link (⌘K)" active={editor?.isActive("link")} onClick={setLink}><Link2 size={15} /></TB>
          <TB editor={editor} label="Image" onClick={addImage}><ImageIcon size={15} /></TB>
          <TB editor={editor}
            label={blockHasAnchor(editor) ? "Remove Bookmark" : "Insert Bookmark"}
            active={blockHasAnchor(editor)}
            onClick={() => {
              if (blockHasAnchor(editor)) {
                editor?.chain().focus().removeAnchor().run();
              } else {
                editor?.chain().focus().insertAnchor().run();
              }
            }}
          ><Bookmark size={15} /></TB>
          <button
            ref={tableBtnRef}
            type="button"
            className={`editorTool${editor?.isActive("table") ? " active" : ""}`}
            data-tooltip="Insert Table"
            disabled={!!editor?.isActive("table")}
            onMouseDown={(event) => {
              event.preventDefault();
              const r = tableBtnRef.current?.getBoundingClientRect();
              if (!r) return;
              const tpLeft = Math.max(8, Math.min(r.left, window.innerWidth - 200));
              setTablePickerPos({ top: r.bottom + 4, left: tpLeft });
              setTableHover({ rows: 0, cols: 0 });
              setTablePickerOpen(v => !v);
            }}
            onClick={(event) => {
              if (event.detail === 0) {
                const r = tableBtnRef.current?.getBoundingClientRect();
                if (!r) return;
                const tpLeft = Math.max(8, Math.min(r.left, window.innerWidth - 200));
                setTablePickerPos({ top: r.bottom + 4, left: tpLeft });
                setTableHover({ rows: 0, cols: 0 });
                setTablePickerOpen(v => !v);
              }
            }}
          >
            <TableIcon size={15} />
          </button>
          <TB editor={editor}
            label="Insert Database"
            onClick={() => editor?.chain().focus().insertInlineDatabase().run()}
          >
            <DatabaseIcon size={15} />
          </TB>
        </div>
        </div>

        <span className="tbDivider" />

        {/* 9 · Utilities — right-aligned */}
        <div className="tbSection tbSectionRight" data-label="Tools">
        <div className="tbGroup tbGroupRight">
          <TB editor={editor} label={searchOpen ? "Close find" : "Find and replace"} active={searchOpen} onClick={onToggleSearch}><Search size={15} /></TB>
          <TB editor={editor} label="Clear Formatting" onClick={() => editor?.chain().focus().clearNodes().unsetAllMarks().run()}><Eraser size={15} /></TB>
          
          <div className="tbConnectionsGroup">
            <div className="tbConnectionControl">
              <TB editor={editor}
                label={pendingConnectionFragment ? "Connect Here" : pickingConnectionStart ? "Click a block to start" : "Add Connection"}
                active={!!pendingConnectionFragment || !!pickingConnectionStart}
                onClick={() => {
                  if (!editor || !ydoc || !setActiveTab || !setPendingConnectionFragment || !setPickingConnectionStart) return;
                  if (pendingConnectionFragment) {
                    const toFragment = captureSelectionAsFragment(editor, ydoc);
                    if (!toFragment) return;
                    const connId = `conn-${Date.now().toString(36)}`;
                    const newConn = new Y.Map();
                    newConn.set('fragments', Y.Array.from([pendingConnectionFragment, toFragment]));
                    newConn.set('label', defaultConnectionLabel(editor, pendingConnectionFragment, toFragment));
                    newConn.set('createdBy', 'user');
                    newConn.set('createdAt', new Date().toISOString());
                    ydoc.getMap('connections').set(connId, newConn);
                    setPendingConnectionFragment(null);
                    (editor.storage as any).connections.pendingConnectionFragment = null;
                    editor.view.dispatch(editor.view.state.tr.setMeta(ConnectionsPluginKey, { update: true }));
                    setActiveTab("connections");
                  } else if (pickingConnectionStart) {
                    // Clicking the tool again while picking cancels — the status
                    // strip's Cancel button does the same thing.
                    setPickingConnectionStart(false);
                    (editor.storage as any).connections.pickingFirstByClick = false;
                    editor.view.dispatch(editor.view.state.tr.setMeta(ConnectionsPluginKey, { update: true }));
                  } else if (!editor.state.selection.empty) {
                    // A selection is already made — start from it directly, same
                    // as before.
                    const fromFragment = captureSelectionAsFragment(editor, ydoc);
                    if (!fromFragment) return;
                    setPendingConnectionFragment(fromFragment);
                    (editor.storage as any).connections.pendingConnectionFragment = fromFragment;
                    editor.view.dispatch(editor.view.state.tr.setMeta(ConnectionsPluginKey, { update: true }));
                  } else {
                    // Nothing selected — let the user just click any block to
                    // pick the first endpoint instead of forcing a selection.
                    setPickingConnectionStart(true);
                    (editor.storage as any).connections.pickingFirstByClick = true;
                    editor.view.dispatch(editor.view.state.tr.setMeta(ConnectionsPluginKey, { update: true }));
                  }
                }}
              >
                <Waypoints size={15} />
              </TB>
              <button
                type="button"
                className="tbConnectionsHelp"
                aria-label="What are Connections?"
                title="What are Connections?"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setConnectionsHelpOpen(true)}
              >
                <HelpCircle size={11} />
              </button>
            </div>
            {(pendingConnectionFragment || pickingConnectionStart) && (
              <TB editor={editor}
                label="Cancel Connection"
                onClick={() => {
                  if (!editor || !setPendingConnectionFragment || !setPickingConnectionStart) return;
                  setPendingConnectionFragment(null);
                  setPickingConnectionStart(false);
                  (editor.storage as any).connections.pendingConnectionFragment = null;
                  (editor.storage as any).connections.pickingFirstByClick = false;
                  editor.view.dispatch(editor.view.state.tr.setMeta(ConnectionsPluginKey, { update: true }));
                }}
              >
                <X size={13} />
              </TB>
            )}
          </div>

          <TB editor={editor} label="Add Comment" onClick={onAddComment}><MessageSquarePlus size={15} /></TB>
          <CursorPicker editor={editor} />
        </div>
        </div>

      </div>{/* editorToolbar */}

      <Modal isOpen={connectionsHelpOpen} onClose={() => setConnectionsHelpOpen(false)} title="About Connections">
        <div className="p-4">
          <p style={{ fontSize: '14px', color: 'var(--text-secondary, #666)', marginBottom: '16px' }}>Connections allow you to link multiple sections of text together within your document.</p>
          <ol style={{ paddingLeft: '20px', fontSize: '14px', color: 'var(--text-secondary, #666)', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <li>Click the <strong>Add Connection</strong> <Waypoints size={12} style={{ display: 'inline' }}/> icon — or select some text first to connect from that exact selection.</li>
            <li>Click any block in the document to set the first endpoint (skip this if you already selected text), then click another block to connect them.</li>
            <li>A line will appear between the two sections, and you can view and name your connections in the sidebar.</li>
          </ol>
        </div>
      </Modal>

      {/* ── Contextual table toolbar — visible only when cursor is inside a table ── */}
      {editor?.isActive("table") && (
        <div className="tbTableContextBar" role="toolbar" aria-label="Table options">
          <span className="tbTableContextLabel"><TableIcon size={12} />Table</span>
          <span className="tbDivider" />
          <div className="tbGroup">
            <TB editor={editor} label="Add row above" onClick={() => editor.chain().focus().addRowBefore().run()}><Rows3 size={14} /></TB>
            <TB editor={editor} label="Add row below" onClick={() => editor.chain().focus().addRowAfter().run()}><Rows3 size={14} /></TB>
            <TB editor={editor} label="Delete row" onClick={() => editor.chain().focus().deleteRow().run()}><PanelBottomClose size={14} /></TB>
          </div>
          <span className="tbDivider" />
          <div className="tbGroup">
            <TB editor={editor} label="Add column before" onClick={() => editor.chain().focus().addColumnBefore().run()}><Columns3 size={14} /></TB>
            <TB editor={editor} label="Add column after" onClick={() => editor.chain().focus().addColumnAfter().run()}><Columns3 size={14} /></TB>
            <TB editor={editor} label="Delete column" onClick={() => editor.chain().focus().deleteColumn().run()}><PanelLeftClose size={14} /></TB>
          </div>
          <span className="tbDivider" />
          <div className="tbGroup">
            <TB editor={editor} label="Toggle header row" onClick={() => editor.chain().focus().toggleHeaderRow().run()}><TableRowsSplit size={14} /></TB>
            <TB editor={editor} label="Merge cells" onClick={() => editor.chain().focus().mergeCells().run()}><TableCellsMerge size={14} /></TB>
            <TB editor={editor} label="Split cell" onClick={() => editor.chain().focus().splitCell().run()}><TableCellsSplit size={14} /></TB>
          </div>
          <span className="tbDivider" />
          <div className="tbGroup">
            <TB editor={editor} label="Row separator" active={isRowSeparator} onClick={() => editor && toggleRowSeparator(editor)}><SeparatorHorizontal size={14} /></TB>
          </div>
          <span className="tbDivider" />
          {/* Border style dropdown */}
          <div className="tbGroup">
            <button
              ref={borderBtnRef}
              className={`tbHeadingBtn${borderDropdownOpen ? " open" : ""}`}
              style={{ minWidth: 72, fontSize: 11 }}
              onMouseDown={(event) => {
                event.preventDefault();
                const r = borderBtnRef.current?.getBoundingClientRect();
                if (r) {
                  const bdLeft = Math.max(8, Math.min(r.left, window.innerWidth - 196));
                  setBorderDropdownPos({ top: r.bottom + 4, left: bdLeft });
                }
                setBorderDropdownOpen(v => !v);
              }}
              onClick={(event) => {
                if (event.detail === 0) {
                  const r = borderBtnRef.current?.getBoundingClientRect();
                  if (r) {
                    const bdLeft = Math.max(8, Math.min(r.left, window.innerWidth - 196));
                    setBorderDropdownPos({ top: r.bottom + 4, left: bdLeft });
                  }
                  setBorderDropdownOpen(v => !v);
                }
              }}
              type="button"
              data-tooltip="Table border style"
            >
              <span className="tbHeadingLabel">{BORDER_STYLE_OPTIONS.find(o => o.value === currentBorderStyle)?.label ?? "Default"}</span>
              <ChevronDown size={11} className="tbHeadingChevron" />
            </button>
          </div>
          <span className="tbDivider" />
          <TB editor={editor} label="Delete table" onClick={() => editor.chain().focus().deleteTable().run()}><Trash2 size={13} /></TB>
        </div>
      )}

      {/* Table size picker portal */}
      {tablePickerOpen && tablePickerPos && (
        <div
          id="tbTablePicker"
          className="tbTablePicker"
          style={{ position: "fixed", top: tablePickerPos.top, left: tablePickerPos.left }}
          onMouseLeave={() => setTableHover({ rows: 0, cols: 0 })}
        >
          <div className="tbTablePickerLabel">
            {tableHover.rows > 0 && tableHover.cols > 0
              ? `${tableHover.rows} × ${tableHover.cols} table`
              : "Select table size"}
          </div>
          <div className="tbTablePickerGrid">
            {Array.from({ length: 8 }, (_, ri) =>
              Array.from({ length: 10 }, (_, ci) => (
                <div
                  key={`${ri}-${ci}`}
                  className={`tbTablePickerCell${ri < tableHover.rows && ci < tableHover.cols ? " hover" : ""}`}
                  onMouseEnter={() => setTableHover({ rows: ri + 1, cols: ci + 1 })}
                  onMouseDown={e => {
                    e.preventDefault();
                    if (tableHover.rows > 0 && tableHover.cols > 0) {
                      editor?.chain().focus().insertTable({ rows: tableHover.rows, cols: tableHover.cols, withHeaderRow: true }).run();
                    }
                    setTablePickerOpen(false);
                  }}
                />
              ))
            )}
          </div>
        </div>
      )}

      {/* Heading dropdown portal — fixed position to escape toolbar stacking context */}
      {headingOpen && headingPopoverPos && (
        <div
          id="tbHeadingPopover"
          className="tbHeadingPopover"
          style={{ position: "fixed", top: headingPopoverPos.top, left: headingPopoverPos.left }}
        >
          {HEADING_OPTIONS.map(opt => (
            <button
              key={opt.value}
              className={`tbHeadingOption${activeHeading === opt.value ? " active" : ""}`}
              style={opt.style}
              onMouseDown={e => { e.preventDefault(); applyHeading(opt.value); }}
              type="button"
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}

      {/* Border style dropdown portal */}
      {borderDropdownOpen && borderDropdownPos && editor && (
        <div
          id="tbBorderPopover"
          className="tbHeadingPopover"
          style={{ position: "fixed", top: borderDropdownPos.top, left: borderDropdownPos.left, minWidth: 180 }}
        >
          {BORDER_STYLE_OPTIONS.map(opt => (
            <button
              key={opt.value}
              className={`tbHeadingOption tbBorderOption${currentBorderStyle === opt.value ? " active" : ""}`}
              onMouseDown={e => {
                e.preventDefault();
                setTableBorderStyle(editor, opt.value);
                setBorderDropdownOpen(false);
              }}
              type="button"
            >
              <span className="tbBorderOptionLabel">{opt.label}</span>
              <span className="tbBorderOptionDesc">{opt.desc}</span>
            </button>
          ))}
        </div>
      )}

      {/* Document-wide right-click context menu — rendered here so it has access to setLink / addImage */}
      {editor && (
        <DocumentContextMenu
          editor={editor}
          canvasRef={canvasRef}
          onAddComment={onAddComment}
          onToggleSeparator={onToggleSeparator}
          onSetLink={setLink}
          onAddImage={addImage}
        />
      )}
    </>
  );
}

function DocumentSearchBar({
  activeIndex,
  canReplace,
  matchCount,
  onClose,
  onNext,
  onPrevious,
  onReplaceAll,
  onReplaceCurrent,
  query,
  replaceQuery,
  searchInputRef,
  setQuery,
  setReplaceQuery,
}: Readonly<{
  activeIndex: number;
  canReplace: boolean;
  matchCount: number;
  onClose: () => void;
  onNext: () => void;
  onPrevious: () => void;
  onReplaceAll: () => void;
  onReplaceCurrent: () => void;
  query: string;
  replaceQuery: string;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  setQuery: (value: string) => void;
  setReplaceQuery: (value: string) => void;
}>) {
  const resultLabel = query.trim()
    ? (matchCount > 0 ? `${activeIndex + 1} of ${matchCount}` : "No results")
    : "Type to search";

  return (
    <div className="documentSearchBar" role="search" aria-label="Find and replace in document">
      <div className="documentSearchHeader">
        <span className="documentSearchTitle">
          <Search size={14} />
          Find and replace
        </span>
        <span className={`documentSearchCount${matchCount === 0 && query.trim() ? " empty" : ""}`}>
          {resultLabel}
        </span>
        <button type="button" className="documentSearchClose" onClick={onClose} aria-label="Close find and replace">
          <X size={14} />
        </button>
      </div>

      <div className="documentSearchRows">
        <div className="documentSearchRow">
          <label className="documentSearchLabel" htmlFor="document-search-find">Find</label>
          <div className="documentSearchField">
            <Search size={14} className="documentSearchIcon" />
            <input
              id="document-search-find"
              ref={searchInputRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  if (event.shiftKey) onPrevious();
                  else onNext();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  onClose();
                }
              }}
              placeholder="Find in document"
              aria-label="Find text"
            />
          </div>
          <div className="documentSearchNav" aria-label="Search navigation">
            <button type="button" onClick={onPrevious} disabled={matchCount === 0} title="Previous match">
              <ChevronUp size={14} />
            </button>
            <button type="button" onClick={onNext} disabled={matchCount === 0} title="Next match">
              <ChevronDown size={14} />
            </button>
          </div>
        </div>

        <div className="documentSearchRow">
          <label className="documentSearchLabel" htmlFor="document-search-replace">Replace</label>
          <div className="documentSearchReplace">
            <input
              id="document-search-replace"
              value={replaceQuery}
              onChange={(event) => setReplaceQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  onReplaceCurrent();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  onClose();
                }
              }}
              placeholder="Replace with"
              aria-label="Replacement text"
              disabled={!canReplace}
              title={canReplace ? "Replacement text" : "You need editor access to replace text"}
            />
            <button type="button" onClick={onReplaceCurrent} disabled={!canReplace || matchCount === 0}>
              Replace
            </button>
            <button type="button" onClick={onReplaceAll} disabled={!canReplace || matchCount === 0}>
              Replace all
            </button>
            {!canReplace && (
              <span className="documentSearchPermission">View only</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function LinkSharingPanel({
  copied,
  documentId,
  documentTitle,
  onClose,
  onCopyLink,
  onUpdatePolicy,
  policy,
  shareUrl,
  onCollaboratorAdded
}: Readonly<{
  copied: boolean;
  documentId: string;
  documentTitle: string;
  onClose: () => void;
  onCopyLink: () => void;
  onUpdatePolicy: (patch: Partial<DocumentLinkSharingPolicy>) => void;
  policy: DocumentLinkSharingPolicy;
  shareUrl: string;
  onCollaboratorAdded?: (collaborator: any) => void;
}>) {
  const [searchQuery, setSearchQuery] = useState("");
  const [pool, setPool] = useState<any[]>([]);
  const [isAdding, setIsAdding] = useState(false);

  useEffect(() => {
    authFetch(apiUrl("/api/auth/pool")).then(res => {
      if (res.ok) {
        res.json().then(data => setPool(data.pool || []));
      }
    });
  }, []);

  const handleAddCollaborator = async (user: any) => {
    setIsAdding(true);
    try {
      const colors = ["#ef4444", "#f97316", "#eab308", "#22c55e", "#3b82f6", "#a855f7", "#ec4899"];
      const randomColor = colors[Math.floor(Math.random() * colors.length)];

      const res = await authFetch(apiUrl(`/api/documents/${documentId}/collaborators`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: user.userId,
          displayName: user.displayName,
          role: "editor",
          avatarColor: randomColor
        })
      });

      if (res.ok) {
        const data = await res.json();
        if (onCollaboratorAdded) {
          onCollaboratorAdded(data.collaborator);
        }
        setSearchQuery("");
      }
    } finally {
      setIsAdding(false);
    }
  };

  const filteredPool = pool.filter(u => u.displayName.toLowerCase().includes(searchQuery.toLowerCase()) || u.userId.toLowerCase().includes(searchQuery.toLowerCase()));
  const activeMode = linkSharingModes.find((option) => option.mode === policy.mode) ?? linkSharingModes[0]!;

  return (
    <aside className="accessPanel" aria-label="Share document">

      {/* ── Header ── */}
      <div className="sharePanelHeader">
        <h2 className="sharePanelTitle">Share "{documentTitle}"</h2>
        <button type="button" className="accessCloseButton" aria-label="Close" onClick={onClose}>
          <X size={18} />
        </button>
      </div>

      {/* ── Invite people (top action) ── */}
      <div className="shareInviteRow">
        <input
          type="text"
          className="shareInviteInput"
          placeholder="Add people or agents by name…"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
        />
        {searchQuery && (
          <div className="shareInviteDropdown">
            {filteredPool.length > 0 ? (
              filteredPool.map(user => (
                <button
                  key={user.userId}
                  type="button"
                  className="shareInviteOption"
                  disabled={isAdding}
                  onClick={() => handleAddCollaborator(user)}
                >
                  <span className="shareInviteAvatar">{user.displayName.charAt(0).toUpperCase()}</span>
                  <span className="shareInviteInfo">
                    <span className="shareInviteName">{user.displayName}</span>
                    <span className="shareInviteId">{user.userId}</span>
                  </span>
                  <span className="shareInviteRole">{user.role}</span>
                </button>
              ))
            ) : (
              <div className="shareInviteEmpty">No matches found</div>
            )}
          </div>
        )}
      </div>

      {/* ── Link sharing ── */}
      <div className="shareLinkSection">
        <div className="shareLinkRow">
          <div className="shareLinkIcon">
            <Link2 size={16} />
          </div>
          <div className="shareLinkMeta">
            <span className="shareLinkLabel">Anyone with the link</span>
            <span className="shareLinkSub">
              {policy.enabled ? activeMode.label : "Link sharing is off"}
            </span>
          </div>
          <div className="shareLinkControls">
            {policy.enabled && (
              <select
                className="shareModeSelect"
                value={policy.mode}
                onChange={(e) => onUpdatePolicy({ mode: e.target.value as LinkSharingMode })}
              >
                {linkSharingModes.map(opt => (
                  <option key={opt.mode} value={opt.mode}>{opt.label}</option>
                ))}
              </select>
            )}
            <label className="shareToggleLabel">
              <input
                type="checkbox"
                className="shareToggleInput"
                checked={policy.enabled}
                onChange={(e) => onUpdatePolicy({ enabled: e.target.checked })}
              />
              <span className="shareToggleTrack">
                <span className="shareToggleThumb" />
              </span>
            </label>
          </div>
        </div>

        {policy.enabled && (
          <p className="shareModeHint">{activeMode.detail}</p>
        )}

        <div className="shareCopyRow">
          <span className="shareCopyUrl">{shareUrl || "URL unavailable"}</span>
          <button
            type="button"
            className={`shareCopyBtn${copied ? " copied" : ""}`}
            disabled={!shareUrl || !policy.enabled}
            onClick={onCopyLink}
          >
            {copied ? <><Check size={14} /> Copied</> : <><Copy size={14} /> Copy link</>}
          </button>
        </div>
      </div>

      {/* ── Advanced access ── */}
      <div className="sharePanelActions">
        <button
          type="button"
          className="shareAdvancedBtn"
          onClick={() => {
            window.location.href = `/dashboard/access?documentId=${encodeURIComponent(documentId)}`;
          }}
        >
          <Settings size={14} />
          <span>Advanced access control</span>
          <ArrowRight size={13} className="shareAdvancedArrow" />
        </button>
      </div>

      {/* ── Footer ── */}
      <div className="sharePanelFooter">
        <ShieldCheck size={13} />
        <span>Access is enforced by the MCP layer. Audit log records all changes.</span>
      </div>
    </aside>
  );
}

// ── EventCard ─────────────────────────────────────────────────────────────────
// Shared card shell for both the comments tab and history tab.
// Pass actions/hooks only for editable comment cards; omit for read-only history.

type EventCardActions = {
  isEditing: boolean;
  editText: string;
  isResolved: boolean;
  isDeleting: boolean;
  isRetrying: boolean;
  deleteFailed: boolean;
  canDelete: boolean;
  onUpdateEditText: (text: string) => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onStartEdit: () => void;
  onResolve: () => void;
  onDelete: () => void;
  onRetry: () => void;
  onDiscard: () => void;
  hasPendingPayload: boolean;
  status?: string | undefined;
  onReply: (text: string) => void;
  replies: ReplyItem[];
  onNavigate: () => void;
  onToggleReaction?: (emoji: string) => void;
  reactions?: Record<string, string[]>;
};

// ── Comment scroll minimap ─────────────────────────────────────────────────
function CommentScrollMinimap({
  editor,
  submittedCommentIds,
  activeCommentId,
  onJump,
}: {
  editor: Editor | null;
  submittedCommentIds: Set<string>;
  activeCommentId: string | null;
  onJump: (commentId: string) => void;
}) {
  const [markers, setMarkers] = React.useState<Array<{ id: string; ratio: number }>>([]);

  React.useEffect(() => {
    function compute() {
      const canvas = globalThis.document?.querySelector<HTMLElement>(".editorCanvas");
      if (!canvas || !editor) return;
      const canvasH = canvas.scrollHeight;
      if (canvasH <= 0) return;
      const canvasRect = canvas.getBoundingClientRect();
      const result: Array<{ id: string; ratio: number }> = [];
      submittedCommentIds.forEach(id => {
        const anchor = getCommentConnectorAnchor(editor, id, canvasRect);
        if (!anchor) return;
        result.push({ id, ratio: Math.min(1, Math.max(0, (anchor.y + canvas.scrollTop) / canvasH)) });
      });
      setMarkers(result);
    }

    compute();
    const canvas = globalThis.document?.querySelector<HTMLElement>(".editorCanvas");
    const ro = new ResizeObserver(compute);
    if (canvas) ro.observe(canvas);
    canvas?.addEventListener("scroll", compute, { passive: true });
    return () => {
      ro.disconnect();
      canvas?.removeEventListener("scroll", compute);
    };
  }, [editor, submittedCommentIds, activeCommentId]);

  if (markers.length === 0) return null;

  return (
    <div className="commentMinimap" title="Comment locations — click to jump">
      {markers.map(({ id, ratio }) => (
        <button
          key={id}
          type="button"
          className={`commentMinimapDot${id === activeCommentId ? " active" : ""}`}
          style={{ top: `${ratio * 100}%` }}
          onClick={() => onJump(id)}
          aria-label="Jump to comment"
        />
      ))}
    </div>
  );
}

// ── Emoji picker ───────────────────────────────────────────────────────────

/** Resolve a reaction's raw userId into a display name — "You" for the
 * current user, otherwise looked up from the live collaborators list
 * (human displayName or agent agentName), falling back to the raw id. */
function resolveReactorName(userId: string, collaborators: any[], currentUserId: string): string {
  if (userId === currentUserId) return "You";
  const human = collaborators.find(c => c.type === "human" && c.id === userId);
  if (human?.displayName) return human.displayName;
  const agent = collaborators.find(c => c.type === "agent" && c.id === userId);
  if (agent?.agentName) return agent.agentName;
  return userId;
}

const REACTION_PILLS_VISIBLE_MAX = 3;

function CommentReactionPills({
  reactions,
  onToggle,
  collaborators = [],
}: {
  reactions: Record<string, string[]>;
  onToggle: (emoji: string) => void;
  collaborators?: any[];
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  // Removing your own reaction is a two-step confirm: the first click on a
  // pill you've reacted to just arms it (flips the pill to a "Remove"
  // affordance) so a stray click never silently deletes a reaction; a
  // second click on the same armed pill actually removes it.
  const [confirmRemoveEmoji, setConfirmRemoveEmoji] = useState<string | null>(null);
  const confirmRemoveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const armRemoveConfirm = useCallback((emoji: string) => {
    if (confirmRemoveTimerRef.current !== null) clearTimeout(confirmRemoveTimerRef.current);
    setConfirmRemoveEmoji(emoji);
    confirmRemoveTimerRef.current = setTimeout(() => setConfirmRemoveEmoji(null), 3000);
  }, []);
  useEffect(() => () => {
    if (confirmRemoveTimerRef.current !== null) clearTimeout(confirmRemoveTimerRef.current);
  }, []);

  const wrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!detailsOpen && confirmRemoveEmoji === null) return;
    const handler = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) {
        setDetailsOpen(false);
        setConfirmRemoveEmoji(null);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [detailsOpen, confirmRemoveEmoji]);

  const currentUserId =
    typeof window !== "undefined"
      ? localStorage.getItem("insync_user_id") || "demo-user"
      : "demo-user";

  const existingEmojis = Object.keys(reactions).filter(e => (reactions[e]?.length ?? 0) > 0);
  if (existingEmojis.length === 0) return null;

  // Object key order on `reactions` reflects insertion order — a new emoji
  // type is always appended when first reacted with, so the most recently
  // added reaction types are the last keys. Show those in the fixed pill
  // slots and push the older reaction types into the overflow cluster.
  const visibleEmojis = existingEmojis.slice(-REACTION_PILLS_VISIBLE_MAX);
  const overflowEmojis = existingEmojis.slice(0, Math.max(0, existingEmojis.length - REACTION_PILLS_VISIBLE_MAX));

  // Group reactions by user so the expanded panel can show "this person
  // reacted with these emojis" rather than the raw emoji → userIds shape.
  const byUser = new Map<string, string[]>();
  for (const emoji of existingEmojis) {
    for (const userId of reactions[emoji] ?? []) {
      if (!byUser.has(userId)) byUser.set(userId, []);
      byUser.get(userId)!.push(emoji);
    }
  }
  const userRows = Array.from(byUser.entries())
    .map(([userId, emojis]) => ({
      userId,
      name: resolveReactorName(userId, collaborators, currentUserId),
      emojis,
    }))
    .sort((a, b) => (a.userId === currentUserId ? -1 : b.userId === currentUserId ? 1 : a.name.localeCompare(b.name)));

  const totalReactions = userRows.length;

  const renderEmojiIcon = (emoji: string, size: number) =>
    LUCIDE_EMOJI_MAP[emoji] ? React.createElement(LUCIDE_EMOJI_MAP[emoji], { size }) : <span>{emoji}</span>;

  return (
    <div className="commentReactionWrap" ref={wrapRef}>
      <div className="commentReactionBar">
        {visibleEmojis.map(emoji => {
          const users = reactions[emoji] ?? [];
          const hasReacted = users.includes(currentUserId);
          const isArmed = confirmRemoveEmoji === emoji;
          return (
            <button
              key={emoji}
              type="button"
              className={`reactionPill${hasReacted ? " active" : ""}${isArmed ? " confirmRemove" : ""}`}
              onClick={(e) => {
                e.stopPropagation();
                // The panel shows who reacted either way, whether this
                // click is just viewing, arming a removal, or confirming
                // one — it should never be the thing that hides it.
                setDetailsOpen(true);
                if (isArmed) {
                  onToggle(emoji);
                  setConfirmRemoveEmoji(null);
                  if (confirmRemoveTimerRef.current !== null) clearTimeout(confirmRemoveTimerRef.current);
                  return;
                }
                if (hasReacted) {
                  armRemoveConfirm(emoji);
                } else if (confirmRemoveEmoji !== null) {
                  // Clicking elsewhere in the bar disarms whichever other
                  // pill was mid-confirm, rather than leaving it silently
                  // armed until its timeout.
                  setConfirmRemoveEmoji(null);
                }
              }}
              aria-expanded={detailsOpen}
              title={hasReacted ? (isArmed ? "Click again to remove your reaction" : "You reacted — click to remove") : "Show who reacted"}
            >
              {isArmed ? (
                <span className="reactionRemoveLabel">Remove</span>
              ) : (
                <>
                  {renderEmojiIcon(emoji, 12)}
                  <span className="reactionCount">{users.length}</span>
                </>
              )}
            </button>
          );
        })}
        {overflowEmojis.length > 0 && (
          <button
            type="button"
            className="reactionStackCluster"
            onClick={(e) => { e.stopPropagation(); setDetailsOpen(true); setConfirmRemoveEmoji(null); }}
            aria-expanded={detailsOpen}
            title="Show all reactions"
          >
            <span className="reactionStackIcons">
              {overflowEmojis.slice(0, 3).map(emoji => (
                <span key={emoji} className="reactionStackIcon">{renderEmojiIcon(emoji, 9)}</span>
              ))}
            </span>
            <span className="reactionStackMore">+{overflowEmojis.reduce((n, e) => n + (reactions[e]?.length ?? 0), 0)}</span>
          </button>
        )}
      </div>

      {detailsOpen && (
        <div className="commentReactionDetails" onClick={(e) => e.stopPropagation()}>
          <div className="commentReactionDetailsHeader">
            <span>{totalReactions} reaction{totalReactions !== 1 ? "s" : ""}</span>
            <button type="button" className="commentReactionDetailsClose" onClick={() => { setDetailsOpen(false); setConfirmRemoveEmoji(null); }} aria-label="Hide reaction details">
              <X size={11} />
            </button>
          </div>
          <div className="commentReactionSummaryRow">
            {existingEmojis.map(emoji => (
              <span key={emoji} className="reactionSummaryChip">
                {renderEmojiIcon(emoji, 11)}
                <span>{reactions[emoji]?.length ?? 0}</span>
              </span>
            ))}
          </div>
          <div className="commentReactionUserList">
            {userRows.map(row => (
              <div key={row.userId} className="commentReactionUserRow">
                <span className="commentReactionUserName">{row.name}</span>
                <span className="commentReactionUserEmojis">
                  {row.emojis.map((emoji, i) => <span key={i}>{renderEmojiIcon(emoji, 12)}</span>)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function EventCard({
  event,
  isActive,
  actions,
}: {
  event: CommentItem;
  isActive: boolean;
  actions?: EventCardActions;
}) {
  const classNames = [
    "historyEvent",
    event.type,
    isActive ? "active" : "",
    actions?.isResolved ? "resolved" : "",
  ].filter(Boolean).join(" ");

  return (
    <div key={event.id} data-event-id={event.id} className={classNames}>
      <div className="historyEventHeader">
        <span className="historyEventAuthor" style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
          {event.type === "agent" ? <Bot size={12} /> : <User size={12} />}
          {event.name}
        </span>
        <span className="historyEventTime">{event.time}</span>
      </div>

      {actions?.isEditing ? (
        <div className="commentEditBlock">
          <textarea
            className="commentTextarea"
            rows={3}
            autoFocus
            value={actions.editText}
            onChange={(e) => actions.onUpdateEditText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") actions.onCancelEdit();
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) actions.onSaveEdit();
            }}
          />
          <div className="commentInputActions">
            <button type="button" className="commentCancelBtn" onClick={actions.onCancelEdit}>Cancel</button>
            <button
              type="button"
              className="commentSubmitBtn"
              disabled={!actions.editText.trim()}
              onClick={actions.onSaveEdit}
            >
              Save
            </button>
          </div>
        </div>
      ) : (
        (event as any).diff ? (
          <div className="historyDiff">
            {((event as any).diff as Array<{ operation: "insert" | "delete" | "equal"; value: string }>)
              .filter(d => d.operation !== 'equal')
              .map((d, i) => (
                <div key={i} className={`diffLine diffLine--${d.operation}`}>
                  <span className="diffMarker">{d.operation === 'insert' ? '+' : '−'}</span>
                  <span className="diffText">{d.value.trimEnd()}</span>
                </div>
              ))}
          </div>
        ) : (
          <p className="historyEventAction">{event.action}</p>
        )
      )}

      {actions && !actions.isEditing && actions.canDelete && event.status !== "pending" && event.status !== "failed" && (
        <div className="commentActionsRow">
          <button type="button" className="commentResolveBtn" onClick={actions.onResolve}>
            {actions.isResolved ? "Reopen" : "Resolve"}
          </button>
          <button type="button" className="commentEditActionBtn" onClick={actions.onStartEdit} title="Edit comment">
            <Pencil size={12} />
          </button>
          <button
            type="button"
            className="commentDeleteBtn"
            disabled={actions.isDeleting}
            onClick={actions.onDelete}
          >
            {actions.isDeleting ? "Deleting..." : "Delete"}
          </button>
          {actions.deleteFailed && <span className="commentDeleteError">Delete failed</span>}
        </div>
      )}

      {actions && event.status && (
        <div className="commentStatusRow">
          <span className={`commentStatusBadge ${event.status}`}>
            {event.status === "pending" ? "Saving..." : event.status === "failed" ? "Not saved" : null}
          </span>
          {event.status === "failed" && actions.hasPendingPayload && (
            <>
              <button
                type="button"
                className="commentRetryBtn"
                disabled={actions.isRetrying}
                onClick={actions.onRetry}
              >
                {actions.isRetrying ? "Retrying..." : "Retry"}
              </button>
              <button
                type="button"
                className="commentRetryBtn"
                disabled={actions.isRetrying}
                onClick={actions.onDiscard}
              >
                Discard
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ── Comment body renderer — wraps @mentions as highlight pills ────────────
function renderCommentBody(body: string): React.ReactNode {
  const parts = body.split(/(@\w+(?:\s+\w+)?)/g);
  return parts.map((part, i) =>
    /^@\w/.test(part)
      ? <span key={i} className="commentMention">{part}</span>
      : part
  );
}

// ── CommentCard — purpose-built card for the comments tab ─────────────────

const COMMENT_AVATAR_COLORS = [
  "#6366f1","#3b82f6","#0ea5e9","#14b8a6","#22c55e",
  "#f59e0b","#f97316","#ef4444","#ec4899","#a855f7",
];
function avatarColor(name: string) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) & 0xffffffff;
  return COMMENT_AVATAR_COLORS[Math.abs(h) % COMMENT_AVATAR_COLORS.length]!;
}

function modelShortName(modelName: string | null | undefined): string | null {
  if (!modelName) return null;
  return modelName.replace(/^claude-/, "").replace(/^anthropic\.claude-/, "").slice(0, 16);
}

const WHOLE_DOCUMENT_DIFF_ID = "__whole_document_diff__";

function historyVisualForEvent(evt: HistoryItem, isAgent: boolean): {
  tone: "comment" | "agent" | "human" | "proposal" | "access" | "document";
  label: string;
  icon: React.ReactNode;
} {
  const eventType = evt.eventType ?? "";
  const type = historyTypeForEvent(evt);

  if (eventType.startsWith("comment.")) {
    return { tone: "comment", label: "Comment", icon: <MessageSquare size={15} /> };
  }
  if (eventType.includes("proposal") || eventType.includes("proposed")) {
    return { tone: "proposal", label: "Proposal", icon: <BotMessageSquare size={15} /> };
  }
  if (
    eventType.includes("access") ||
    eventType.includes("permission") ||
    eventType.includes("grant") ||
    eventType.includes("token") ||
    eventType === "document.shared"
  ) {
    return { tone: "access", label: "Access", icon: <ShieldCheck size={15} /> };
  }
  if (type === "content") {
    return isAgent
      ? { tone: "agent", label: "Edit", icon: <Bot size={15} /> }
      : { tone: "human", label: "Edit", icon: <User size={15} /> };
  }
  return { tone: "document", label: evt.eventKindLabel || "Document", icon: <FileText size={15} /> };
}
const AGENT_TYPE_LABELS: Record<string, string> = {
  "claude-code": "Claude Code",
  "claude-desktop": "Claude",
  "codex": "Codex",
  "cursor": "Cursor",
  "chatgpt": "ChatGPT",
  "unknown": "AI",
};

function CommentCard({
  event,
  isActive,
  actions,
  documentId,
  workspaceId,
  collaborators = [],
}: {
  event: CommentItem;
  isActive: boolean;
  actions?: EventCardActions;
  documentId?: string;
  workspaceId?: string;
  collaborators?: any[];
}) {
  const isAgent = event.type === "agent";
  const initials = event.name.split(" ").map(w => w[0]).join("").slice(0, 2).toUpperCase();
  const color = isAgent ? "#a855f7" : avatarColor(event.name);

  const [isReplying, setIsReplying] = useState(false);
  const [replyText, setReplyText] = useState("");

  const replies = actions?.replies ?? [];
  const showThread = replies.length > 0 || isReplying;

  return (
    <div
      data-event-id={event.id}
      className={`commentCard${isActive ? " active" : ""}${actions?.isResolved ? " resolved" : ""}`}
      onClick={(e) => {
        // Navigate only when clicking the card body, not action buttons/inputs
        const target = e.target as HTMLElement;
        if (target.closest("button,textarea,input")) return;
        actions?.onNavigate();
      }}
      style={{ cursor: "pointer" }}
    >
      {/* Header row */}
      <div className="commentCardHeader">
        <div className="commentCardAvatar" style={{ background: isAgent ? "rgba(168,85,247,0.10)" : `${color}16`, border: `1px solid ${color}38` }}>
          {isAgent ? <Bot size={10} color={color} /> : <span style={{ fontSize: "0.58rem", fontWeight: 700, color }}>{initials}</span>}
        </div>
        <span className="commentCardName">{event.name}</span>
        {isAgent && <span className="commentCardAgentBadge">AI</span>}
        {isAgent && documentId && workspaceId && (
          <a
            href={`/dashboard/access?workspaceId=${encodeURIComponent(workspaceId)}&documentId=${encodeURIComponent(documentId)}`}
            target="_blank"
            rel="noopener noreferrer"
            title="Manage agent access"
            className="commentManageAccessBtn"
            onClick={(e) => e.stopPropagation()}
            style={{ marginLeft: 4, display: "flex", alignItems: "center", color: "var(--text-tertiary, #8b949e)" }}
          >
            <Settings size={12} />
          </a>
        )}
        {actions?.isResolved && <span className="commentCardResolvedBadge"><CheckCheck size={9} /> Resolved</span>}
        <span className="commentCardTime">{event.time}</span>
      </div>

      {/* Body */}
      {actions?.isEditing ? (
        <div className="commentEditBlock" style={{ marginTop: 8 }}>
          <textarea
            className="commentTextarea"
            rows={3}
            autoFocus
            value={actions.editText}
            onChange={e => actions.onUpdateEditText(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Escape") actions.onCancelEdit();
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) actions.onSaveEdit();
            }}
          />
          <div className="commentInputActions">
            <button type="button" className="commentCancelBtn" onClick={actions.onCancelEdit}>Cancel</button>
            <button type="button" className="commentSubmitBtn" disabled={!actions.editText.trim()} onClick={actions.onSaveEdit}>Save</button>
          </div>
        </div>
      ) : (
        <>
          <p className="commentCardBody">{renderCommentBody(event.action)}</p>
          {actions && Object.keys(event.reactions ?? {}).length > 0 && (
            <CommentReactionPills
              reactions={event.reactions ?? {}}
              onToggle={actions.onToggleReaction ?? (() => {})}
              collaborators={collaborators}
            />
          )}
        </>
      )}

      {/* Thread: replies (scrollable) + pinned reply composer */}
      {showThread && (
        <div className="commentThread">
          {replies.map(reply => {
            const replyIsAgent = reply.type === "agent";
            const replyColor = replyIsAgent ? "#a855f7" : avatarColor(reply.name);
            const replyInitials = reply.name.split(" ").map(w => w[0]).join("").slice(0, 2).toUpperCase();
            return (
              <div key={reply.id} className="commentReply">
                <div className="commentReplyHeader">
                  <div className="commentReplyAvatar" style={{ background: replyIsAgent ? "rgba(168,85,247,0.15)" : `${replyColor}22`, border: `1.5px solid ${replyColor}55` }}>
                    {replyIsAgent ? <Bot size={9} color={replyColor} /> : <span style={{ fontSize: "0.52rem", fontWeight: 700, color: replyColor }}>{replyInitials}</span>}
                  </div>
                  <span className="commentReplyName">{reply.name}</span>
                  <span className="commentReplyTime">{reply.time}</span>
                </div>
                <p className="commentReplyBody">{reply.body}</p>
              </div>
            );
          })}
        </div>
      )}
      {showThread && isReplying && (
        <div className="commentReplyComposer">
          <textarea
            className="commentReplyTextarea"
            rows={2}
            autoFocus
            placeholder="Reply…"
            value={replyText}
            onChange={e => setReplyText(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Escape") { setIsReplying(false); setReplyText(""); }
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && replyText.trim()) {
                actions?.onReply(replyText);
                setReplyText("");
                setIsReplying(false);
              }
            }}
          />
          <div className="commentReplyActions">
            <button type="button" className="commentReplyCancelBtn" onClick={() => { setIsReplying(false); setReplyText(""); }}>Cancel</button>
            <button
              type="button"
              className="commentReplySubmitBtn"
              disabled={!replyText.trim()}
              onClick={() => {
                if (replyText.trim()) {
                  actions?.onReply(replyText);
                  setReplyText("");
                  setIsReplying(false);
                }
              }}
            >
              Reply
            </button>
          </div>
        </div>
      )}

      {/* Status */}
      {actions && event.status && (event.status === "pending" || event.status === "failed") && (
        <div className="commentStatusRow">
          <span className={`commentStatusBadge ${event.status}`}>
            {event.status === "pending" ? "Saving…" : "Not saved"}
          </span>
          {event.status === "failed" && actions.hasPendingPayload && (
            <>
              <button type="button" className="commentRetryBtn" disabled={actions.isRetrying} onClick={actions.onRetry}>
                {actions.isRetrying ? "Retrying…" : "Retry"}
              </button>
              <button type="button" className="commentRetryBtn" disabled={actions.isRetrying} onClick={actions.onDiscard}>Discard</button>
            </>
          )}
        </div>
      )}

      {/* Actions */}
      {actions && !actions.isEditing && event.status !== "pending" && event.status !== "failed" && (
        <div className="commentCardActions">
          <button type="button" className={`commentCardResolveBtn commentActionPill${actions.isResolved ? " resolved" : ""}`} onClick={actions.onResolve}>
            <Check size={11} /> {actions.isResolved ? "Reopen" : "Resolve"}
          </button>
          <button type="button" className="commentCardReplyBtn commentActionPill" onClick={() => setIsReplying(v => !v)}>
            <Reply size={11} /> Reply
          </button>
          <EmojiPickerPopover
            onEmojiSelect={actions.onToggleReaction ?? (() => {})}
            activeReactions={Object.keys(event.reactions ?? {}).filter(emoji => {
              const currentUserId = typeof window !== "undefined" ? localStorage.getItem("insync_user_id") || "demo-user" : "demo-user";
              return (event.reactions?.[emoji] ?? []).includes(currentUserId);
            })}
          />
          {actions.canDelete && (
            <>
              <button type="button" className="commentCardIconBtn" onClick={actions.onStartEdit} title="Edit"><Pencil size={11} /></button>
              <button type="button" className="commentCardIconBtn danger" disabled={actions.isDeleting} onClick={actions.onDelete} title="Delete">
                <Trash2 size={11} />
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function BlockPatchDiff({ patch }: { patch: { blockIndex: number; beforeMarkdown: string; afterMarkdown: string } }) {
  return (
    <div className="blockPatchDiff">
      <div className="blockPatchIndex">Block {patch.blockIndex + 1}</div>
      <div className="blockPatchBefore">
        <span className="blockPatchLabel">Before</span>
        <pre>{patch.beforeMarkdown}</pre>
      </div>
      <div className="blockPatchAfter">
        <span className="blockPatchLabel">After</span>
        <pre>{patch.afterMarkdown}</pre>
      </div>
    </div>
  );
}

function ProposalPatchPreview({ proposal }: { proposal: ProposalItem }) {
  if (proposal.proposalType === "block_patches" && proposal.patches.length > 0) {
    return (
      <div className="blockPatchList">
        {proposal.rationale && <div className="proposalRationale">{proposal.rationale}</div>}
        {proposal.patches.map((patch) => (
          <BlockPatchDiff key={patch.blockIndex} patch={patch} />
        ))}
      </div>
    );
  }
  // Legacy: full markdown blob
  const lines = proposal.markdownPatch.trim().split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length === 0) {
    return <div className="proposalDiff proposalDiffEmpty">No patch content provided.</div>;
  }
  return (
    <pre className="proposalDiff proposalDiffCode">
      {lines.slice(0, 24).join("\n")}
      {lines.length > 24 ? "\n..." : ""}
    </pre>
  );
}

function DocumentCollaborationSidebar({
  open,
  onClose,
  onOpen,
  documentId,
  workspaceId,
  draftComment,
  setDraftComment,
  onCancelDraft,
  activeCommentId,
  setActiveCommentId,
  onCommentSubmitted,
  onDiscardComment,
  initialTab,
  onTabChange,
  editor,
  ydoc,
  activeConnectionId,
  setActiveConnectionId,
  onShowAllConnections,
  onCommentCountChange,
  markLayoutKey = 0,
}: Readonly<{
  open: boolean;
  onClose: () => void;
  onOpen: () => void;
  documentId: string;
  workspaceId: string;
  draftComment: DraftComment | false;
  setDraftComment: React.Dispatch<React.SetStateAction<DraftComment | false>>;
  onCancelDraft: (draft: DraftComment) => void;
  activeCommentId: string | null;
  setActiveCommentId: (id: string | null) => void;
  onCommentSubmitted: (commentId: string) => void;
  onDiscardComment: (commentId: string) => void;
  initialTab?: "comments" | "history" | "proposals" | "connections";
  onTabChange?: (tab: "comments" | "history" | "proposals" | "connections") => void;
  editor?: Editor | null;
  ydoc?: Y.Doc | null;
  activeConnectionId?: string | null;
  setActiveConnectionId?: (id: string | null) => void;
  onShowAllConnections?: (showAll: boolean) => void;
  onCommentCountChange?: (count: number) => void;
  /** Bumped after first editor update so DOM comment marks are re-read */
  markLayoutKey?: number;
}>) {
  const { collaborators } = useCollaborators(documentId);
  const {
    commentsList,
    commentsLoading,
    commentsFetchError,
    repliesByCommentId: _repliesByCommentId,
    editingCommentId,
    editText,
    resolvedCommentIds,
    retryingIds,
    deletingIds,
    deleteFailedIds,
    submitDraft,
    submitReply,
    startEdit,
    updateEditText,
    saveEdit,
    cancelEdit,
    deleteComment,
    retryComment,
    discardFailed,
    resolveComment,
    toggleReaction,
  } = useComments({ documentId, workspaceId, onCommentSubmitted, onDiscardComment });

  // Notify parent of comment count changes for the unread badge
  useEffect(() => {
    onCommentCountChange?.(commentsList.length);
  }, [commentsList.length, onCommentCountChange]);

  // ── Anchor resolution: apply commentMark for comments that have selectedText
  // but no position (agent comments, imported comments, etc.).
  // Existing CRDT marks are authoritative. For API-only comments we distribute
  // duplicate selectedText anchors across separate occurrences instead of
  // repeatedly marking the first matching sentence.
  useEffect(() => {
    if (!editor) return;
    const markType = editor.state.schema.marks.commentMark;
    if (!markType) return;

    const existingCommentIds = new Set<string>();
    editor.state.doc.descendants((node) => {
      if (!node.isText) return;
      node.marks.forEach((mark) => {
        if (mark.type === markType && typeof mark.attrs.commentId === "string") {
          existingCommentIds.add(mark.attrs.commentId);
        }
      });
    });

    const unanchored = commentsList
      .filter((c) =>
        c.from === 0 &&
        c.to === 0 &&
        c.selectedText?.trim() &&
        !existingCommentIds.has(c.id)
      )
      .sort((a, b) =>
        (a.createdAt ?? a.id).localeCompare(b.createdAt ?? b.id)
      );
    if (unanchored.length === 0) return;

    const textIndex = buildFlatTextIndex(editor.state.doc);
    const occupiedByNeedle = new Map<string, Array<{ from: number; to: number }>>();

    editor.state.doc.descendants((node, pos) => {
      if (!node.isText) return;
      node.marks.forEach((mark) => {
        if (mark.type !== markType) return;
        const text = node.text?.trim();
        if (!text) return;
        const ranges = occupiedByNeedle.get(text) ?? [];
        ranges.push({ from: pos, to: pos + node.nodeSize });
        occupiedByNeedle.set(text, ranges);
      });
    });

    const getOccupiedRanges = (needle: string) => occupiedByNeedle.get(needle) ?? [];
    const rememberRange = (needle: string, range: { from: number; to: number }) => {
      const ranges = occupiedByNeedle.get(needle) ?? [];
      ranges.push(range);
      occupiedByNeedle.set(needle, ranges);
    };

    const overlaps = (
      a: { from: number; to: number },
      b: { from: number; to: number },
    ) => (
      a.from < b.to && b.from < a.to
    );

    const tr = editor.state.tr;
    let changed = false;

    for (const comment of unanchored) {
      const needle = comment.selectedText!.trim();
      const matches = findFlatTextMatches(textIndex, needle);
      const anchorOccurrenceIndex = typeof (comment.target as any)?.occurrenceIndex === "number"
        ? (comment.target as any).occurrenceIndex as number
        : null;
      const occupiedRanges = getOccupiedRanges(needle);
      const occurrenceRange = anchorOccurrenceIndex !== null
        ? matches[anchorOccurrenceIndex]
        : undefined;
      const range = occurrenceRange ?? matches.find(match =>
        !occupiedRanges.some(occupied => overlaps(match, occupied))
      ) ?? matches[0];
      if (!range || range.to > editor.state.doc.content.size) continue;

      tr.addMark(range.from, range.to, markType.create({ commentId: comment.id }));
      rememberRange(needle, range);
      changed = true;
    }

    if (changed) {
      editor.view.dispatch(tr);
    }
  // Run when commentsList changes or editor becomes ready
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commentsList, editor]);

  // Keep draftComment in sync with the hook's internal state when needed.
  // The hook owns its own draftComment state but we wire setDraftComment from the editor.
  // We pass draftComment+setDraftComment down from DocumentEditorInner because the editor
  // needs to apply/remove the mark in the ProseMirror document.

  // Scroll the editor to the comment's mark and flash it
  const navigateToComment = useCallback((commentId: string) => {
    setActiveCommentId(commentId);
    const mark = document.querySelector<HTMLElement>(`.commentMark[data-comment-id="${commentId}"]`);
    if (!mark) return;
    mark.scrollIntoView({ behavior: "smooth", block: "center" });
    mark.classList.remove("comment-nav-flash");
    void mark.offsetWidth;
    mark.classList.add("comment-nav-flash");
    mark.addEventListener("animationend", () => mark.classList.remove("comment-nav-flash"), { once: true });
  }, [setActiveCommentId]);

  const [activeTab, setActiveTabState] = useState<"history" | "comments" | "proposals" | "connections">(initialTab ?? "history");
  const setActiveTab = useCallback((tab: "history" | "comments" | "proposals" | "connections") => {
    setActiveTabState(tab);
    onTabChange?.(tab);
  }, [onTabChange]);
  useEffect(() => { if (initialTab) setActiveTab(initialTab); }, [initialTab]); // eslint-disable-line react-hooks/exhaustive-deps

  const [commentText, setCommentText] = useState("");
  // @mention autocomplete state
  const [agentSessions, setAgentSessions] = useState<Array<{ agentId: string; displayName: string }>>([]);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionPopoverOpen, setMentionPopoverOpen] = useState(false);
  const commentTextareaRef = useRef<HTMLTextAreaElement>(null);

  const fetchAgentSessions = useCallback(async () => {
    try {
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const res = await authFetch(apiUrl(`/api/documents/${documentId}/agent-sessions?since=${encodeURIComponent(since)}`));
      if (res.ok) {
        const data = await res.json() as { sessions: Array<{ agentId: string; displayName: string }> };
        setAgentSessions(data.sessions ?? []);
      }
    } catch { /* ignore */ }
  }, [documentId]);

  const handleCommentTextChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    setCommentText(val);
    // Detect @word being typed at cursor
    const cursor = e.target.selectionStart ?? val.length;
    const textUpToCursor = val.slice(0, cursor);
    const atMatch = /@(\w*)$/.exec(textUpToCursor);
    if (atMatch) {
      setMentionQuery(atMatch[1] ?? "");
      setMentionPopoverOpen(true);
    } else {
      setMentionPopoverOpen(false);
      setMentionQuery(null);
    }
  }, []);

  const handleMentionSelect = useCallback((displayName: string) => {
    const textarea = commentTextareaRef.current;
    if (!textarea) return;
    const cursor = textarea.selectionStart ?? commentText.length;
    const textUpToCursor = commentText.slice(0, cursor);
    const atMatch = /@(\w*)$/.exec(textUpToCursor);
    if (!atMatch) return;
    const before = textUpToCursor.slice(0, atMatch.index);
    const after = commentText.slice(cursor);
    const inserted = `@${displayName} `;
    setCommentText(before + inserted + after);
    setMentionPopoverOpen(false);
    setMentionQuery(null);
    setTimeout(() => {
      if (textarea) {
        const pos = (before + inserted).length;
        textarea.setSelectionRange(pos, pos);
        textarea.focus();
      }
    }, 0);
  }, [commentText]);

  const filteredAgentSessions = mentionQuery !== null
    ? agentSessions.filter(s => s.displayName.toLowerCase().startsWith(mentionQuery.toLowerCase()))
    : agentSessions;

  const [showAllConnections, setShowAllConnections] = useState(false);
  const [commentSearch, setCommentSearch] = useState("");
  const [commentSort, setCommentSort] = useState<"newest" | "oldest" | "document">("newest");
  const [showResolved, setShowResolved] = useState(false);
  const handleShowAllConnections = useCallback((v: boolean) => {
    setShowAllConnections(v);
    onShowAllConnections?.(v);
  }, [onShowAllConnections]);
  const [decidingProposalIds, setDecidingProposalIds] = useState<Set<string>>(new Set());
  const [proposalDecisionError, setProposalDecisionError] = useState<string | null>(null);
  const [diffModalId, setDiffModalId] = useState<string | null>(null);
  const [historySearch, setHistorySearch] = useState("");
  const [historySort, setHistorySort] = useState<"newest" | "oldest" | "largest" | "smallest">("newest");
  const [historyActorFilter, setHistoryActorFilter] = useState("all");
  const [historyTypeFilter, setHistoryTypeFilter] = useState<HistoryTypeFilter>("all");
  const listRef = useRef<HTMLDivElement>(null);
  const {
    pendingProposals,
    isLoading: proposalsLoading,
    error: proposalsError,
    acceptProposal,
    rejectProposal,
  } = useProposals(documentId);

  // When a comment is activated (via gutter click or text click), switch to comments tab
  // and scroll the matching card into view. Re-runs when sidebar opens so the scroll
  // happens even if activeCommentId was already set before the sidebar was opened.
  useEffect(() => {
    if (!activeCommentId || !open) return;
    setActiveTab("comments");
    // Small delay so the sidebar slide-in animation has started before we scroll
    const t = setTimeout(() => {
      const card = listRef.current?.querySelector(`[data-event-id="${activeCommentId}"]`) as HTMLElement | null;
      if (card) card.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }, 80);
    return () => clearTimeout(t);
  }, [activeCommentId, open]);

  // When a draft comment is started (text selected + add comment clicked), always
  // switch to the comments tab so the compose box is immediately visible, regardless
  // of which tab was active before.
  useEffect(() => {
    if (!draftComment) return;
    setActiveTab("comments");
  }, [draftComment]);

  const fetcher = async (url: string) => {
    const response = await authFetch(url);
    if (!response.ok) {
      throw new Error(`Request failed with ${response.status}`);
    }
    return response.json();
  };

  // API returns { audit: AuditEvent[] } with flat fields matching log_audit_event() in main.py
  const auditKey = apiUrl(`/api/documents/${documentId}/audit`);
  const { data: auditData, mutate: revalidateAudit } = useSWR<{ audit: AuditHistoryEvent[] }>(
    auditKey,
    fetcher,
    {
      refreshInterval: open && activeTab === "history" ? 5000 : 0,
      refreshWhenHidden: false,
      revalidateOnFocus: true,
    }
  );

  useEffect(() => {
    if (open && activeTab === "history") void revalidateAudit();
  }, [open, activeTab, revalidateAudit]);

  const historyList = buildHistoryList(
    auditData?.audit ?? [],
    collaborators,
    typeof window !== "undefined" ? localStorage.getItem("insync_user_id") : null,
    typeof window !== "undefined" ? localStorage.getItem("insync_display_name") : null,
    typeof window !== "undefined" ? localStorage.getItem("insync_session_token") : null,
  );

  const historyActors = useMemo(() => {
    const seen = new Map<string, string>();
    for (const evt of historyList) {
      const key = `${evt.type}:${evt.name}`;
      if (!seen.has(key)) seen.set(key, evt.name);
    }
    return Array.from(seen, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  }, [historyList]);

  const filteredHistoryList = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    const rows = historyList.filter((evt) => {
      if (historyActorFilter === "humans" && evt.type !== "human") return false;
      if (historyActorFilter === "agents" && evt.type !== "agent") return false;
      if (!["all", "humans", "agents"].includes(historyActorFilter) && `${evt.type}:${evt.name}` !== historyActorFilter) return false;
      if (historyTypeFilter !== "all" && historyTypeForEvent(evt) !== historyTypeFilter) return false;
      if (!q) return true;
      const searchable = [
        evt.name,
        evt.actionLabel,
        evt.action,
        evt.eventType ?? "",
        evt.snippet ?? "",
        evt.exactTime,
        evt.location?.sectionTitle ?? "",
        evt.personaName ?? "",
        evt.agentProfileId ?? "",
        evt.connectionId ?? "",
        evt.connectionCreatedAt ?? "",
        JSON.stringify(evt.payload ?? {}),
      ].join(" ").toLowerCase();
      return searchable.includes(q);
    });
    return [...rows].sort((a, b) => {
      if (historySort === "oldest") return a.timestamp - b.timestamp;
      if (historySort === "largest") return b.changeSize - a.changeSize || b.timestamp - a.timestamp;
      if (historySort === "smallest") return a.changeSize - b.changeSize || b.timestamp - a.timestamp;
      return b.timestamp - a.timestamp;
    });
  }, [historyActorFilter, historyList, historySearch, historySort, historyTypeFilter]);

  const contentEditHistory = useMemo(
    () => historyList.filter((evt) => historyTypeForEvent(evt) === "content"),
    [historyList],
  );

  const openWholeDocumentDiff = useCallback(() => {
    setDiffModalId(WHOLE_DOCUMENT_DIFF_ID);
  }, []);

  const handleSubmitDraft = useCallback(() => {
    if (!draftComment) return;
    submitDraft(commentText, draftComment);
    setCommentText("");
    setDraftComment(false);
    // Immediately revalidate audit log so history tab reflects the new comment
    setTimeout(() => revalidateAudit(), 500);
  }, [commentText, draftComment, submitDraft, setDraftComment, revalidateAudit]);

  const handleCancelDraft = useCallback(() => {
    if (draftComment) onCancelDraft(draftComment);
    setCommentText("");
    setDraftComment(false);
  }, [draftComment, onCancelDraft, setDraftComment]);

  const decideProposal = useCallback(
    async (proposalId: string, decision: "accept" | "reject") => {
      setProposalDecisionError(null);
      setDecidingProposalIds((prev) => new Set(prev).add(proposalId));
      try {
        if (decision === "accept") {
          await acceptProposal(proposalId);
        } else {
          await rejectProposal(proposalId);
        }
      } catch (error) {
        setProposalDecisionError(error instanceof Error ? error.message : "Proposal decision failed");
      } finally {
        setDecidingProposalIds((prev) => {
          const next = new Set(prev);
          next.delete(proposalId);
          return next;
        });
        // Revalidate audit log after proposal decision
        revalidateAudit();
      }
    },
    [acceptProposal, rejectProposal, revalidateAudit]
  );

  // Bottom-sheet drag-to-resize on mobile (≤768px)
  const sheetRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = sheetRef.current;
    if (!el) return;
    let startY = 0;
    let startH = 0;
    const onDown = (e: PointerEvent) => {
      // Only respond to touches/clicks in the top 28px (the drag pill area)
      const rect = el.getBoundingClientRect();
      if (e.clientY - rect.top > 28) return;
      startY = e.clientY;
      startH = el.getBoundingClientRect().height;
      el.setPointerCapture(e.pointerId);
    };
    const onMove = (e: PointerEvent) => {
      if (!el.hasPointerCapture(e.pointerId)) return;
      const delta = startY - e.clientY;
      const next = Math.min(Math.max(startH + delta, 120), window.innerHeight * 0.92);
      el.style.setProperty("--sheet-height", `${next}px`);
    };
    const onUp = (e: PointerEvent) => { el.releasePointerCapture(e.pointerId); };
    el.addEventListener("pointerdown", onDown);
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    return () => {
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
    };
  }, []);

  const sidebarContent = (
    <>
    <button
      type="button"
      className={`historySidebarTab${open ? " open" : ""}`}
      onClick={open ? onClose : onOpen}
      aria-label={open ? "Close collaboration sidebar" : "Open collaboration sidebar"}
      aria-expanded={open}
      title={open ? "Close collaboration sidebar" : "Open collaboration sidebar"}
    >
      {open ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronLeft size={14} aria-hidden="true" />}
    </button>
    <div className={`historySidebarWrap${open ? " open" : ""}`}>
    <aside
      ref={sheetRef}
      className={`historySidebar ${open ? "open" : ""}`}
      aria-label="Collaboration sidebar"
      aria-hidden={!open}
      inert={!open}
    >
      <div className="historyHeader">
        <div className="historyHeaderTitleRow">
          <button
            type="button"
            className="historySidebarClose"
            onClick={onClose}
            aria-label="Close collaboration sidebar"
            title="Close collaboration sidebar"
          >
            <ChevronDown size={18} aria-hidden="true" />
          </button>
          <h3><Clock size={16} /> Collaboration</h3>
        </div>
        <div className="collabSegmented" role="group" aria-label="View">
          {([
            { id: "history",   label: "History" },
            { id: "comments",  label: "Comments" },
            { id: "proposals", label: "Edits" },
            { id: "connections", label: "Connect" },
          ] as const).map(({ id, label }, i, arr) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={activeTab === id}
              onClick={() => setActiveTab(id)}
              className={`collabSegBtn${activeTab === id ? " active" : ""}${i === 0 ? " first" : ""}${i === arr.length - 1 ? " last" : ""}`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {activeTab === "comments" && (
        <>
          {/* ── Filter bar ── */}
          <div className="commentFilterBar">
            <div className="commentSearchWrap">
              <Search size={12} className="commentSearchIcon" />
              <input
                type="search"
                className="commentSearchInput"
                placeholder="Search comments…"
                value={commentSearch}
                onChange={e => setCommentSearch(e.target.value)}
              />
              {commentSearch && (
                <button type="button" className="commentSearchClear" onClick={() => setCommentSearch("")} aria-label="Clear search">
                  <X size={11} />
                </button>
              )}
            </div>
            <div className="commentFilterActions">
              <select
                value={commentSort}
                onChange={e => setCommentSort(e.target.value as typeof commentSort)}
                className="commentSortSelect"
                title="Sort comments"
              >
                <option value="newest">Newest</option>
                <option value="oldest">Oldest</option>
                <option value="document">In doc</option>
              </select>
              <button
                type="button"
                className={`commentResolvedToggle${showResolved ? " active" : ""}`}
                onClick={() => setShowResolved(v => !v)}
                title={showResolved ? "Hide resolved" : "Show resolved"}
              >
                <CheckCheck size={12} />
                Resolved
              </button>
            </div>
          </div>

        <div className="commentCardList" ref={listRef}>
          {draftComment && (
            <div data-event-id={draftComment.id} className="commentInputCard" style={{ position: "relative" }}>
              {draftComment.selectedText && (
                <p className="commentQuote">&ldquo;{draftComment.selectedText.length > 120 ? draftComment.selectedText.slice(0, 120).replace(/\s\S*$/, "") + "…" : draftComment.selectedText}&rdquo;</p>
              )}
              <textarea
                ref={commentTextareaRef}
                className="commentTextarea"
                placeholder="Add a comment… (type @ to mention an agent)"
                rows={3}
                autoFocus
                value={commentText}
                onChange={handleCommentTextChange}
                onFocus={fetchAgentSessions}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    if (mentionPopoverOpen) { setMentionPopoverOpen(false); return; }
                    handleCancelDraft();
                  }
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) handleSubmitDraft();
                }}
              />
              {mentionPopoverOpen && filteredAgentSessions.length > 0 && (
                <div style={{
                  position: "absolute", bottom: "calc(100% - 60px)", left: 0, zIndex: 200,
                  background: "var(--surface-1, #1e1e2e)", border: "1px solid var(--border-color, #333)",
                  borderRadius: 8, boxShadow: "0 4px 16px rgba(0,0,0,0.3)", minWidth: 180,
                  overflow: "hidden",
                }}>
                  {filteredAgentSessions.map(s => (
                    <button
                      key={s.agentId}
                      type="button"
                      onMouseDown={(e) => { e.preventDefault(); handleMentionSelect(s.displayName); }}
                      style={{
                        display: "block", width: "100%", textAlign: "left",
                        padding: "7px 12px", background: "none", border: "none",
                        color: "var(--text-primary, #e0e0e0)", fontSize: "0.82rem", cursor: "pointer",
                      }}
                      onMouseEnter={e => (e.currentTarget.style.background = "var(--surface-2, #2a2a3e)")}
                      onMouseLeave={e => (e.currentTarget.style.background = "none")}
                    >
                      <span style={{ color: "#a855f7", marginRight: 6 }}>@</span>{s.displayName}
                    </button>
                  ))}
                </div>
              )}
              <div className="commentInputActions">
                <button type="button" className="commentCancelBtn" onClick={handleCancelDraft}>Cancel</button>
                <button type="button" className="commentSubmitBtn" disabled={!commentText.trim()} onClick={handleSubmitDraft}>Comment</button>
              </div>
            </div>
          )}
          {(() => {
            // Apply search + resolved filter
            const q = commentSearch.trim().toLowerCase();
            const visibleComments = commentsList.filter(e => {
              if (!showResolved && resolvedCommentIds.has(e.id)) return false;
              if (q) return e.action.toLowerCase().includes(q) || e.name.toLowerCase().includes(q);
              return true;
            }).sort((a, b) => {
              if (commentSort === "oldest") return (a.createdAt ?? a.id).localeCompare(b.createdAt ?? b.id);
              return (b.createdAt ?? b.id).localeCompare(a.createdAt ?? a.id); // newest
            });

            if (commentsLoading && commentsList.length === 0 && !draftComment) return (
              <div className="emptyState" style={{ opacity: 0.5 }}>
                <div style={{ fontSize: "0.78rem" }}>Loading comments…</div>
              </div>
            );

            if (commentsFetchError && commentsList.length === 0 && !draftComment) return (
              <div className="emptyState">
                <MessageSquarePlus size={28} style={{ opacity: 0.25, marginBottom: 8 }} />
                <div>Could not load comments</div>
                <div style={{ fontSize: "0.76rem", marginTop: 4, opacity: 0.6 }}>{String(commentsFetchError)}</div>
              </div>
            );

            if (visibleComments.length === 0 && !draftComment) return (
              <div className="emptyState">
                <MessageSquarePlus size={28} style={{ opacity: 0.25, marginBottom: 8 }} />
                {q ? (
                  <><div>No results for &ldquo;{commentSearch}&rdquo;</div><div style={{ fontSize: "0.76rem", marginTop: 4, opacity: 0.6 }}>Try a different search term</div></>
                ) : !showResolved && commentsList.length > 0 ? (
                  <><div>No open comments</div><div style={{ fontSize: "0.76rem", marginTop: 4, opacity: 0.6 }}>Toggle &ldquo;Resolved&rdquo; to see all</div></>
                ) : (
                  <><div>No comments yet</div><div style={{ fontSize: "0.76rem", marginTop: 4, opacity: 0.6 }}>Hover any line and click + to add one</div></>
                )}
              </div>
            );

            return null;
          })()}
          {(() => {
            // Each comment gets its own card. Snippet comes from the marked text span
            // in the DOM (not the block element) so overlapping comments each show
            // their own selected range, not the whole paragraph.
            // markLayoutKey referenced so React re-runs after Yjs sync.
            void markLayoutKey;

            // Load the localStorage snippet cache once per render pass
            const snippetCache: Record<string, string> = (() => {
              try {
                return JSON.parse(localStorage.getItem("insync_comment_snippets") || "{}") as Record<string, string>;
              } catch { return {}; }
            })();

            const getSnippet = (commentId: string): string | null => {
              // 1. localStorage (survives reload, always accurate)
              if (snippetCache[commentId]) return snippetCache[commentId]!;
              // 2. DOM spans (for comments added by other agents in the same session)
              const spans = globalThis.document?.querySelectorAll<HTMLElement>(
                `.commentMark[data-comment-id="${commentId}"]`
              );
              if (!spans || spans.length === 0) return null;
              const text = Array.from(spans).map(s => s.textContent ?? "").join("").trim();
              return text || null;
            };

            const getMarkTop = (commentId: string): number => {
              const mark = globalThis.document?.querySelector<HTMLElement>(`.commentMark[data-comment-id="${commentId}"]`);
              return mark ? mark.getBoundingClientRect().top : Infinity;
            };

            const q = commentSearch.trim().toLowerCase();
            const visibleComments = commentsList.filter(e => {
              if (!showResolved && resolvedCommentIds.has(e.id)) return false;
              if (q) return e.action.toLowerCase().includes(q) || e.name.toLowerCase().includes(q);
              return true;
            }).sort((a, b) => {
              if (commentSort === "oldest") return (a.createdAt ?? a.id).localeCompare(b.createdAt ?? b.id);
              if (commentSort === "newest") return (b.createdAt ?? b.id).localeCompare(a.createdAt ?? a.id);
              // "document" — sort by vertical position of each comment's mark
              return getMarkTop(a.id) - getMarkTop(b.id);
            });

            return visibleComments.map((event) => {
              // event.selectedText (optimistic local) → localStorage → DOM spans
              const rawSnippet = event.selectedText?.trim() || getSnippet(event.id) || null;
              const snippet = rawSnippet
                ? (rawSnippet.length > 80 ? rawSnippet.slice(0, 80).replace(/\s\S*$/, "") + "…" : rawSnippet)
                : null;
              return (
                <div key={event.id} className={`commentLineGroup${event.id === activeCommentId ? " active" : ""}`}>
                  {snippet && (
                    <p className="commentLineSnippet">&ldquo;{snippet}&rdquo;</p>
                  )}
                  <CommentCard
                    event={event}
                    isActive={event.id === activeCommentId}
                    documentId={documentId}
                    workspaceId={workspaceId}
                    collaborators={collaborators}
                    actions={{
                      isEditing: editingCommentId === event.id,
                      editText,
                      isResolved: resolvedCommentIds.has(event.id),
                      isDeleting: deletingIds.has(event.id),
                      isRetrying: retryingIds.has(event.id),
                      deleteFailed: deleteFailedIds.has(event.id),
                      canDelete: event.canDelete ?? false,
                      hasPendingPayload: !!event.payload,
                      status: event.status,
                      onUpdateEditText: updateEditText,
                      onSaveEdit: () => void saveEdit(event.id, event.action),
                      onCancelEdit: cancelEdit,
                      onStartEdit: () => startEdit(event.id, event.action),
                      onResolve: () => void resolveComment(event.id),
                      onDelete: () => void deleteComment(event),
                      onRetry: () => void retryComment(event),
                      onDiscard: () => discardFailed(event),
                      onReply: (text) => void submitReply(event.id, text),
                      replies: event.replies ?? [],
                      onNavigate: () => navigateToComment(event.id),
                      onToggleReaction: (emoji) => void toggleReaction(event.id, emoji),
                    }}
                  />
                </div>
              );
            });
          })()}
        </div>
        </>
      )}

            {activeTab === "history" && (
        <div className="historyEventList">
          {/* Toolbar */}
          <div className="historyToolbar">
            <span className="historyCount">
              {filteredHistoryList.length} of {historyList.length} event{historyList.length !== 1 ? "s" : ""}
            </span>
            <button
              type="button"
              className="historyExportBtn"
              title="Download audit log as CSV"
              onClick={() => {
                const rows = [
                  ["eventId", "eventType", "actorType", "actorName", "modelName", "agentProvenanceRole", "personaName", "agentProfileId", "connectionId", "connectionCreatedAt", "integrationType", "timestamp", "action"],
                  ...filteredHistoryList.map(e => {
                    const eAny = e as any;
                    return [
                      e.id,
                      eAny.eventType ?? "",
                      eAny.type,
                      e.name,
                      eAny.actor?.modelName ?? "",
                      e.agentProvenanceRole ?? "",
                      e.agentProvenanceRole ? safeAgentLabel([e.personaName], "unavailable", e.agentProfileId, e.connectionId) : "",
                      e.agentProvenanceRole ? (e.agentProfileId ?? "unavailable") : "",
                      e.agentProvenanceRole ? (e.connectionId ?? "unavailable") : "",
                      e.agentProvenanceRole ? (e.connectionCreatedAt ?? "unavailable") : "",
                      e.agentProvenanceRole ? (e.integrationType ?? "legacy") : "",
                      eAny.isoTime ?? eAny.createdAt ?? "",
                      e.actionLabel ?? e.action,
                    ];
                  }),
                ];
                const csv = rows.map(r => r.map(v => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\n");
                const blob = new Blob([csv], { type: "text/csv" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url; a.download = `audit-${documentId}.csv`; a.click();
                URL.revokeObjectURL(url);
              }}
            >
              <Download size={12} /> Export
            </button>
            <button
              type="button"
              className="historyExportBtn"
              title="Review content edit operations in document order"
              disabled={contentEditHistory.length === 0}
              onClick={openWholeDocumentDiff}
            >
              Review document edits
            </button>
          </div>

          <div className="historyFilterBar">
            <label className="historySearchWrap">
              <Search size={12} className="historySearchIcon" />
              <input
                type="search"
                className="historySearchInput"
                placeholder="Search history"
                value={historySearch}
                onChange={e => setHistorySearch(e.target.value)}
              />
              {historySearch && (
                <button type="button" className="historySearchClear" onClick={() => setHistorySearch("")} aria-label="Clear history search">
                  <X size={11} />
                </button>
              )}
            </label>
            <div className="historyFilterRow">
              <select
                className="historySortSelect"
                value={historySort}
                onChange={e => setHistorySort(e.target.value as typeof historySort)}
                title="Sort history"
              >
                <option value="newest">Newest first</option>
                <option value="oldest">Oldest first</option>
                <option value="largest">Biggest change</option>
                <option value="smallest">Smallest change</option>
              </select>
              <select
                className="historySortSelect"
                value={historyActorFilter}
                onChange={e => setHistoryActorFilter(e.target.value)}
                title="Filter by actor"
              >
                <option value="all">All users</option>
                <option value="humans">Humans only</option>
                <option value="agents">Agents only</option>
                {historyActors.map(actor => (
                  <option key={actor.id} value={actor.id}>{actor.name}</option>
                ))}
              </select>
              <select
                className="historySortSelect"
                value={historyTypeFilter}
                onChange={e => setHistoryTypeFilter(e.target.value as HistoryTypeFilter)}
                title="Filter by event type"
              >
                <option value="all">All events</option>
                <option value="content">Content edits</option>
                <option value="comments">Comments</option>
                <option value="metadata">Metadata</option>
              </select>
            </div>
          </div>

          {historyList.length === 0 && (
            <div className="emptyState">No activity yet.</div>
          )}
          {historyList.length > 0 && filteredHistoryList.length === 0 && (
            <div className="emptyState">No history events match the current filters.</div>
          )}

          {(() => {
            // Group events by calendar date
            const groups: { dateLabel: string; items: HistoryItem[] }[] = [];
            let lastDate = "";
            for (const evt of filteredHistoryList) {
              const d = new Date(evt.isoTime ?? evt.createdAt);
              const today = new Date();
              const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
              let dateLabel: string;
              if (d.toDateString() === today.toDateString()) dateLabel = "Today";
              else if (d.toDateString() === yesterday.toDateString()) dateLabel = "Yesterday";
              else dateLabel = d.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" });
              if (dateLabel !== lastDate) {
                groups.push({ dateLabel, items: [] });
                lastDate = dateLabel;
              }
              groups[groups.length - 1]!.items.push(evt);
            }

            return groups.map(group => (
              <div key={group.dateLabel} className="historyDateGroup">
                <div className="historyDateLabel">{group.dateLabel}</div>
                {group.items.map(evt => {
                  const evtAny = evt as any;
                  const isLive = evtAny.status === "live";
                  const isAgent = evtAny.actor?.actorType === "agent" || evtAny.type === "agent";
                  const sectionTitle = evtAny.location?.sectionTitle as string | undefined;
                  const canExpand = evtAny.status !== "live" && evtAny.status !== "cancelled";
                  const actorDisplayName = evt.name;
                  const visual = historyVisualForEvent(evt, isAgent);
                  const modelName = modelShortName(evtAny.actor?.modelName);
                  const showTypeLabel = visual.tone !== "human" && visual.tone !== "agent";
                  const metadataBits = [
                    sectionTitle ? `§ ${sectionTitle}` : null,
                    evt.agentProvenanceRole ? `${evt.agentProvenanceRole === "proposer" ? "Proposer persona" : "Persona"}: ${safeAgentLabel([evt.personaName], "unavailable", evt.agentProfileId, evt.connectionId)} · ${evt.agentProfileId ?? "ID unavailable"}` : null,
                    evt.agentProvenanceRole ? `Integration: ${evt.connectionId ?? (evt.integrationType === "quick_link" ? "quick link (no connected integration)" : "unavailable")}` : null,
                    evt.agentProvenanceRole && evt.connectionCreatedAt ? `Connected: ${exactTime(evt.connectionCreatedAt)}` : null,
                  ].filter((bit): bit is string => Boolean(bit));

                  const handleHistoryClick = editor && (sectionTitle || evtAny.location?.lineIndex != null)
                    ? () => {
                        try {
                          let targetPos: number | null = null;
                          if (sectionTitle) {
                            editor.state.doc.descendants((node, pos) => {
                              if (targetPos != null) return false;
                              if (node.type.name === "heading" && node.textContent.trim() === sectionTitle.trim()) {
                                targetPos = pos;
                              }
                            });
                          }
                          if (targetPos == null && evtAny.location?.lineIndex != null) {
                            let blockIdx = 0;
                            editor.state.doc.descendants((node, pos) => {
                              if (targetPos != null) return false;
                              if (node.isBlock && node.type.name !== "doc") {
                                if (blockIdx === evtAny.location.lineIndex) targetPos = pos;
                                blockIdx++;
                              }
                            });
                          }
                          if (targetPos != null) {
                            const safePos = Math.min(targetPos + 1, editor.state.doc.content.size - 1);
                            editor.chain().setTextSelection(safePos).scrollIntoView().run();
                            editor.view.focus();
                          }
                        } catch { /* ignore */ }
                      }
                    : undefined;

                  return (
                    <div key={evt.id} className="historyEntryWrap">
                      <div
                        data-event-id={evt.id}
                        className={`historyAuditCard historyAuditCard--${visual.tone}${isLive ? " live" : ""}${handleHistoryClick ? " clickable" : ""}`}
                        onClick={handleHistoryClick}
                        style={handleHistoryClick ? { cursor: "pointer" } : undefined}
                      >
                        <div className="historyAuditIcon" aria-hidden="true">
                          {visual.icon}
                        </div>

                        <div className="historyAuditBody">
                          <div className="historyAuditTopline">
                            <span className={`historyEventAuthor${isAgent ? " agent" : ""}`}>
                              {isAgent && historyActorKey(evt) ? (
                                <button type="button" className="historyActorAuditButton" onClick={(event) => {
                                  event.stopPropagation();
                                  setDiffModalId(`agent:${historyActorKey(evt)}`);
                                }} title={`Show ${actorDisplayName} edits in this document`}>
                                  {actorDisplayName}
                                </button>
                              ) : <span className="historyActorName">{actorDisplayName}</span>}
                              {isAgent && modelName && (
                                <span className="historyModelBadge">{modelName}</span>
                              )}
                            </span>
                            {showTypeLabel && (
                              <span className={`historyTypeText historyTypeText--${visual.tone}`}>
                                {visual.label}
                              </span>
                            )}
                          </div>

                          <p className="historyEventAction">
                            {evt.actionLabel ?? evt.action}
                          </p>

                          {metadataBits.length > 0 && (
                            <div className="historyEventMetaLine">
                              {metadataBits.map((bit) => (
                                <span key={bit} className={String(bit).startsWith("§") ? "historyLocationChip" : undefined}>
                                  {bit}
                                </span>
                              ))}
                            </div>
                          )}

                          {evtAny.preview && (
                            <div className="historyPreview">
                              <span className="historyPreviewLabel">{evtAny.previewLabel}</span>
                              <span className="historyPreviewText">&ldquo;{evtAny.preview}&rdquo;</span>
                            </div>
                          )}

                          {/* Inline diff snippet */}
                          {evtAny.snippet && !evtAny.preview && (
                            <div className={`historySnippet historySnippet--${evtAny.snippetOp ?? "insert"}`}>
                              <span className="historySnippetMarker">{evtAny.snippetOp === "delete" ? "−" : "+"}</span>
                              <span className="historySnippetText">{evtAny.snippet}</span>
                            </div>
                          )}

                          {/* Decision badge for proposals */}
                          {evtAny.decision && (
                            <div className={`historyDecision ${evtAny.decision.outcome}`}>
                              {evtAny.decision.outcome === "accepted" ? "✓ Accepted" : "✗ Rejected"} by{" "}
                              {evtAny.decision.decidedBy.displayName} ·{" "}
                              {new Date(evtAny.decision.decidedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                            </div>
                          )}

                          <div className="historyAuditFooter">
                            {isLive && <span className="historyLiveDot" aria-label="editing now" />}
                            <time className="historyEventTime" dateTime={evt.isoTime} title={evt.exactTime}>
                              {evt.exactTime}
                            </time>
                          </div>
                        </div>
                      </div>

                      {canExpand && historyTypeForEvent(evt) === "content" && (
                        <button
                          type="button"
                          className="historyDiffToggle"
                          onClick={() => setDiffModalId(evt.id)}
                        >
                          Show audit inline
                        </button>
                      )}

                    </div>
                  );
                })}
              </div>
            ));
          })()}
        </div>
      )}

      {activeTab === "proposals" && (
        <div className="proposalList">
          {proposalsLoading && (
            <div className="emptyState">Loading proposals...</div>
          )}
          {proposalsError && (
            <div className="emptyState">Could not load proposals.</div>
          )}
          {proposalDecisionError && (
            <div className="commentDeleteError">{proposalDecisionError}</div>
          )}
          {!proposalsLoading && !proposalsError && pendingProposals.length === 0 && (
            <div className="emptyState">No pending proposals.</div>
          )}
          {pendingProposals.map((proposal) => (
            <div key={proposal.id} className="proposalCard">
              <div className="proposalHeader">
                <span className="proposalAgent"><BotMessageSquare size={14} /> {proposal.agentName}</span>
                <span className="proposalTime">{proposal.time}</span>
              </div>
              <ProposalPatchPreview proposal={proposal} />
              <div className="proposalActions">
                <button
                  type="button"
                  className="proposalBtn accept"
                  disabled={decidingProposalIds.has(proposal.id)}
                  onClick={() => void decideProposal(proposal.id, "accept")}
                >
                  <Check size={14} /> {decidingProposalIds.has(proposal.id) ? "Accepting..." : "Accept"}
                </button>
                <button
                  type="button"
                  className="proposalBtn reject"
                  disabled={decidingProposalIds.has(proposal.id)}
                  onClick={() => void decideProposal(proposal.id, "reject")}
                >
                  <X size={14} /> {decidingProposalIds.has(proposal.id) ? "Rejecting..." : "Reject"}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      
      {activeTab === "connections" && ydoc && setActiveConnectionId && (
        <ConnectionsSidebar
          ydoc={ydoc}
          editor={editor ?? null}
          activeConnectionId={activeConnectionId ?? null}
          setActiveConnectionId={setActiveConnectionId}
          showAll={showAllConnections}
          setShowAll={handleShowAllConnections}
        />
      )}
    </aside>
    </div>

    {/* One audited diff model feeds event, agent, and document review. */}
    {diffModalId && (
      <AuditDiffView
        selection={diffModalId === WHOLE_DOCUMENT_DIFF_ID
          ? { kind: "document" }
          : diffModalId.startsWith("agent:")
            ? {
                kind: "agent",
                id: diffModalId.slice("agent:".length),
                name: historyList.find((event) => historyActorKey(event) === diffModalId.slice("agent:".length))?.name ?? "AI agent",
              }
            : { kind: "event", id: diffModalId }}
        events={historyList}
        sourceFor={(event) => ({ diff: event.diff, lineChanges: event.lineChanges, changedAt: event.isoTime })}
        onClose={() => setDiffModalId(null)}
      />
    )}
    </>
  );

  if (typeof globalThis.document === "undefined") return null;
  return createPortal(sidebarContent, globalThis.document.body);
}

// ── Add-comment gutter button ────────────────────────────────────
// Shows a "+" icon in the left margin on the cursor block or the hovered block.
function AddCommentGutter({ editor, onAddComment }: { editor: Editor | null; onAddComment: () => void }) {
  const btnRef = useRef<HTMLButtonElement | null>(null);
  // Track last block element the cursor/hover is in — used to skip redundant DOM updates
  const lastBlockRef = useRef<HTMLElement | null>(null);
  const rafRef = useRef<number | null>(null);

  // Imperatively update button position — no React state, no re-renders per keystroke
  const applyTop = useCallback((top: number | null) => {
    const btn = btnRef.current;
    if (!btn) return;
    if (top === null) {
      btn.style.display = 'none';
    } else {
      btn.style.display = '';
      btn.style.top = `${top}px`;
    }
  }, []);

  // Compute top from a block element relative to the canvas
  const topFromEl = useCallback((el: HTMLElement): number | null => {
    const canvas = document.querySelector<HTMLElement>('.editorCanvas');
    if (!canvas) return null;
    const canvasRect = canvas.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    // For tall elements (table cells, blockquotes) anchor to top of the element, not vertical centre
    const isTall = r.height > 48;
    const top = isTall
      ? r.top - canvasRect.top + 8
      : r.top - canvasRect.top + r.height / 2 - 11;
    // Never go above the canvas top
    return Math.max(0, top);
  }, []);

  useEffect(() => {
    if (!editor) return;

    // Cursor position — fires on selection change and doc updates.
    // We track which block element the cursor is in. Only compute getBCR when the
    // block element itself changes — skips work for every keystroke within same line.
    let cursorBlockEl: HTMLElement | null = null;

    const computeCursor = () => {
      const { $from } = editor.state.selection;
      let dom: Node;
      try { dom = editor.view.domAtPos($from.pos).node; } catch { cursorBlockEl = null; applyTop(null); return; }
      let el: Node | null = dom;
      while (el && el.nodeType !== Node.ELEMENT_NODE) el = el.parentNode;
      while (el && el instanceof HTMLElement && el !== editor.view.dom) {
        const d = window.getComputedStyle(el).display;
        if (d === 'block' || d === 'list-item' || d === 'table-cell') break;
        el = el.parentElement;
      }
      if (!el || !(el instanceof HTMLElement) || el === editor.view.dom || !$from.parent.textContent.trim()) {
        cursorBlockEl = null;
        if (lastBlockRef.current !== null) { lastBlockRef.current = null; applyTop(null); }
        return;
      }
      // Only update DOM if the block element changed (i.e. cursor moved to a new line)
      if (el !== cursorBlockEl) {
        cursorBlockEl = el;
        lastBlockRef.current = el;
        applyTop(topFromEl(el));
      }
    };

    const scheduleCompute = () => {
      if (rafRef.current !== null) return; // already scheduled
      rafRef.current = requestAnimationFrame(() => { rafRef.current = null; computeCursor(); });
    };

    editor.on('selectionUpdate', scheduleCompute);
    editor.on('update', scheduleCompute);
    scheduleCompute();

    // Mouse hover — independent of typing, fine to track on mousemove
    const editorEl = editor.view.dom as HTMLElement;
    let hovering = false;
    const onMove = (e: MouseEvent) => {
      let el = e.target as HTMLElement | null;
      while (el && el !== editor.view.dom) {
        if (el.matches('p,h1,h2,h3,h4,h5,h6,li,blockquote,td,th,pre')) break;
        el = el.parentElement;
      }
      if (!el || el === editor.view.dom || !el.textContent?.replace(/[​﻿\s]/g, '')) {
        if (hovering) { hovering = false; applyTop(lastBlockRef.current ? topFromEl(lastBlockRef.current) : null); }
        return;
      }
      hovering = true;
      applyTop(topFromEl(el));
    };
    const onLeave = () => {
      hovering = false;
      applyTop(lastBlockRef.current ? topFromEl(lastBlockRef.current) : null);
    };
    editorEl.addEventListener('mousemove', onMove);
    editorEl.addEventListener('mouseleave', onLeave);

    return () => {
      editor.off('selectionUpdate', scheduleCompute);
      editor.off('update', scheduleCompute);
      editorEl.removeEventListener('mousemove', onMove);
      editorEl.removeEventListener('mouseleave', onLeave);
      if (rafRef.current !== null) { cancelAnimationFrame(rafRef.current); rafRef.current = null; }
    };
  }, [editor, applyTop, topFromEl]);

  return (
    <button
      ref={btnRef}
      type="button"
      className="addCommentGutterBtn"
      style={{ display: 'none' }}
      title="Add comment"
      aria-label="Add comment"
      onClick={onAddComment}
    >
      <MessageSquarePlus size={14} />
    </button>
  );
}

type CommentGutterProps = {
  editor: Editor | null;
  activeCommentId: string | null;
  setActiveCommentId: (id: string | null) => void;
  setHistoryOpen: (open: boolean) => void;
  localComments: CommentItem[];
  submittedCommentIds: Set<string>;
};

const LINE_GROUP_PX = 10;

function CommentGutter({ editor, activeCommentId, setActiveCommentId, setHistoryOpen, localComments, submittedCommentIds }: CommentGutterProps) {
  const [groups, setGroups] = useState<{ ids: string[]; top: number }[]>([]);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (!editor) return;

    const compute = () => {
      const canvas = document.querySelector<HTMLElement>('.editorCanvas');
      if (!canvas) return;
      const canvasRect = canvas.getBoundingClientRect();
      const raw: { id: string; top: number }[] = [];

      submittedCommentIds.forEach(id => {
        const anchor = getCommentConnectorAnchor(editor, id, canvasRect);
        if (!anchor) return;
        raw.push({ id, top: anchor.y - 11 });
      });

      // Cluster marks within LINE_GROUP_PX px of each other into one icon
      const clustered: { ids: string[]; top: number }[] = [];
      for (const entry of raw) {
        const existing = clustered.find(g => Math.abs(g.top - entry.top) <= LINE_GROUP_PX);
        if (existing) {
          existing.ids.push(entry.id);
          existing.top = Math.min(existing.top, entry.top);
        } else {
          clustered.push({ ids: [entry.id], top: entry.top });
        }
      }
      setGroups(prev => {
        // Skip re-render if positions haven't meaningfully changed (within 1px)
        if (prev.length !== clustered.length) return clustered;
        for (let i = 0; i < prev.length; i++) {
          if (Math.abs((prev[i]!.top) - (clustered[i]!.top)) > 1 ||
              prev[i]!.ids.join() !== clustered[i]!.ids.join()) return clustered;
        }
        return prev; // same reference → no re-render
      });
    };

    const schedule = () => {
      if (rafRef.current !== null) return;
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        compute();
      });
    };

    compute();
    editor.on('update', schedule);
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, { passive: true });

    return () => {
      editor.off('update', schedule);
      window.removeEventListener('resize', schedule);
      window.removeEventListener('scroll', schedule);
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, [editor, submittedCommentIds]);

  return (
    <>
      {groups.map(g => {
        const isActive = g.ids.some(id => id === activeCommentId);
        const count = g.ids.length;
        return (
          <button
            key={g.ids[0]}
            type="button"
            className={`commentGutterBtn${isActive ? ' active' : ''}`}
            style={{ top: g.top }}
            title={count > 1 ? `${count} comments on this line` : 'View comment'}
            aria-label={count > 1 ? `${count} comments` : 'View comment'}
            onClick={() => { setActiveCommentId(g.ids[0]!); setHistoryOpen(true); }}
          >
            <MessageSquare size={12} />
            {count > 1 && <span className="commentGutterCount">{count}</span>}
          </button>
        );
      })}
    </>
  );
}


// ── Breadcrumb — workspace → (folder →) document ──────────────────────────────

function formatWorkspaceName(workspaceId: string): string {
  // Convert "demo-workspace" → "Demo Workspace", "my-team" → "My Team", etc.
  return workspaceId
    .split(/[-_]/)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function DocBreadcrumb({ workspaceId, docTitle }: { workspaceId: string; docTitle?: string }) {
  const [workspaceName, setWorkspaceName] = useState(formatWorkspaceName(workspaceId));

  useEffect(() => {
    const controller = new AbortController();

    // Try to fetch the real workspace name from the API
    authFetch(apiUrl(`/api/workspaces/${workspaceId}`), { signal: controller.signal })
      .then((r: any) => r.ok ? r.json() : null)
      .then((data: any) => {
        if (data?.workspace?.name) setWorkspaceName(data.workspace.name);
      })
      .catch((error: any) => {
        if (error?.name !== "AbortError") {
          /* API offline — keep formatted fallback */
        }
      });

    return () => controller.abort();
  }, [workspaceId]);

  return (
    <nav className="docBreadcrumb" aria-label="Document location">
      <a href={`/dashboard?workspaceId=${workspaceId}`} className="docBreadcrumbLink">
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" style={{ marginRight: 4, verticalAlign: "middle" }}>
          <path d="M1 6L6 1.5L11 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
          <path d="M2 5.5V10.5H5V7.5H7V10.5H10V5.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
        {workspaceName}
      </a>
      <span className="docBreadcrumbSep" aria-hidden="true">/</span>
      <span className="docBreadcrumbCurrent">{docTitle || "This document"}</span>
    </nav>
  );
}

// ── Document Outline Sidebar ───────────────────────────────────────────────

function useDocumentOutline(editor: Editor | null) {
  const [headings, setHeadings] = useState<OutlineHeading[]>([]);
  const [activeIdx, setActiveIdx] = useState(0);

  // ── Extract headings from live DOM, stamp stable attributes ───────────────
  useEffect(() => {
    if (!editor) return;

    function extract() {
      if (editor!.isDestroyed || !editor!.view) return;
      let editorEl: HTMLElement;
      try { editorEl = editor!.view.dom as HTMLElement; } catch { return; }
      const nodes = Array.from(editorEl.querySelectorAll("h1,h2,h3,h4,h5,h6")) as HTMLElement[];

      const next = buildOutlineHeadings(nodes.map((el) => ({
        level: parseInt(el.tagName.charAt(1) || "1", 10),
        text: (() => {
          const clone = el.cloneNode(true) as HTMLElement;
          clone.querySelectorAll('[contenteditable="false"]').forEach(n => n.remove());
          return clone.textContent?.trim() || "";
        })(),
      })));

      setHeadings(prev => {
        if (prev.length !== next.length) return next;
        for (let i = 0; i < prev.length; i++) {
          if (prev[i]!.text !== next[i]!.text || prev[i]!.depth !== next[i]!.depth) return next;
        }
        return prev;
      });
    }

    extract();
    editor.on("update", extract);
    return () => { editor.off("update", extract); };
  }, [editor]);

  // ── Track active heading via scroll — last heading whose top <= threshold ──
  // Uses getBoundingClientRect on the window scroll container (no IntersectionObserver
  // which can fail when the rootMargin traps the element outside the observed zone).
  useEffect(() => {
    if (!editor || headings.length === 0) return;

    let raf: number | null = null;
    function update() {
      if (editor!.isDestroyed || !editor!.view) return;
      let editorEl: HTMLElement;
      try { editorEl = editor!.view.dom as HTMLElement; } catch { return; }
      const nodes = Array.from(editorEl.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6"));
      if (nodes.length === 0) return;
      // Find the last heading that has scrolled above the 110px mark (toolbar height)
      let active = 0;
      for (let i = 0; i < nodes.length; i++) {
        if (nodes[i]!.getBoundingClientRect().top <= 110) active = i;
        else break;
      }
      setActiveIdx(prev => prev === active ? prev : active);
    }

    function schedule() {
      if (raf !== null) return;
      raf = requestAnimationFrame(() => { raf = null; update(); });
    }

    update(); // run immediately to set initial active heading
    window.addEventListener("scroll", schedule, { passive: true, capture: true });
    return () => {
      window.removeEventListener("scroll", schedule, true);
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [editor, headings]);

  return { headings, activeIdx, setActiveIdx };
}

function DocumentOutlineSidebar({ editor, open, onOpenChange }: { editor: Editor | null; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { headings, activeIdx, setActiveIdx } = useDocumentOutline(editor);
  const [sidebarLeft, setSidebarLeft] = useState<number | null>(null);
  const [hoverExpanded, setHoverExpanded] = useState(false);
  const expanded = open || hoverExpanded;
  const dotRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<number | null>(null);
  const positionFrameRef = useRef<number | null>(null);
  const collapseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  function handleMouseEnter() {
    if (collapseTimerRef.current !== null) {
      clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
    setHoverExpanded(true);
  }

  function handleMouseLeave() {
    collapseTimerRef.current = setTimeout(() => {
      collapseTimerRef.current = null;
      setHoverExpanded(false);
    }, 300);
  }

  // ── Keep the collapsed rail anchored to the editor canvas edge ────────────
  useEffect(() => {
    let canvas: HTMLElement | null = null;

    function updatePos() {
      canvas = document.querySelector(".editorCanvas") as HTMLElement | null;
      if (!canvas) return;
      const canvasLeft = canvas.getBoundingClientRect().left;
      setSidebarLeft(getDocumentOutlineLeft({
        canvasLeft,
        viewportWidth: window.innerWidth,
      }));
    }

    function scheduleUpdate() {
      if (positionFrameRef.current !== null) return;
      positionFrameRef.current = window.requestAnimationFrame(() => {
        positionFrameRef.current = null;
        updatePos();
      });
    }

    updatePos();
    const t = window.setTimeout(updatePos, 150);
    const resizeObserver = new ResizeObserver(scheduleUpdate);
    canvas = document.querySelector(".editorCanvas") as HTMLElement | null;
    if (canvas) resizeObserver.observe(canvas);
    window.addEventListener("resize", scheduleUpdate);
    window.visualViewport?.addEventListener("resize", scheduleUpdate);
    window.addEventListener("orientationchange", scheduleUpdate);
    return () => {
      window.clearTimeout(t);
      resizeObserver.disconnect();
      window.removeEventListener("resize", scheduleUpdate);
      window.visualViewport?.removeEventListener("resize", scheduleUpdate);
      window.removeEventListener("orientationchange", scheduleUpdate);
      if (positionFrameRef.current !== null) {
        window.cancelAnimationFrame(positionFrameRef.current);
        positionFrameRef.current = null;
      }
    };
  }, []);

  // ── Dot position — scroll progress % on the window ───────────────────────
  // Driven by window.scrollY so it always reflects actual reading position.
  // Re-runs when sidebarLeft becomes non-null (sidebar first appears).
  useEffect(() => {
    if (sidebarLeft === null) return;
    function updateDot() {
      const dot = dotRef.current;
      if (!dot) return;
      const root = document.scrollingElement ?? document.documentElement;
      const maxY = Math.max(1, root.scrollHeight - window.innerHeight);
      const pct = Math.min(96, Math.max(4, (window.scrollY / maxY) * 92 + 4));
      dot.style.top = `${pct}%`;
    }
    function schedule() {
      if (frameRef.current !== null) return;
      frameRef.current = window.requestAnimationFrame(() => {
        frameRef.current = null;
        updateDot();
      });
    }
    updateDot();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [sidebarLeft]);

  // Clean up on unmount
  useEffect(() => () => {
    if (collapseTimerRef.current !== null) clearTimeout(collapseTimerRef.current);
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    if (positionFrameRef.current !== null) cancelAnimationFrame(positionFrameRef.current);
  }, []);

  // ── Scroll active list item into view when sidebar is open ────────────────
  useEffect(() => {
    if (!expanded || !listRef.current) return;
    const el = listRef.current.querySelector<HTMLElement>(`[data-heading-index="${activeIdx}"]`);
    el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [activeIdx, expanded]);

  // ── Navigate to heading by clicking its outline item ─────────────────────
  function scrollToIdx(i: number) {
    if (!editor) return;

    // Query live DOM at click time — ProseMirror can recreate heading nodes
    // during reconciliation, wiping any imperatively-set attributes. Direct
    // querySelectorAll always returns the current nodes.
    const nodes = Array.from(
      editor.view.dom.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6")
    );
    const el = nodes[i];
    if (!el) return;

    setActiveIdx(i);

    const flash = () => {
      el.classList.remove("outline-heading-flash");
      void el.offsetWidth;
      el.classList.add("outline-heading-flash");
      el.addEventListener("animationend", () => el.classList.remove("outline-heading-flash"), { once: true });
    };

    const rect = el.getBoundingClientRect();
    const inView = rect.top >= 80 && rect.bottom <= window.innerHeight - 40;

    if (inView) {
      flash();
    } else {
      // window.scrollTo matches the scroll container for this layout (window is the scroller).
      const targetY = Math.max(0, rect.top + window.scrollY - 100);
      window.scrollTo({ top: targetY, behavior: "smooth" });
      setTimeout(flash, 500);
    }
  }

  if (sidebarLeft === null) return null;

  return (
    <aside
      className={`docOutlineSidebar${expanded ? " expanded" : ""}`}
      style={{ left: sidebarLeft }}
      aria-label="Document outline"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onFocus={() => onOpenChange(true)}
    >
      {/* Thin track — always visible, the hover/click target */}
      <div className="docOutlineTrack">
        <div ref={dotRef} className="docOutlineDot" />
      </div>

      {/* Headings panel — slides in on hover */}
      <nav className="docOutlinePanel" aria-hidden={!expanded}>
        <p className="docOutlinePanelTitle">Contents</p>
        <div ref={listRef} className="docOutlineList">
          {headings.length === 0 ? (
            <span className="docOutlineEmpty">No headings yet</span>
          ) : (
            headings.map((h, i) => (
              <button
                key={h.id}
                type="button"
                className={`docOutlineItem depth-${h.depth}${i === activeIdx ? " active" : ""}`}
                data-heading-index={i}
                onClick={() => scrollToIdx(i)}
                title={h.text}
              >
                <span className="docOutlineBullet" />
                <span className="docOutlineText">{h.text}</span>
              </button>
            ))
          )}
        </div>
      </nav>
    </aside>
  );
}

// ── Mention system ─────────────────────────────────────────────────────────

interface MentionItem {
  id: string;
  label: string;
  type: "human" | "agent";
  color: string;
  model?: string;
}

interface MentionListProps {
  items: MentionItem[];
  command: (item: { id: string; label: string }) => void;
  onAddCollaborators?: () => void;
}

const MentionList = React.forwardRef<
  { onKeyDown: (e: KeyboardEvent) => boolean },
  MentionListProps
>(function MentionList({ items, command, onAddCollaborators }, ref) {
  const [selected, setSelected] = useState(0);

  useEffect(() => { setSelected(0); }, [items]);

  React.useImperativeHandle(ref, () => ({
    onKeyDown({ key }: KeyboardEvent) {
      if (key === "ArrowUp") {
        setSelected(s => (s - 1 + Math.max(1, items.length)) % Math.max(1, items.length));
        return true;
      }
      if (key === "ArrowDown") {
        setSelected(s => (s + 1) % Math.max(1, items.length));
        return true;
      }
      if (key === "Enter") {
        const item = items[selected];
        if (item) command({ id: item.id, label: item.label });
        return true;
      }
      return false;
    },
  }));

  const addBtn = (
    <button
      type="button"
      className="mentionAddBtn"
      onMouseDown={(e) => {
        e.preventDefault();
        onAddCollaborators?.();
      }}
    >
      <UserPlus size={12} />
      Add collaborators
    </button>
  );

  if (items.length === 0) {
    return (
      <div className="mentionDropdown">
        <div className="mentionEmpty">
          <User size={14} style={{ opacity: 0.45 }} />
          <span>No collaborators yet</span>
        </div>
        <div className="mentionFooter">{addBtn}</div>
      </div>
    );
  }

  return (
    <div className="mentionDropdown">
      <p className="mentionDropdownLabel">Mention</p>
      {items.map((item, i) => (
        <button
          key={item.id}
          type="button"
          className={`mentionOption${i === selected ? " selected" : ""}`}
          onMouseEnter={() => setSelected(i)}
          onMouseDown={(e) => {
            e.preventDefault();
            command({ id: item.id, label: item.label });
          }}
        >
          <span
            className="mentionAvatar"
            style={{
              background: item.type === "agent" ? `${item.color}22` : item.color,
              color: item.type === "agent" ? item.color : "#fff",
              border: item.type === "agent" ? `1.5px dashed ${item.color}88` : "none",
            }}
          >
            {item.type === "agent" ? <Bot size={10} /> : item.label.charAt(0).toUpperCase()}
          </span>
          <span className="mentionOptionText">
            <span className="mentionOptionName">{item.label}</span>
            <span className="mentionOptionSub">{item.model ?? "Human"}</span>
          </span>
        </button>
      ))}
      <div className="mentionFooter">{addBtn}</div>
    </div>
  );
});

// collaboratorsRef lets the suggestion read fresh data without recreating the extension
function buildMentionExtension(
  collaboratorsRef: React.RefObject<any[]>,
  onAddCollaborators: () => void,
) {
  return Mention.configure({
    HTMLAttributes: { class: "mentionChip" },
    suggestion: {
      items({ query }: { query: string }) {
        const collab = collaboratorsRef.current ?? [];
        const all: MentionItem[] = collab.map((c: any) => ({
          id: c.id ?? c.userId,
          label: c.displayName || c.agentName || c.id || c.userId,
          type: (c.type ?? "human") as "human" | "agent",
          color: c.avatarColor || "#6366f1",
          model: c.model,
        }));
        const q = query.toLowerCase();
        return q ? all.filter(i => i.label.toLowerCase().includes(q)) : all;
      },

      render() {
        let component: ReactRenderer<{ onKeyDown: (e: KeyboardEvent) => boolean }, MentionListProps> | null = null;
        let popup: TippyInstance[] | null = null;

        return {
          onStart(props: any) {
            component = new ReactRenderer(MentionList, {
              props: { ...props, onAddCollaborators },
              editor: props.editor,
            });
            // @ts-ignore: tippy.js import type mismatch
            popup = tippy("body", {
              getReferenceClientRect: props.clientRect,
              appendTo: () => document.body,
              content: component.element,
              showOnCreate: true,
              interactive: true,
              trigger: "manual",
              placement: "bottom-start",
              arrow: false,
              offset: [0, 8],
              maxWidth: 260,
            });
          },
          onUpdate(props: any) {
            component?.updateProps({ ...props, onAddCollaborators });
            popup?.[0]?.setProps({ getReferenceClientRect: props.clientRect });
          },
          onKeyDown(props: any) {
            if (props.event.key === "Escape") { popup?.[0]?.hide(); return true; }
            return (component?.ref as any)?.onKeyDown(props.event) ?? false;
          },
          onExit() {
            popup?.[0]?.destroy();
            component?.destroy();
            popup = null;
            component = null;
          },
        };
      },
    },
  });
}

function DocumentEditorInner({ document, ydoc, myRole, isWasmReady = true }: Readonly<{ document: DocumentMetadata; ydoc: Y.Doc; myRole?: string; isWasmReady?: boolean }>) {
  const auth = useInsyncAuth();
  const [activeConnectionId, setActiveConnectionId] = useState<string | null>(null);
  // Stable ref so ConnectionsExtension can activate a connection without recreating the editor
  const activateConnectionRef = useRef<(id: string) => void>(() => {});
  // Stable ref for the delete-warning callback
  const warnDeleteRef = useRef<(payload: { labels: string[]; proceed: () => void; cancel: () => void }) => void>(() => {});
  const completeConnectionRef = useRef<(targetFragment: any) => void>(() => {});
  const startConnectionRef = useRef<(fromFragment: any) => void>(() => {});

  const [showAllConnections, setShowAllConnections] = useState(false);
  const [pendingConnectionFragment, setPendingConnectionFragment] = useState<any | null>(null);
  // True while picking the connection's first endpoint by clicking a block
  // directly, as an alternative to selecting text first.
  const [pickingConnectionStart, setPickingConnectionStart] = useState(false);
  const [saveState, setSaveState] = useState<"loading" | "saved" | "saving">("saved");
  const [editorMode, setEditorMode] = useState<EditorMode>("rich-text");
  const [toolbarExpanded, setToolbarExpanded] = useState(false);
  const [toolbarOverflow, setToolbarOverflow] = useState(false);
  const shellRef = useRef<HTMLElement | null>(null);
  const topBarRef = useRef<HTMLElement | null>(null);
  const toolbarRibbonRef = useRef<HTMLDivElement | null>(null);
  const [pageWidth, setPageWidth] = useState<"S" | "M" | "W">("M");
  const pageMaxWidth: React.CSSProperties["maxWidth"] =
    pageWidth === "S" ? 900 : pageWidth === "W" ? "calc(100vw - 64px)" : 1080;
  const [docTitle, setDocTitle] = useState(document.title);
  // Keep browser tab title in sync with the document name
  useEffect(() => {
    if (docTitle) window.document.title = `InSync - ${docTitle}`;
  }, [docTitle]);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string>(document.updatedAt || new Date().toISOString());
  const [markdownDraft, setMarkdownDraft] = useState("");
  const [accessPanelOpen, setAccessPanelOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [replaceQuery, setReplaceQuery] = useState("");
  const [searchMatches, setSearchMatches] = useState<DocumentSearchMatch[]>([]);
  const [activeSearchIndex, setActiveSearchIndex] = useState(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchMatchKeyRef = useRef("");
  const searchMatchesRef = useRef<DocumentSearchMatch[]>([]);
  const canReplaceInDocument = (myRole ?? "owner") === "owner" || (myRole ?? "owner") === "editor";

  // Single source of truth — shared cache across all consumers via useCollaborators
  const { collaborators, refresh: refreshCollaborators } = useCollaborators(document.documentId);
  const [agentSessions, setAgentSessions] = useState<any[]>([]);
  const visiblePresenceItems = useMemo(() => {
    const humans = collaborators
      .filter(c => c.type === "human" && c.id !== (typeof window !== "undefined" ? localStorage.getItem("insync_user_id") : "demo-user"))
      .map((c) => {
        const human = c as import("../../types/collaborators.js").HumanCollaborator;
        return {
          id: human.id,
          kind: "human" as const,
          label: human.displayName || "Collaborator",
          initials: human.displayName?.charAt(0).toUpperCase() || "C",
          style: { backgroundColor: human.avatarColor || "#10b981" },
        };
      });
    const agents = agentSessions.map((s) => {
      const isActive = (Date.now() - new Date(s.connectedAt).getTime()) < 5 * 60 * 1000;
      const agentTypeLabels: Record<string, string> = { "claude-code": "CC", "codex": "CX", "cursor": "CS", "unknown": "AI" };
      return {
        id: s.sessionId,
        kind: "agent" as const,
        label: `${s.displayName} · ${s.agentType} · ${isActive ? "Active now" : "Inactive"}`,
        initials: agentTypeLabels[s.agentType] ?? "AI",
        style: {
          backgroundColor: "transparent",
          background: isActive ? "rgba(167,139,250,0.18)" : "rgba(100,116,139,0.12)",
          border: `1.5px dashed ${isActive ? "#a78bfa" : "#64748b"}`,
          color: isActive ? "#a78bfa" : "#64748b",
          fontSize: 10,
        },
        active: isActive,
      };
    });
    const all = [
      {
        id: "self",
        kind: "self" as const,
        label: "You",
        initials: "U",
        style: { backgroundColor: "#6366f1", boxShadow: "0 0 0 2.5px #0d1117, 0 0 10px rgba(99,102,241,0.4)" },
      },
      ...humans,
      ...agents,
    ];
    const hasOverflow = all.length > 4;
    const visibleCount = hasOverflow ? 3 : 4;
    return {
      visible: all.slice(0, visibleCount),
      overflow: hasOverflow ? all.length - visibleCount : 0,
    };
  }, [agentSessions, collaborators]);
  // Stable ref so mention suggestion always reads latest list without recreating extension
  const collaboratorsRef = useRef<any[]>([]);
  useEffect(() => { collaboratorsRef.current = collaborators; }, [collaborators]);
  const [numberedHeadings, setNumberedHeadings] = useState(() =>
    typeof window !== "undefined" && localStorage.getItem("insync_numbered_headings") === "1"
  );
  const [showCommentMarks, setShowCommentMarks] = useState(true);
  // Bumped once after the first editor transaction so the comment sidebar re-reads
  // DOM marks that weren't in the DOM during the initial render (Yjs sync race).
  const [sidebarMarkKey, setSidebarMarkKey] = useState(0);
  const sidebarMarkKeyFired = useRef(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [recentPanelOpen, setRecentPanelOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const recentPanelTriggerRef = useRef<HTMLButtonElement>(null);
  const router = useRouter();
  const [sidebarInitialTab, setSidebarInitialTab] = useState<"comments" | "history" | "proposals" | "connections">("comments");
  const [sidebarActiveTab, setSidebarActiveTab] = useState<"comments" | "history" | "proposals" | "connections">("history");
  const [seenCommentCount, setSeenCommentCount] = useState(0);
  const [totalCommentCount, setTotalCommentCount] = useState(0);
  const [timestampGlow, setTimestampGlow] = useState(false);
  const [draftingComment, setDraftingComment] = useState<DraftComment | false>(false);
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  // IDs of comment marks that have been submitted — only these show highlight + gutter icon
  const [submittedCommentIds, setSubmittedCommentIds] = useState<Set<string>>(new Set());
  const [linkSharingPolicy, setLinkSharingPolicy] = useState<DocumentLinkSharingPolicy>(defaultLinkSharingPolicy);
  const shareUrl = useMemo(() => getShareUrl("document", document.documentId), [document.documentId]);
  const [linkCopied, setLinkCopied] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const showToast = useCallback((msg: string, durationMs = 4000) => {
    setToastMessage(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMessage(null), durationMs);
  }, []);
  const [deleteConnectionWarning, setDeleteConnectionWarning] = useState<{
    labels: string[];
    proceed: () => void;
    cancel: () => void;
  } | null>(null);
  const editorModeRef = useRef<EditorMode>("rich-text");
  const markdownDraftRef = useRef("");
  const editorSaveTimerRef = useRef<number | null>(null);
  const markdownSaveTimerRef = useRef<number | null>(null);
  const markdownFlushTimerRef = useRef<number | null>(null);
  const linkCopiedTimerRef = useRef<number | null>(null);
  const markdownTextAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const layoutRef = useRef<HTMLDivElement | null>(null);
  const connectorSvgRef = useRef<SVGSVGElement | null>(null);
  const onAddCellCommentRef = useRef<(c: any) => void>(() => {});

  useEffect(() => {
    onAddCellCommentRef.current = (c: any) => {
      setDraftingComment(c);
      setSidebarInitialTab("comments");
      setHistoryOpen(true);
    };
  }, [setDraftingComment, setSidebarInitialTab, setHistoryOpen]);

  // Wire the stable connection-activation callback now that all state setters are in scope
  // Used by ConnectionsExtension.handleClick to avoid recreating the editor on every render
  useEffect(() => {
    activateConnectionRef.current = (id: string) => {
      setActiveConnectionId(id);
      setSidebarInitialTab("connections");
      setHistoryOpen(true);
    };
    warnDeleteRef.current = (payload) => {
      setDeleteConnectionWarning(payload);
    };
  }, [setActiveConnectionId, setSidebarInitialTab, setHistoryOpen]);

  // Listen for auto-deleted connections so we can surface a toast
  useEffect(() => {
    const handler = (e: Event) => {
      const { message } = (e as CustomEvent<{ count: number; message: string }>).detail;
      showToast(message);
    };
    window.addEventListener('insync:connections-removed', handler);
    return () => window.removeEventListener('insync:connections-removed', handler);
  }, [showToast]);

  useEffect(() => {
    const root = window.document.documentElement;
    root.classList.add("documentEditorViewport");
    window.scrollTo({ left: 0, top: window.scrollY });

    return () => root.classList.remove("documentEditorViewport");
  }, []);

  const accessStorageKey = useMemo(() => `insync.linkSharing.${document.documentId}`, [document.documentId]);

  // Fetch agent sessions on mount and poll every 30s (collaborators handled by useCollaborators)
  useEffect(() => {
    let cancelled = false;
    const fetchAgentSessions = () => {
      // Show sessions from last 24h — UI chip colour distinguishes active (<5min) from inactive
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      authFetch(apiUrl(`/api/documents/${document.documentId}/agent-sessions?since=${encodeURIComponent(since)}`))
        .then(r => r.ok ? r.json() : { sessions: [] })
        .then(d => { if (!cancelled && d.sessions) setAgentSessions(d.sessions); })
        .catch(() => {});
    };
    fetchAgentSessions();
    const interval = setInterval(fetchAgentSessions, 30_000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [document.documentId]);

  const handleTitleBlur = async () => {
    if (docTitle.trim() === "" || docTitle === document.title) return;
    try {
      await authFetch(apiUrl(`/api/documents/${document.documentId}`), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: docTitle })
      });
    } catch (e) {
      console.error("Failed to save title", e);
    }
  };



  const editor = useEditor({
    immediatelyRender: false,
    shouldRerenderOnTransaction: false,
    extensions: [
      StarterKit.configure({
        undoRedo: false,
        heading: {
          levels: [1, 2, 3, 4]
        }
      }),
      TextStyle,
      Color,
      Highlight.configure({
        multicolor: true,
      }),
      Placeholder.configure({
        placeholder: "Start writing with your team and agents..."
      }),
      TaskList,
      TaskItem.configure({
        nested: true
      }),
      Table.configure({
        resizable: true,
        View: BorderTableView,
      }),
      TableRow,
      TableHeader,
      TableCell,
      Image.configure({
        allowBase64: true,
      }),
      TextAlign.configure({
        types: ['heading', 'paragraph'],
      }),
      Subscript,
      Superscript,
      FontFamily,
      Typography,
      AnchorExtension,
      AuthorshipExtension,
      CustomCaretExtension,
      LinePermalinkExtension,
      NumberedHeadingExtension,
      TableKeyboardExtension,
      DocumentSearchExtension,
      // @ts-ignore
      Mermaid,
      InlineDatabaseExtension.configure({ 
        ydoc, 
        onAddComment: (c: any) => onAddCellCommentRef.current(c) 
      }),
      Collaboration.configure({
        document: ydoc,
      }),
      ConnectionsExtension.configure({
        ydoc,
        onActivateConnection: (id) => id && activateConnectionRef.current(id),
        onWarnDelete: (payload) => warnDeleteRef.current(payload),
        onCompleteConnection: (targetFragment) => completeConnectionRef.current(targetFragment),
        onStartConnection: (fromFragment) => startConnectionRef.current(fromFragment),
      }),
      CommentMark,
      buildMentionExtension(collaboratorsRef, () => setAccessPanelOpen(true)),
    ],
    editorProps: {
      attributes: {
        class: "proseMirrorSurface",
        "aria-label": "Document body"
      },
      handleClick: (view, pos, event) => {
        const target = event.target as HTMLElement;
        const mark = target?.closest('.commentMark') as HTMLElement | null;
        if (mark) {
          const commentId = mark.getAttribute('data-comment-id');
          if (commentId) {
            setActiveCommentId(commentId);
            setSidebarInitialTab("comments");
            setHistoryOpen(true);
          }
        } else {
          // Clicked outside any comment mark — deactivate
          setActiveCommentId(null);
        }
        return false;
      },
      handleKeyDown: (_view, event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
          event.preventDefault();
          setSearchOpen(true);
          window.setTimeout(() => searchInputRef.current?.focus(), 0);
          return true;
        }
        return false;
      }
    },
    // htmlToMarkdown is a stable module import — safe to use inside useEditor config
    onUpdate: ({ editor: updatedEditor }) => {
      // First update after mount means Yjs content has landed in the DOM —
      // bump sidebarMarkKey so the comment sidebar re-reads comment mark positions.
      if (!sidebarMarkKeyFired.current) {
        sidebarMarkKeyFired.current = true;
        requestAnimationFrame(() => {
          setSidebarMarkKey(k => k + 1);
          // Register all comment marks already in the DOM as submitted so
          // connectors draw and snippets appear after reload.
          const markEls = Array.from(
            window.document.querySelectorAll<HTMLElement>('.commentMark[data-comment-id]')
          );
          const ids = new Set(markEls.map(el => el.getAttribute('data-comment-id') as string));
          if (ids.size > 0) {
            setSubmittedCommentIds(prev => {
              const merged = new Set(prev);
              ids.forEach(id => merged.add(id));
              return merged;
            });
          }
          // Cache DOM text for any comment IDs not yet in localStorage
          try {
            const stored = JSON.parse(localStorage.getItem("insync_comment_snippets") || "{}") as Record<string, string>;
            let changed = false;
            ids.forEach(id => {
              if (stored[id]) return; // already cached
              const spans = window.document.querySelectorAll<HTMLElement>(`.commentMark[data-comment-id="${id}"]`);
              const text = Array.from(spans).map(s => s.textContent ?? "").join("").trim();
              if (text) { stored[id] = text; changed = true; }
            });
            if (changed) localStorage.setItem("insync_comment_snippets", JSON.stringify(stored));
          } catch { /* ignore */ }
        });
      }
      if (editorModeRef.current === "rich-text") {
        // Compute markdown immediately into a ref (no re-render).
        // Only flush to React state at most every 120ms so typing never
        // triggers a synchronous React re-render on every keystroke.
        markdownDraftRef.current = htmlToMarkdown(updatedEditor.getHTML());
        if (markdownFlushTimerRef.current) window.clearTimeout(markdownFlushTimerRef.current);
        markdownFlushTimerRef.current = window.setTimeout(() => {
          setMarkdownDraft(markdownDraftRef.current);
        }, 120);
      }
      setLastUpdatedAt(new Date().toISOString());
      setSaveState("saving");
      if (editorSaveTimerRef.current) {
        window.clearTimeout(editorSaveTimerRef.current);
      }
      editorSaveTimerRef.current = window.setTimeout(() => {
        setSaveState("saved");
      }, SAVE_DELAY_MS);
    },
    onSelectionUpdate: ({ editor }) => {
      // Only set activeCommentId from keyboard navigation (arrow keys moving into/within a mark).
      // Click-based activation is handled exclusively in handleClick to avoid the
      // onSelectionUpdate clear racing with handleClick in the same React batch.
      if (editor.isActive("commentMark")) {
        setActiveCommentId(editor.getAttributes("commentMark").commentId || null);
      }
      // Do NOT clear here on !isActive — handleClick clears on non-comment clicks,
      // which prevents onSelectionUpdate from nulling out what handleClick just set.
    }
  }, [ydoc]);

  const clearSearchDecorations = useCallback(() => {
    if (!editor) return;
    editor.view.dispatch(
      editor.state.tr
        .setMeta(DocumentSearchPluginKey, { matches: [], activeIndex: 0 })
        .setMeta("addToHistory", false)
    );
  }, [editor]);

  const jumpToSearchMatch = useCallback((index: number, matches = searchMatches) => {
    if (!editor || matches.length === 0) return;
    const nextIndex = ((index % matches.length) + matches.length) % matches.length;
    const match = matches[nextIndex]!;
    setActiveSearchIndex(nextIndex);
    editor.view.dispatch(
      editor.state.tr
        .setSelection(TextSelection.create(editor.state.doc, match.from, match.to))
        .setMeta("addToHistory", false)
    );
    // Don't rely on the transaction's own .scrollIntoView() — like the block-hash
    // and comment-mark navigation above, it can silently no-op when the editor
    // sits behind overflow:clip ancestors (sticky toolbar/page shell), which is
    // why matches were highlighting without ever scrolling into view. Resolve
    // the match's DOM position ourselves and use the native Element method,
    // which reliably finds the real scrolling ancestor.
    requestAnimationFrame(() => {
      try {
        const domInfo = editor.view.domAtPos(match.from);
        const node = domInfo.node.nodeType === Node.TEXT_NODE ? domInfo.node.parentElement : (domInfo.node as HTMLElement);
        node?.scrollIntoView({ behavior: "smooth", block: "center" });
      } catch {
        // Selection may have shifted the doc; nothing to scroll to.
      }
    });
  }, [editor, searchMatches]);

  const recomputeSearchMatches = useCallback(() => {
    if (!editor || !searchOpen || !searchQuery.trim()) {
      if (searchMatchKeyRef.current || searchMatchesRef.current.length > 0) {
        searchMatchKeyRef.current = "";
        searchMatchesRef.current = [];
        setSearchMatches([]);
        setActiveSearchIndex(0);
      }
      return;
    }

    const nextMatches = findDocumentSearchMatches(editor.state.doc, searchQuery);
    const nextKey = nextMatches.map(match => `${match.from}:${match.to}`).join("|");
    if (nextKey === searchMatchKeyRef.current) {
      setActiveSearchIndex(index => Math.min(index, Math.max(nextMatches.length - 1, 0)));
      return;
    }

    searchMatchKeyRef.current = nextKey;
    searchMatchesRef.current = nextMatches;
    setSearchMatches(nextMatches);
    setActiveSearchIndex(index => Math.min(index, Math.max(nextMatches.length - 1, 0)));
  }, [editor, searchOpen, searchQuery]);

  useEffect(() => {
    if (!editor) return;
    let raf: number | null = null;
    const schedule = () => {
      if (raf !== null) return;
      raf = window.requestAnimationFrame(() => {
        raf = null;
        recomputeSearchMatches();
      });
    };
    recomputeSearchMatches();
    editor.on("transaction", schedule);
    return () => {
      editor.off("transaction", schedule);
      if (raf !== null) window.cancelAnimationFrame(raf);
    };
  }, [editor, recomputeSearchMatches]);

  useEffect(() => {
    if (!editor) return;
    editor.view.dispatch(
      editor.state.tr
        .setMeta(DocumentSearchPluginKey, { matches: searchMatches, activeIndex: activeSearchIndex })
        .setMeta("addToHistory", false)
    );
  }, [activeSearchIndex, editor, searchMatches]);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery("");
    setReplaceQuery("");
    setSearchMatches([]);
    setActiveSearchIndex(0);
    searchMatchKeyRef.current = "";
    searchMatchesRef.current = [];
    clearSearchDecorations();
    editor?.commands.focus();
  }, [clearSearchDecorations, editor]);

  const replaceCurrentSearchMatch = useCallback(() => {
    if (!editor || !canReplaceInDocument || searchMatches.length === 0) return;
    const match = searchMatches[Math.min(activeSearchIndex, searchMatches.length - 1)];
    if (!match) return;
    editor.view.dispatch(editor.state.tr.insertText(replaceQuery, match.from, match.to).scrollIntoView());
    window.requestAnimationFrame(recomputeSearchMatches);
  }, [activeSearchIndex, canReplaceInDocument, editor, recomputeSearchMatches, replaceQuery, searchMatches]);

  const replaceAllSearchMatches = useCallback(() => {
    if (!editor || !canReplaceInDocument || searchMatches.length === 0) return;
    const count = searchMatches.length;
    if (!window.confirm(`Replace ${count} match${count === 1 ? "" : "es"} in this document?`)) return;
    let tr = editor.state.tr;
    [...searchMatches]
      .sort((a, b) => b.from - a.from)
      .forEach((match) => {
        tr = tr.insertText(replaceQuery, match.from, match.to);
      });
    editor.view.dispatch(tr.scrollIntoView());
    showToast(`Replaced ${count} match${count === 1 ? "" : "es"}.`);
    window.requestAnimationFrame(recomputeSearchMatches);
  }, [canReplaceInDocument, editor, recomputeSearchMatches, replaceQuery, searchMatches, showToast]);

  useEffect(() => {
    completeConnectionRef.current = (targetFragment) => {
      if (pendingConnectionFragment && editor) {
        const connId = `conn-${Date.now().toString(36)}`;
        const newConn = new Y.Map();
        newConn.set('fragments', Y.Array.from([pendingConnectionFragment, targetFragment]));
        newConn.set('label', defaultConnectionLabel(editor, pendingConnectionFragment, targetFragment));
        newConn.set('createdBy', 'user');
        newConn.set('createdAt', new Date().toISOString());
        ydoc.getMap('connections').set(connId, newConn);
        setPendingConnectionFragment(null);
        if ((editor.storage as any).connections) {
          (editor.storage as any).connections.pendingConnectionFragment = null;
        }
        editor.view.dispatch(editor.view.state.tr.setMeta(ConnectionsPluginKey, { update: true }));
        setSidebarInitialTab("connections");
        setHistoryOpen(true);
      }
    };
  }, [pendingConnectionFragment, editor, ydoc, setSidebarInitialTab, setHistoryOpen]);

  useEffect(() => {
    startConnectionRef.current = (fromFragment) => {
      setPickingConnectionStart(false);
      setPendingConnectionFragment(fromFragment);
      if (editor && (editor.storage as any).connections) {
        (editor.storage as any).connections.pendingConnectionFragment = fromFragment;
      }
    };
  }, [editor]);

  useEffect(() => {
    editorModeRef.current = editorMode;
  }, [editorMode]);

  // Hash scroll — belt-and-suspenders: poll directly on the window document so we're
  // independent of Tiptap lifecycle ordering. Runs until element found or 8s elapsed.
  useEffect(() => {
    const hash = typeof window !== "undefined" ? window.location.hash.replace(/^#/, "") : "";
    if (!hash.startsWith("block-")) return;
    const id = hash.slice("block-".length);
    const start = Date.now();

    const poll = () => {
      const el = window.document.querySelector<HTMLElement>(`[data-block-id="${id}"]`);
      if (el) {
        const rect = el.getBoundingClientRect();
        const targetScrollY = window.scrollY + rect.top - window.innerHeight / 2 + rect.height / 2;
        window.scrollTo({ top: Math.max(0, targetScrollY), behavior: "smooth" });
        el.classList.remove("blockPermalinkHighlight");
        void el.offsetWidth;
        el.classList.add("blockPermalinkHighlight");
        el.addEventListener("animationend", () => el.classList.remove("blockPermalinkHighlight"), { once: true });
        return;
      }
      if (Date.now() - start < 8000) setTimeout(poll, 300);
    };

    // Start after a short delay to let the editor mount
    const t = setTimeout(poll, 400);
    return () => clearTimeout(t);
  }, []);

  // Keep ConnectionsExtension storage in sync with React activeConnectionId state
  // so the plugin's decorations correctly apply the 'active' class.
  useEffect(() => {
    if (!editor) return;
    (editor.storage as any).connections.activeConnectionId = activeConnectionId;
    editor.view.dispatch(
      editor.view.state.tr.setMeta(ConnectionsPluginKey, { update: true })
    );
  }, [editor, activeConnectionId]);

  // Sync CSS classes on all comment marks:
  //   .draft-comment    — mark not yet submitted (no highlight)
  //   .active-comment   — the currently focused mark
  //   .dimmed-comment   — other marks on the same text line as the active mark
  useEffect(() => {
    const allMarks = Array.from(
      window.document.querySelectorAll<HTMLElement>('.commentMark[data-comment-id]')
    );

    // Find vertical position of the active mark's first span
    let activeLineTop: number | null = null;
    if (activeCommentId) {
      const activeSpan = window.document.querySelector<HTMLElement>(
        `.commentMark[data-comment-id="${activeCommentId}"]`
      );
      const r = activeSpan?.getClientRects()[0];
      if (r) activeLineTop = r.top;
    }

    allMarks.forEach(el => {
      const id = el.getAttribute('data-comment-id');
      const isSubmitted = id ? submittedCommentIds.has(id) : false;
      const isActive = isSubmitted && id === activeCommentId;

      // A mark is "on the same line" if its top aligns with the active mark (within 4px)
      // and it is NOT the active mark itself.
      let isDimmed = false;
      if (isSubmitted && !isActive && activeLineTop !== null) {
        const r = el.getClientRects()[0];
        if (r && Math.abs(r.top - activeLineTop) < 4) isDimmed = true;
      }

      el.classList.toggle('draft-comment', !isSubmitted);
      el.classList.toggle('active-comment', isActive);
      el.classList.toggle('dimmed-comment', isDimmed);
    });
  }, [activeCommentId, submittedCommentIds]);

  // Toggle numbered-headings class on the nearest non-contenteditable ancestor.
  // Applying it directly to editor.view.dom (the contenteditable div) causes
  // Safari to only render ::before counter content near the cursor — making
  // the numbers appear selection-scoped rather than document-wide.
  useEffect(() => {
    const proseMirror = editor?.view.dom as HTMLElement | undefined;
    if (!proseMirror) return;
    const target = (proseMirror.closest(".editorCanvas") as HTMLElement | null) ?? proseMirror;
    target.classList.toggle("numbered-headings", numberedHeadings);
    return () => { target.classList.remove("numbered-headings"); };
  }, [numberedHeadings, editor]);

  // ── Comment connector SVG ────────────────────────────────────────────────
  // Keep stable refs so the rAF loop always reads fresh values without
  // being recreated on every render.
  const activeCommentIdRef = useRef<string | null>(null);
  useEffect(() => { activeCommentIdRef.current = activeCommentId; }, [activeCommentId]);
  const submittedCommentIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => { submittedCommentIdsRef.current = submittedCommentIds; }, [submittedCommentIds]);

  useEffect(() => {
    const svg = connectorSvgRef.current;
    const layout = layoutRef.current;
    if (!svg || !layout || !editor) return;

    if (!historyOpen || sidebarActiveTab !== "comments") {
      svg.innerHTML = '';
      return;
    }

    let rafId = 0;
    let lastHash = '';

    function draw() {
      if (!svg || !layout) return;

      const svgRect = svg.getBoundingClientRect();
      const editorCanvas = layout.querySelector<HTMLElement>('.editorCanvas');
      const sidebar = globalThis.document.querySelector<HTMLElement>('.commentCardList');

      if (!editorCanvas || !sidebar) {
        svg.innerHTML = '';
        rafId = requestAnimationFrame(draw);
        return;
      }

      const currentActiveId = activeCommentIdRef.current;
      const ids = new Set(submittedCommentIdsRef.current);
      if (draftingComment) ids.add(draftingComment.id);

      type ConnectorInfo = { id: string; x1: number; y1: number; y2: number; lineKey: string };
      const connectors: ConnectorInfo[] = [];

      ids.forEach(id => {
        const card = sidebar.querySelector<HTMLElement>(`[data-event-id="${id}"]`);
        if (!card) return;
        const anchor = getCommentConnectorAnchor(editor, id, svgRect);
        if (!anchor) return;

        const cardRect = card.getBoundingClientRect();
        connectors.push({
          id,
          x1: anchor.x,
          y1: anchor.y,
          y2: cardRect.top + cardRect.height / 2 - svgRect.top,
          lineKey: anchor.lineKey,
        });
      });

      const sidebarLeft = sidebar.getBoundingClientRect().left - svgRect.left;

      // Build a hash to skip re-render if nothing changed
      const hash = connectors.map(c => `${c.id}:${c.lineKey}:${c.x1.toFixed(1)}:${c.y1.toFixed(1)}:${c.y2.toFixed(1)}`).join('|')
        + '|active:' + (currentActiveId ?? '');
      if (hash !== lastHash) {
        lastHash = hash;

        const activeConnector = connectors.find(c => c.id === currentActiveId);
        const activeLineKey = activeConnector?.lineKey ?? null;

        const inactive = connectors.filter(c => c.id !== currentActiveId &&
          (activeLineKey === null || c.lineKey !== activeLineKey));
        const sameLine = connectors.filter(c => c.id !== currentActiveId &&
          activeLineKey !== null && c.lineKey === activeLineKey);
        const active = connectors.filter(c => c.id === currentActiveId);

        const makePath = (c: ConnectorInfo, style: 'inactive' | 'sameline' | 'active') => {
          // Bezier: exits right from text end, curves to sidebar left edge
          const cx1 = c.x1 + (sidebarLeft - c.x1) * 0.5;
          const cx2 = c.x1 + (sidebarLeft - c.x1) * 0.5;
          const color = style === 'active'
            ? 'rgba(88,166,255,0.9)'
            : style === 'sameline'
              ? 'rgba(148,163,184,0.6)'
              : 'rgba(148,163,184,0.22)';
          const sw = style === 'active' ? 1.5 : 1;
          const da = style === 'active' ? '5,3' : '3,4';
          return `<path d="M${c.x1},${c.y1} C${cx1},${c.y1} ${cx2},${c.y2} ${sidebarLeft},${c.y2}" fill="none" stroke="${color}" stroke-width="${sw}" stroke-dasharray="${da}"/>`;
        };

        svg.innerHTML = [
          ...inactive.map(c => makePath(c, 'inactive')),
          ...sameLine.map(c => makePath(c, 'sameline')),
          ...active.map(c => makePath(c, 'active')),
        ].join('');
      }

      rafId = requestAnimationFrame(draw);
    }

    rafId = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(rafId);
      if (svg) svg.innerHTML = '';
    };
  }, [draftingComment, editor, historyOpen, sidebarActiveTab]);

  // After editor mounts, wait for Yjs to sync content then register existing marks.
  // This is a belt-and-suspenders fallback in case onUpdate hasn't fired yet.
  useEffect(() => {
    if (!editor) return;
    const registerMarks = () => {
      const markEls = Array.from(
        window.document.querySelectorAll<HTMLElement>('.commentMark[data-comment-id]')
      );
      if (markEls.length === 0) return;
      const ids = new Set(markEls.map(el => el.getAttribute('data-comment-id') as string));
      setSubmittedCommentIds(prev => {
        let changed = false;
        const merged = new Set(prev);
        ids.forEach(id => { if (!merged.has(id)) { merged.add(id); changed = true; } });
        return changed ? merged : prev;
      });
      // Cache snippets from DOM for any not yet stored
      try {
        const stored = JSON.parse(localStorage.getItem("insync_comment_snippets") || "{}") as Record<string, string>;
        let changed = false;
        ids.forEach(id => {
          if (stored[id]) return;
          const spans = window.document.querySelectorAll<HTMLElement>(`.commentMark[data-comment-id="${id}"]`);
          const text = Array.from(spans).map(s => s.textContent ?? "").join("").trim();
          if (text) { stored[id] = text; changed = true; }
        });
        if (changed) localStorage.setItem("insync_comment_snippets", JSON.stringify(stored));
      } catch { /* ignore */ }
    };
    // Try immediately, then again after 500ms and 1500ms for slow Yjs syncs
    const t1 = window.setTimeout(registerMarks, 100);
    const t2 = window.setTimeout(registerMarks, 500);
    const t3 = window.setTimeout(registerMarks, 1500);
    return () => { window.clearTimeout(t1); window.clearTimeout(t2); window.clearTimeout(t3); };
  }, [editor]);

  // Mark comments as seen when the comments tab is open and visible
  useEffect(() => {
    if (historyOpen && sidebarActiveTab === "comments") {
      setSeenCommentCount(totalCommentCount);
    }
  }, [historyOpen, sidebarActiveTab, totalCommentCount]);

  const unreadCommentCount = (!historyOpen || sidebarActiveTab !== "comments")
    ? Math.max(0, totalCommentCount - seenCommentCount)
    : 0;

  const runMobileMenuAction = (action: () => void) => {
    setMobileMenuOpen(false);
    action();
  };

  const toggleInlinePanel = (tab: "proposals" | "comments" | "history") => {
    if (historyOpen && sidebarActiveTab === tab) {
      if (draftingComment) {
        removeCommentMarkById(draftingComment.id);
        setDraftingComment(false);
      }
      setHistoryOpen(false);
      return;
    }
    setSidebarInitialTab(tab);
    setHistoryOpen(true);
  };

  useEffect(() => {
    if (!editor || editorMode !== "rich-text") {
      return;
    }

    const render = () => scheduleMermaidRender();
    render();
    editor.on("update", render);
    return () => {
      editor.off("update", render);
    };
  }, [editor, editorMode]);

  useEffect(() => {
    if (!editor) {
      return;
    }

    const templateMarkdown = document.initialMarkdown?.trimEnd();
    const seedTemplateIfEmpty = () => {
      if (!templateMarkdown) return false;
      const currentMarkdown = htmlToMarkdown(editor.getHTML()).trim();
      const templateHeading = templateMarkdown.split("\n", 1)[0]?.trim();
      const legacyDesignHeading = "# Engineering Design Doc";
      const hasOnlyTemplateTitle = currentMarkdown === templateHeading || currentMarkdown === legacyDesignHeading;
      if (currentMarkdown && !hasOnlyTemplateTitle) return false;
      editor.commands.setContent(markdownToHtml(templateMarkdown), { emitUpdate: true });
      markdownDraftRef.current = templateMarkdown;
      setMarkdownDraft(templateMarkdown);
      setSaveState("saved");
      return true;
    };

    const didSeedTemplate = seedTemplateIfEmpty();
    const retryTimers = templateMarkdown && !didSeedTemplate
      ? [250, 1000].map((delay) => window.setTimeout(seedTemplateIfEmpty, delay))
      : [];

    const initialMarkdown = didSeedTemplate && templateMarkdown
      ? templateMarkdown
      : htmlToMarkdown(editor.getHTML());
    markdownDraftRef.current = initialMarkdown;
    setMarkdownDraft(initialMarkdown);
    setSaveState("saved");

    return () => {
      retryTimers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [document.initialMarkdown, editor]);

  useEffect(() => {
    const savedPolicy = window.localStorage.getItem(accessStorageKey);
    if (!savedPolicy) {
      setLinkSharingPolicy(defaultLinkSharingPolicy);
      return;
    }

    try {
      const parsedPolicy = JSON.parse(savedPolicy) as DocumentLinkSharingPolicy;
      setLinkSharingPolicy({
        ...defaultLinkSharingPolicy,
        ...parsedPolicy,
        allowTransitiveSharing: true
      });
    } catch {
      window.localStorage.removeItem(accessStorageKey);
      setLinkSharingPolicy(defaultLinkSharingPolicy);
    }
  }, [accessStorageKey]);

  const switchMode = useCallback(
    (nextMode: EditorMode) => {
      if (!editor || nextMode === editorMode) {
        return;
      }

      if (nextMode === "markdown") {
        const nextMarkdown = htmlToMarkdown(editor.getHTML());
        markdownDraftRef.current = nextMarkdown;
        setMarkdownDraft(nextMarkdown);
        editorModeRef.current = "markdown";
        setEditorMode("markdown");
        return;
      }

      // Only read from draft ref since CodeMirror updates the ref directly
      const latestMarkdown = markdownDraftRef.current;
      editor.commands.setContent(markdownToHtml(latestMarkdown), { emitUpdate: true });
      editorModeRef.current = "rich-text";
      setEditorMode("rich-text");
    },
    [editor, editorMode]
  );

  const updateMarkdownDraft = useCallback((value: string) => {
    markdownDraftRef.current = value;
    setMarkdownDraft(value);
    setSaveState("saving");
    if (markdownSaveTimerRef.current) {
      window.clearTimeout(markdownSaveTimerRef.current);
    }
    markdownSaveTimerRef.current = window.setTimeout(() => {
      if (editor) {
        const html = markdownToHtml(value);
        editor.commands.setContent(html, { emitUpdate: true });
      }
      setSaveState("saved");
    }, SAVE_DELAY_MS);
  }, [editor]);

  const updateLinkSharingPolicy = useCallback((patch: Partial<DocumentLinkSharingPolicy>) => {
    setLinkCopied(false);
    setLinkSharingPolicy((currentPolicy) => {
      const nextPolicy: DocumentLinkSharingPolicy = {
        ...currentPolicy,
        ...patch,
        allowTransitiveSharing: true,
        updatedAt: new Date().toISOString(),
        updatedByUserId: typeof window !== "undefined" ? localStorage.getItem("insync_user_id") || "demo-user" : "demo-user"
      };
      window.localStorage.setItem(accessStorageKey, JSON.stringify(nextPolicy));
      return nextPolicy;
    });
  }, [accessStorageKey]);

  const copyShareLink = useCallback(() => {
    if (!shareUrl || !linkSharingPolicy.enabled) {
      return;
    }

    const markCopied = () => {
      setLinkCopied(true);
      if (linkCopiedTimerRef.current) {
        window.clearTimeout(linkCopiedTimerRef.current);
      }
      linkCopiedTimerRef.current = window.setTimeout(() => setLinkCopied(false), LINK_COPY_TOAST_MS);
    };

    void (async () => {
      try {
        await navigator.clipboard.writeText(shareUrl);
        markCopied();
      } catch {
        const textArea = window.document.createElement("textarea");
        textArea.value = shareUrl;
        textArea.setAttribute("readonly", "true");
        textArea.style.position = "fixed";
        textArea.style.top = "-1000px";
        window.document.body.appendChild(textArea);
        textArea.select();
        window.document.execCommand("copy");
        window.document.body.removeChild(textArea);
        markCopied();
      }
    })();
  }, [linkSharingPolicy.enabled, shareUrl]);

  // Export Markdown logic
  const exportMarkdown = useCallback(() => {
    const md = markdownDraftRef.current;
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = window.document.createElement("a");
    link.href = url;
    link.download = `${document.title.replace(/\s+/g, '_').toLowerCase()}.md`;
    link.click();
    URL.revokeObjectURL(url);
  }, [document.title]);

  // Export PDF logic via react-to-print
  const documentPrintRef = useRef<HTMLDivElement>(null);

  // Toggle crosshair cursor on the canvas while a connection is being drawn
  useEffect(() => {
    const canvas = documentPrintRef.current;
    if (!canvas) return;
    canvas.classList.toggle("connecting", !!pendingConnectionFragment || pickingConnectionStart);
  }, [pendingConnectionFragment, pickingConnectionStart]);

  useEffect(() => {
    const canvas = documentPrintRef.current;
    if (!canvas) return;

    let frame: number | null = null;
    const updateTableLanes = () => {
      frame = null;
      canvas.querySelectorAll<HTMLElement>(".tableWrapper").forEach((wrapper) => {
        const parent = wrapper.parentElement;
        const parentStyle = parent ? window.getComputedStyle(parent) : null;
        const parentContentWidth = parent
          ? parent.clientWidth
            - Number.parseFloat(parentStyle?.paddingLeft || "0")
            - Number.parseFloat(parentStyle?.paddingRight || "0")
          : wrapper.clientWidth;
        const viewportWidth = window.innerWidth - wrapper.getBoundingClientRect().left - 24;
        const laneWidth = Math.max(parentContentWidth, viewportWidth);
        wrapper.style.setProperty("--table-default-width", `${Math.floor(parentContentWidth)}px`);
        wrapper.style.setProperty("--table-default-center", `${Math.floor(parentContentWidth / 2)}px`);
        wrapper.style.setProperty("--table-lane-width", `${Math.floor(laneWidth)}px`);
      });
    };
    const scheduleTableLanes = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(updateTableLanes);
    };

    const resizeObserver = new ResizeObserver(scheduleTableLanes);
    const mutationObserver = new MutationObserver(scheduleTableLanes);
    resizeObserver.observe(canvas);
    mutationObserver.observe(canvas, { childList: true, subtree: true });
    window.addEventListener("resize", scheduleTableLanes);
    scheduleTableLanes();

    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener("resize", scheduleTableLanes);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [editorMode]);

  const exportPdf = useReactToPrint({
    contentRef: documentPrintRef,
    documentTitle: document.title,
  });

  const handleCommentSubmitted = useCallback((commentId: string) => {
    setSubmittedCommentIds(prev => {
      if (prev.has(commentId)) {
        return prev;
      }
      return new Set([...prev, commentId]);
    });
    setActiveCommentId(commentId);
  }, []);

  const removeCommentMarkById = useCallback((commentId: string) => {
    if (!editor) {
      return;
    }

    const markType = editor.state.schema.marks.commentMark;
    if (!markType) {
      return;
    }

    let transaction = editor.state.tr;
    editor.state.doc.descendants((node, position) => {
      if (!node.isText) return;
      const targetMark = node.marks.find(m => m.type === markType && m.attrs.commentId === commentId);
      if (targetMark) {
        // Remove only the specific mark instance, not all commentMark marks on this range.
        // This preserves other comment marks that overlap the same text nodes.
        transaction = transaction.removeMark(position, position + node.nodeSize, targetMark);
      }
    });

    if (transaction.docChanged) {
      editor.view.dispatch(transaction);
    }

    setSubmittedCommentIds(prev => {
      if (!prev.has(commentId)) {
        return prev;
      }
      const next = new Set(prev);
      next.delete(commentId);
      return next;
    });
    setActiveCommentId(current => current === commentId ? null : current);
  }, [editor]);

  const startDraftComment = useCallback(() => {
    if (!editor) return;

    // Cancel any existing draft mark first
    if (draftingComment) {
      removeCommentMarkById(draftingComment.id);
    }

    const userHadSelection = editor.state.selection.from !== editor.state.selection.to;
    let { from, to } = editor.state.selection;
    let selectedText = "";

    if (!userHadSelection) {
      // No explicit selection: use the full current text block. Overlapping
      // comment marks are allowed so line-level comments can coexist with
      // highlighted-word comments on the same line.
      const $pos = editor.state.selection.$anchor;
      const node = $pos.parent;
      const start = $pos.start();
      const end = start + node.nodeSize - 2;
      if (start < end) {
        from = start;
        to = end;
        selectedText = editor.state.doc.textBetween(from, to, " ").trim();
        editor.chain().setTextSelection({ from, to }).run();
      }
    } else {
      selectedText = editor.state.doc.textBetween(from, to, " ").trim();
    }

    const commentId = crypto.randomUUID();

    // Only apply the mark if we have a real text range.
    // Use tr.addMark instead of setMark so we don't clobber existing commentMarks
    // on the same range (setMark removes all marks of the same type first).
    if (from < to) {
      const markType = editor.state.schema.marks.commentMark;
      if (markType) {
        const tr = editor.state.tr.addMark(from, to, markType.create({ commentId }));
        editor.view.dispatch(tr);
        editor.commands.focus();
      }
    } else {
      editor.commands.focus();
    }

    const anchorOccurrenceIndex = selectedText
      ? occurrenceIndexForRange(buildFlatTextIndex(editor.state.doc), selectedText, from)
      : undefined;

    setSidebarInitialTab("comments");
    setHistoryOpen(true);
    setActiveCommentId(commentId);
    setDraftingComment({
      id: commentId,
      from,
      to,
      selectedText,
      ...(anchorOccurrenceIndex !== undefined ? { anchorOccurrenceIndex } : {}),
    });
  }, [draftingComment, editor, removeCommentMarkById]);

  useEffect(() => {
    return () => {
      if (editorSaveTimerRef.current) {
        window.clearTimeout(editorSaveTimerRef.current);
      }
      if (markdownSaveTimerRef.current) {
        window.clearTimeout(markdownSaveTimerRef.current);
      }
      if (markdownFlushTimerRef.current) {
        window.clearTimeout(markdownFlushTimerRef.current);
      }
      if (linkCopiedTimerRef.current) {
        window.clearTimeout(linkCopiedTimerRef.current);
      }
      if (toastTimerRef.current) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // Remove orphaned draft comment mark before page unload so it never gets
  // persisted to y-indexeddb. The Yjs update queue is synchronous so removing
  // the mark here is enough to prevent the orphaned highlight from reappearing
  // after a reload.
  const draftingCommentRef = useRef<DraftComment | false>(false);
  useEffect(() => { draftingCommentRef.current = draftingComment; }, [draftingComment]);

  useEffect(() => {
    const cleanup = () => {
      const draft = draftingCommentRef.current;
      if (draft) removeCommentMarkById(draft.id);
    };
    window.addEventListener("beforeunload", cleanup);
    return () => {
      cleanup(); // also clean up on component unmount (SPA navigation)
      window.removeEventListener("beforeunload", cleanup);
    };
  }, [removeCommentMarkById]);

  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;

    let frame: number | null = null;
    const syncChromeMetrics = () => {
      frame = null;
      const topbarHeight = topBarRef.current?.getBoundingClientRect().height ?? 65;
      const ribbonHeight = toolbarRibbonRef.current?.getBoundingClientRect().height ?? 0;
      const toolbar = toolbarRibbonRef.current?.querySelector<HTMLElement>(".editorToolbar");
      const toolbarRail = toolbarRibbonRef.current?.querySelector<HTMLElement>(".editorToolbarRail");
      let nextToolbarOverflow = false;

      if (toolbar) {
        // Sum the leaf tools/dividers rather than toolbar.children: the
        // toolbar's direct children are ".tbSection" wrappers rendered with
        // display:contents in collapsed mode (no box of their own), and
        // toolbar.scrollWidth is unusable once the row is wrapped in the
        // expanded state (wrapped content no longer overflows horizontally,
        // which would read as "fits" and immediately auto-collapse again).
        // Individual button/divider widths stay constant across both modes.
        const items = toolbar.querySelectorAll<HTMLElement>(".tbGroup > *, .tbDivider");
        const toolWidth = Array.from(items).reduce((total, element) => {
          const styles = window.getComputedStyle(element);
          return total + element.offsetWidth + Number.parseFloat(styles.marginLeft || "0") + Number.parseFloat(styles.marginRight || "0");
        }, 0);
        const collapsedWidth = toolbar.clientWidth;
        nextToolbarOverflow = toolWidth > collapsedWidth + 1;
      }

      shell.style.setProperty("--editor-topbar-height", `${Math.ceil(topbarHeight)}px`);
      shell.style.setProperty("--editor-ribbon-height", `${Math.ceil(ribbonHeight)}px`);
      setToolbarOverflow((current) => current === nextToolbarOverflow ? current : nextToolbarOverflow);
      if (!nextToolbarOverflow && toolbarExpanded) setToolbarExpanded(false);
    };
    const scheduleSync = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(syncChromeMetrics);
    };

    const observer = new ResizeObserver(scheduleSync);
    if (topBarRef.current) observer.observe(topBarRef.current);
    if (toolbarRibbonRef.current) observer.observe(toolbarRibbonRef.current);
    const toolbarRail = toolbarRibbonRef.current?.querySelector<HTMLElement>(".editorToolbarRail");
    const toolbar = toolbarRibbonRef.current?.querySelector<HTMLElement>(".editorToolbar");
    if (toolbarRail) observer.observe(toolbarRail);
    if (toolbar) observer.observe(toolbar);
    window.addEventListener("resize", scheduleSync);
    // Run synchronously (not via rAF) for the very first measurement: this
    // effect is a layout effect, so an unscheduled first call still lands
    // before paint — avoiding a flash where undo/redo clip at the left edge
    // under the default centered layout before overflow is detected.
    syncChromeMetrics();

    return () => {
      observer.disconnect();
      window.removeEventListener("resize", scheduleSync);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [editorMode, pageWidth, toolbarExpanded]);

  return (
    <main ref={shellRef} className="documentEditorShell">
      <header ref={topBarRef} className="editorTopBar">
        <div className="mobileEditorNav">
          <Popover.Root open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
            <Popover.Trigger asChild>
              <button
                type="button"
                className="mobileEditorMenuTrigger"
                aria-label={mobileMenuOpen ? "Close document menu" : "Open document menu"}
                title="Document menu"
              >
                <Menu size={21} aria-hidden="true" />
              </button>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content
                className="mobileEditorMenu"
                align="start"
                sideOffset={8}
                collisionPadding={8}
                aria-label="Document menu"
              >
                <div className="mobileEditorMenuHeading">{docTitle || "Untitled document"}</div>
                <div className="mobileEditorMenuSection">
                  <a className="mobileEditorMenuItem" href={`/dashboard?workspaceId=${encodeURIComponent(document.workspaceId)}`}>
                    <Home size={17} aria-hidden="true" /><span>Dashboard</span>
                  </a>
                  <a className="mobileEditorMenuItem" href={`/dashboard?workspaceId=${encodeURIComponent(document.workspaceId)}`}>
                    <FileText size={17} aria-hidden="true" /><span>Switch workspace</span>
                  </a>
                  <a className="mobileEditorMenuItem" href={`/dashboard/access?workspaceId=${encodeURIComponent(document.workspaceId)}&documentId=${encodeURIComponent(document.documentId)}`}>
                    <LockKeyhole size={17} aria-hidden="true" /><span>Access control</span>
                  </a>
                  <a className="mobileEditorMenuItem" href={`/dashboard/settings?workspaceId=${encodeURIComponent(document.workspaceId)}`}>
                    <Settings size={17} aria-hidden="true" /><span>Settings</span>
                  </a>
                </div>

                <div className="mobileEditorMenuSection">
                  <div className="mobileEditorMenuLabel">Document mode</div>
                  <div className="mobileEditorModeToggle" role="group" aria-label="Document mode">
                    <button type="button" aria-pressed={editorMode === "rich-text"} onClick={() => runMobileMenuAction(() => switchMode("rich-text"))}>Rich Text</button>
                    <button type="button" aria-pressed={editorMode === "markdown"} disabled={!isWasmReady} onClick={() => runMobileMenuAction(() => switchMode("markdown"))}>Markdown</button>
                  </div>
                  <button type="button" className="mobileEditorMenuItem" onClick={() => runMobileMenuAction(() => setAccessPanelOpen(true))}>
                    <Share2 size={17} aria-hidden="true" /><span>Share</span>
                  </button>
                </div>

                <div className="mobileEditorMenuSection">
                  <div className="mobileEditorMenuLabel">Page width</div>
                  <div className="mobileEditorWidthToggle" role="group" aria-label="Page width">
                    {([['S', 'Small'], ['M', 'Medium'], ['W', 'Wide']] as const).map(([value, label]) => (
                      <button key={value} type="button" aria-pressed={pageWidth === value} onClick={() => setPageWidth(value)}>{label}</button>
                    ))}
                  </div>
                  <button type="button" className="mobileEditorMenuItem" aria-pressed={showCommentMarks} onClick={() => setShowCommentMarks(value => !value)}>
                    <Highlighter size={17} aria-hidden="true" /><span>Comment highlights</span>{showCommentMarks ? <Check size={16} aria-hidden="true" /> : null}
                  </button>
                  <button
                    type="button"
                    className="mobileEditorMenuItem"
                    aria-expanded={historyOpen}
                    onClick={() => runMobileMenuAction(() => {
                      if (historyOpen && draftingComment) {
                        removeCommentMarkById(draftingComment.id);
                        setDraftingComment(false);
                      }
                      if (!historyOpen) setSidebarInitialTab("comments");
                      setHistoryOpen(value => !value);
                    })}
                  >
                    <PanelRightClose size={17} aria-hidden="true" /><span>{historyOpen ? "Close collaboration" : "Open collaboration"}</span>
                    {unreadCommentCount > 0 ? <span className="documentOptionsCount">{unreadCommentCount > 9 ? "9+" : unreadCommentCount}</span> : null}
                  </button>
                  <button type="button" className="mobileEditorMenuItem" onClick={() => runMobileMenuAction(exportMarkdown)}>
                    <FileDown size={17} aria-hidden="true" /><span>Export Markdown</span>
                  </button>
                  <button type="button" className="mobileEditorMenuItem" onClick={() => runMobileMenuAction(() => exportPdf())}>
                    <Download size={17} aria-hidden="true" /><span>Export PDF</span>
                  </button>
                </div>

                <div className="mobileEditorMenuSection">
                  <div className="mobileEditorSaveStatus" role="status"><Save size={15} aria-hidden="true" />{saveState === "saving" ? "Saving local draft" : "Local draft saved"}</div>
                  <button type="button" className="mobileEditorMenuItem" onClick={() => runMobileMenuAction(() => void auth.logout())}>
                    <LogOut size={17} aria-hidden="true" /><span>Log out</span>
                  </button>
                </div>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
          <a className="mobileEditorBrand" href={`/dashboard?workspaceId=${document.workspaceId}`} aria-label="Back to dashboard">
            <img src="/logo.svg" alt="" width={28} height={28} />
            <span>{docTitle || "Untitled"}</span>
          </a>
        </div>
        <div className="editorTopBarLeft">
          <a className="editorBrand" href={`/dashboard?workspaceId=${document.workspaceId}`} aria-label="Back to dashboard">
            <img src="/logo.svg" alt="Insync Logo" width={40} height={40} style={{ marginRight: "8px" }} />
            Insync
          </a>
        </div>
        <div className="editorStatus">
          <div className="modeToggle" role="group" aria-label="Document mode">
            <button
              type="button"
              aria-pressed={editorMode === "rich-text"}
              className={editorMode === "rich-text" ? "active" : undefined}
              onMouseDown={() => {
                // Draft ref is already updated onChange
              }}
              onClick={() => switchMode("rich-text")}
            >
              Rich Text
            </button>
            <button
              type="button"
              aria-pressed={editorMode === "markdown"}
              className={editorMode === "markdown" ? "active" : undefined}
              onClick={() => switchMode("markdown")}
              disabled={!isWasmReady}
              title={!isWasmReady ? "Markdown view is initialising…" : undefined}
            >
              Markdown
            </button>
          </div>
          <button
            type="button"
            className={linkSharingPolicy.enabled ? "shareButton active" : "shareButton"}
            onClick={() => setAccessPanelOpen(true)}
          >
            {linkSharingPolicy.enabled ? <Share2 size={16} /> : <LockKeyhole size={16} />}
            Share
          </button>
          <DocumentOptions
            pageWidth={pageWidth}
            onPageWidth={setPageWidth}
            showCommentMarks={showCommentMarks}
            onToggleCommentMarks={() => setShowCommentMarks(v => !v)}
            historyOpen={historyOpen}
            unreadCommentCount={unreadCommentCount}
            onToggleHistory={() => {
              if (historyOpen && draftingComment) {
                removeCommentMarkById(draftingComment.id);
                setDraftingComment(false);
              }
              if (!historyOpen) setSidebarInitialTab("comments");
              setHistoryOpen(prev => !prev);
            }}
            onExportMarkdown={exportMarkdown}
            onExportPdf={() => exportPdf()}
            onLogout={() => void auth.logout()}
            saving={saveState === "saving"}
          />
        </div>
      </header>

      <RecentPanel
        open={recentPanelOpen}
        onClose={() => {
          setRecentPanelOpen(false);
          window.setTimeout(() => recentPanelTriggerRef.current?.focus(), 0);
        }}
        onOpen={() => setRecentPanelOpen(true)}
        onSelectWorkspace={(workspaceId) => router.push(`/dashboard?workspaceId=${workspaceId}`)}
      />

      {accessPanelOpen && (
        <ShareModal
          nodeType="document"
          workspaceId={document.workspaceId}
          nodeId={document.documentId}
          nodeLabel={docTitle}
          shareUrl={shareUrl}
          onClose={() => setAccessPanelOpen(false)}
          myRole={myRole ?? "owner"}
          collaborators={collaborators}
          onCollaboratorRemoved={refreshCollaborators}
        />
      )}

      {editorMode === "rich-text" ? (
        <div ref={toolbarRibbonRef} className={`editorToolbarRibbon${toolbarExpanded ? " expanded" : ""}${toolbarOverflow ? " hasOverflow" : ""}`}>
          <button
            type="button"
            ref={recentPanelTriggerRef}
            className={`iconButton editorToolbarRecentButton${recentPanelOpen ? " active" : ""}`}
            aria-label={recentPanelOpen ? "Close recent and shared documents" : "Open recent and shared documents"}
            aria-pressed={recentPanelOpen}
            aria-expanded={recentPanelOpen}
            aria-controls="recent-documents-panel"
            onClick={() => setRecentPanelOpen(v => !v)}
            title="Recent & shared"
          >
            <Menu size={18} aria-hidden="true" />
          </button>
          <div
            className="editorToolbarRail"
            style={{ maxWidth: pageMaxWidth }}
          >
            <EditorToolbar
              editor={editor}
              onAddComment={startDraftComment}
              onToggleSearch={() => {
                setSearchOpen((open) => {
                  const nextOpen = !open;
                  if (nextOpen) window.setTimeout(() => searchInputRef.current?.focus(), 0);
                  return nextOpen;
                });
              }}
              searchOpen={searchOpen}
              canvasRef={documentPrintRef}
              onToggleSeparator={() => toggleRowSeparator(editor)}
              numberedHeadings={numberedHeadings}
              onToggleNumberedHeadings={() => { const next = !numberedHeadings; setNumberedHeadings(next); localStorage.setItem("insync_numbered_headings", next ? "1" : "0"); }}
              ydoc={ydoc}
              pendingConnectionFragment={pendingConnectionFragment}
              setPendingConnectionFragment={setPendingConnectionFragment}
              pickingConnectionStart={pickingConnectionStart}
              setPickingConnectionStart={setPickingConnectionStart}
              setActiveTab={(tab) => {
                setSidebarInitialTab(tab);
                setHistoryOpen(true);
              }}
            />
            <button
              type="button"
              className="editorToolbarExpandButton"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setToolbarExpanded((expanded) => !expanded)}
              aria-expanded={toolbarExpanded}
              aria-controls="document-formatting-toolbar"
              aria-label={toolbarExpanded ? "Collapse formatting toolbar" : "Expand formatting toolbar"}
              title={toolbarExpanded ? "Show fewer tools" : "Show more tools"}
            >
              {toolbarExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
            </button>
            {searchOpen && (
              <DocumentSearchBar
                activeIndex={activeSearchIndex}
                canReplace={canReplaceInDocument}
                matchCount={searchMatches.length}
                onClose={closeSearch}
                onNext={() => jumpToSearchMatch(activeSearchIndex + 1)}
                onPrevious={() => jumpToSearchMatch(activeSearchIndex - 1)}
                onReplaceAll={replaceAllSearchMatches}
                onReplaceCurrent={replaceCurrentSearchMatch}
                query={searchQuery}
                replaceQuery={replaceQuery}
                searchInputRef={searchInputRef}
                setQuery={setSearchQuery}
                setReplaceQuery={setReplaceQuery}
              />
            )}
          </div>
        </div>
      ) : null}

      <div className="presenceAvatars" aria-label="Document collaborators">
        {visiblePresenceItems.visible.map((item, index) => (
          <button
            key={item.id}
            type="button"
            className={`presenceAvatarBubble${item.kind === "agent" ? " agentPresenceChip" : ""}`}
            title={item.label}
            aria-label={item.label}
            onClick={() => setAccessPanelOpen(true)}
            style={{ ...item.style, zIndex: 20 - index }}
          >
            {item.initials}
            {item.kind === "agent" ? (
              <span
                className={`agentPresenceDot${item.active ? " active" : ""}`}
                aria-hidden="true"
              />
            ) : null}
          </button>
        ))}
        {visiblePresenceItems.overflow > 0 ? (
          <button
            type="button"
            className="presenceOverflowBubble"
            title={`${visiblePresenceItems.overflow} more collaborators`}
            aria-label={`${visiblePresenceItems.overflow} more collaborators`}
            onClick={() => setAccessPanelOpen(true)}
          >
            +{visiblePresenceItems.overflow}
          </button>
        ) : null}
        <button
          type="button"
          className="addCollaboratorBtn"
          title="Invite collaborators"
          aria-label="Invite collaborators"
          onClick={() => setAccessPanelOpen(true)}
        >
          <UserPlus size={15} />
        </button>
      </div>

      <DocumentOutlineSidebar editor={editor} open={outlineOpen} onOpenChange={setOutlineOpen} />

      <section
        className="editorLayout"
        style={{ maxWidth: pageMaxWidth }}
      >
        <div className={`editorEdgeRailRight${historyOpen ? " panelOpen" : ""}`} role="group" aria-label="Document activity">
          <div className="editorInlineEdgeGroup">
            {([
              { tab: "proposals", label: "Edits", icon: <Sparkles size={18} aria-hidden="true" /> },
              { tab: "comments", label: "Comments", icon: <MessageSquare size={18} aria-hidden="true" /> },
              { tab: "history", label: "History", icon: <Clock size={18} aria-hidden="true" /> },
            ] as const).map(({ tab, label, icon }) => (
              <button
                key={tab}
                type="button"
                className={`editorInlineEdgeAction${historyOpen && sidebarActiveTab === tab ? " active" : ""}`}
                aria-label={`${historyOpen && sidebarActiveTab === tab ? "Close" : "Open"} ${label.toLowerCase()} panel${tab === "comments" && unreadCommentCount > 0 ? `, ${unreadCommentCount} unread comments` : ""}`}
                aria-pressed={historyOpen && sidebarActiveTab === tab}
                onClick={() => toggleInlinePanel(tab)}
                title={label}
              >
                {icon}
                {tab === "comments" && unreadCommentCount > 0 && (
                  <span className="editorInlineEdgeActionBadge" aria-hidden="true">
                    {unreadCommentCount > 99 ? "99+" : unreadCommentCount}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>
        <div className="editorTitleBlock">
          <DocBreadcrumb workspaceId={document.workspaceId} docTitle={docTitle} />
          <input
            className="docTitleInput"
            value={docTitle}
            onChange={(e) => setDocTitle(e.target.value)}
            onBlur={handleTitleBlur}
            onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
            aria-label="Document title"
          />
          <div
            className={`docTimestampHeader${timestampGlow ? " glow" : ""}`}
            onClick={() => {
              setTimestampGlow(true);
              setSidebarInitialTab("history");
              setHistoryOpen(true);
              setTimeout(() => setTimestampGlow(false), 1200);
            }}
            title="View document history"
          >
            <span>Created {new Date(document.createdAt).toLocaleString()}</span>
            <span>Updated {new Date(lastUpdatedAt).toLocaleString()}</span>
          </div>
        </div>

        <div className="editorLayoutWrapper" ref={layoutRef} style={{ position: "relative" }}>
          <svg
            ref={connectorSvgRef}
            aria-hidden="true"
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              pointerEvents: "none",
              overflow: "visible",
              zIndex: 5,
            }}
          />
          {/* Connection-mode status strip — visible while picking either endpoint by click */}
          {(pendingConnectionFragment || pickingConnectionStart) && (
            <div className="connectionModeStrip">
              <Waypoints size={13} style={{ flexShrink: 0 }} />
              <span>
                {pendingConnectionFragment
                  ? "Click any block in the document to connect it to your selection."
                  : "Click any block in the document to start a connection from it."}
              </span>
              <button
                type="button"
                className="connectionModeStripCancel"
                onClick={() => {
                  setPendingConnectionFragment(null);
                  setPickingConnectionStart(false);
                  if (editor) {
                    (editor.storage as any).connections.pendingConnectionFragment = null;
                    (editor.storage as any).connections.pickingFirstByClick = false;
                    editor.view.dispatch(editor.view.state.tr.setMeta(ConnectionsPluginKey, { update: true }));
                  }
                }}
              >
                <X size={12} /> Cancel
              </button>
            </div>
          )}
          <section ref={documentPrintRef} className={`editorCanvas${pendingConnectionFragment || pickingConnectionStart ? " connecting" : ""}${!showCommentMarks ? " hide-comment-marks" : ""}`} aria-label={editorMode === "rich-text" ? "Rich Text editor" : "Markdown editor"}>
            <AddCommentGutter editor={editor} onAddComment={startDraftComment} />
            <CommentGutter
              editor={editor}
              activeCommentId={activeCommentId}
              setActiveCommentId={setActiveCommentId}
              setHistoryOpen={(open) => {
                if (open) setSidebarInitialTab("comments");
                setHistoryOpen(open);
              }}
              localComments={[]}
              submittedCommentIds={submittedCommentIds}
            />
            {editorMode === "rich-text" ? (
              <>
                <EditorContent editor={editor} />
                {editor && <ConnectionsOverlay
                  editor={editor}
                  ydoc={ydoc}
                  activeConnectionId={activeConnectionId}
                  showAll={showAllConnections}
                  pendingFromAbs={pendingConnectionFragment?.fromAbs ?? null}
                />}
                {editor && <EditorBubbleMenu 
                  editor={editor} 
                  onAddComment={startDraftComment} 
                  ydoc={ydoc}
                  pendingConnectionFragment={pendingConnectionFragment}
                  setPendingConnectionFragment={setPendingConnectionFragment}
                  setActiveTab={(tab) => {
                    setSidebarInitialTab(tab);
                    setHistoryOpen(true);
                  }}
                />}
              </>
            ) : (
              <div className="cm-theme-wrapper">
                <CodeMirror
                  value={markdownDraft}
                  extensions={[codemirrorMarkdown(), EditorView.lineWrapping]}
                  theme={vscodeDark}
                  onChange={(value) => updateMarkdownDraft(value)}
                  basicSetup={{
                    lineNumbers: true,
                    highlightActiveLineGutter: true,
                    foldGutter: true,
                  }}
                />
              </div>
            )}
          </section>

          <CommentScrollMinimap
            editor={editor}
            submittedCommentIds={submittedCommentIds}
            activeCommentId={activeCommentId}
            onJump={(id) => {
              setActiveCommentId(id);
              const mark = globalThis.document?.querySelector<HTMLElement>(`.commentMark[data-comment-id="${id}"]`);
              mark?.scrollIntoView({ behavior: "smooth", block: "center" });
            }}
          />

        </div>
      </section>

      <DocumentCollaborationSidebar
        open={historyOpen}
        onClose={() => {
          if (draftingComment) {
            removeCommentMarkById(draftingComment.id);
            setDraftingComment(false);
          }
          setHistoryOpen(false);
        }}
        onOpen={() => {
          setSidebarInitialTab("comments");
          setHistoryOpen(true);
        }}
        documentId={document.documentId}
        workspaceId={document.workspaceId}
        draftComment={draftingComment}
        setDraftComment={setDraftingComment}
        onCancelDraft={(draft) => {
          removeCommentMarkById(draft.id);
        }}
        activeCommentId={activeCommentId}
        setActiveCommentId={setActiveCommentId}
        onCommentSubmitted={handleCommentSubmitted}
        onDiscardComment={removeCommentMarkById}
        initialTab={sidebarInitialTab}
        onTabChange={(tab) => {
          setSidebarActiveTab(tab);
          setSidebarInitialTab(tab);
        }}
        editor={editor}
        ydoc={ydoc}
        activeConnectionId={activeConnectionId}
        setActiveConnectionId={setActiveConnectionId}
        onShowAllConnections={setShowAllConnections}
        onCommentCountChange={setTotalCommentCount}
        markLayoutKey={sidebarMarkKey}
      />

      {/* Connection delete confirmation modal */}
      {deleteConnectionWarning && (
        <div className="connectionDeleteOverlay" role="dialog" aria-modal="true" aria-labelledby="connDelTitle">
          <div className="connectionDeleteModal">
            <h3 id="connDelTitle" className="connectionDeleteTitle">Delete connected text?</h3>
            <p className="connectionDeleteBody">
              This text is part of {deleteConnectionWarning.labels.length === 1 ? "a connection" : `${deleteConnectionWarning.labels.length} connections`}:
            </p>
            <ul className="connectionDeleteList">
              {deleteConnectionWarning.labels.map((l, i) => (
                <li key={i}>{l}</li>
              ))}
            </ul>
            <p className="connectionDeleteBody">
              Deleting it will remove {deleteConnectionWarning.labels.length === 1 ? "that connection" : "those connections"} permanently.
            </p>
            <div className="connectionDeleteActions">
              <button
                type="button"
                className="connectionDeleteCancel"
                onClick={() => { deleteConnectionWarning.cancel(); setDeleteConnectionWarning(null); }}
              >
                Keep text
              </button>
              <button
                type="button"
                className="connectionDeleteConfirm"
                onClick={() => { deleteConnectionWarning.proceed(); setDeleteConnectionWarning(null); }}
              >
                Delete anyway
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Global toast — used for transient non-blocking notifications */}
      {toastMessage && (
        <div className="editorToast" role="status" aria-live="polite">
          {toastMessage}
        </div>
      )}
    </main>
  );
}

function DocumentContextMenu({ editor, canvasRef, onAddComment, onToggleSeparator, onSetLink, onAddImage }: {
  editor: Editor;
  canvasRef: React.RefObject<HTMLElement | null>;
  onAddComment: () => void;
  onToggleSeparator: () => void;
  onSetLink: () => void;
  onAddImage: () => void;
}) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [, setTick] = useState(0);

  // Clamp menu to viewport after it renders
  useEffect(() => {
    if (!menu || !menuRef.current) return;
    const el = menuRef.current;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const MARGIN = 8;
    let { x, y } = menu;
    if (x + rect.width + MARGIN > vw) x = vw - rect.width - MARGIN;
    if (y + rect.height + MARGIN > vh) y = vh - rect.height - MARGIN;
    if (x < MARGIN) x = MARGIN;
    if (y < MARGIN) y = MARGIN;
    if (x !== menu.x || y !== menu.y) setMenu({ x, y });
  }, [menu]);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const onContext = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest(".ProseMirror")) return;
      e.preventDefault();
      setTick(t => t + 1);
      setMenu({ x: e.clientX, y: e.clientY });
    };
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(null);
    };
    el.addEventListener("contextmenu", onContext);
    document.addEventListener("mousedown", onDown);
    return () => { el.removeEventListener("contextmenu", onContext); document.removeEventListener("mousedown", onDown); };
  }, [editor, canvasRef]);

  if (!menu) return null;

  const inTable = editor.isActive("table");
  const hasSelection = !editor.state.selection.empty;

  const item = (label: string, icon: React.ReactNode, action: () => void, active = false, danger = false) => (
    <button
      key={label}
      className={`tableCtxItem${active ? " active" : ""}${danger ? " danger" : ""}`}
      onMouseDown={e => { e.preventDefault(); action(); setMenu(null); }}
      type="button"
    >
      <span className="tableCtxIcon">{icon}</span>
      {label}
    </button>
  );

  return (
    <div ref={menuRef} className={`tableCtxMenu${inTable ? "" : " docCtxMenu"}`} style={{ top: menu.y, left: menu.x }}>
      {inTable ? (
        /* ── Table context: same as the sticky toolbar ── */
        <>
          <div className="tableCtxSection">
            {item("Add row above",    <Rows3 size={14} />,              () => editor.chain().focus().addRowBefore().run())}
            {item("Add row below",    <Rows3 size={14} />,              () => editor.chain().focus().addRowAfter().run())}
            {item("Delete row",       <PanelBottomClose size={14} />,   () => editor.chain().focus().deleteRow().run(), false, true)}
          </div>
          <div className="tableCtxDivider" />
          <div className="tableCtxSection">
            {item("Add column before", <Columns3 size={14} />,          () => editor.chain().focus().addColumnBefore().run())}
            {item("Add column after",  <Columns3 size={14} />,          () => editor.chain().focus().addColumnAfter().run())}
            {item("Delete column",     <PanelLeftClose size={14} />,    () => editor.chain().focus().deleteColumn().run(), false, true)}
          </div>
          <div className="tableCtxDivider" />
          <div className="tableCtxSection">
            {item("Toggle header row", <TableRowsSplit size={14} />,    () => editor.chain().focus().toggleHeaderRow().run())}
            {item("Merge cells",       <TableCellsMerge size={14} />,   () => editor.chain().focus().mergeCells().run())}
            {item("Split cell",        <TableCellsSplit size={14} />,   () => editor.chain().focus().splitCell().run())}
            {item("Row separator",     <SeparatorHorizontal size={14} />, onToggleSeparator, getRowSeparator(editor))}
          </div>
          <div className="tableCtxDivider" />
          <div className="tableCtxSection">
            {item("Delete table", <Trash2 size={14} />, () => editor.chain().focus().deleteTable().run(), false, true)}
          </div>
        </>
      ) : (
        /* ── General document context ── */
        <>
          <div className="tableCtxSection">
            <div className="tableCtxSectionLabel">Insert</div>
            {item("Insert table",    <TableIcon size={14} />,    () => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run())}
            {item("Insert database", <DatabaseIcon size={14} />, () => editor.chain().focus().insertInlineDatabase().run())}
            {item("Insert link",   <Link2 size={14} />,           onSetLink, editor.isActive("link"))}
            {item("Insert image",  <ImageIcon size={14} />,       onAddImage)}
            {item(
              blockHasAnchor(editor) ? "Remove bookmark" : "Insert bookmark",
              <Anchor size={14} />,
              () => blockHasAnchor(editor) ? editor.chain().focus().removeAnchor().run() : editor.chain().focus().insertAnchor().run(),
              blockHasAnchor(editor)
            )}
            {hasSelection && item("Add comment", <MessageSquarePlus size={14} />, onAddComment)}
          </div>
          <div className="tableCtxDivider" />
          <div className="tableCtxSection">
            {item("Clear formatting", <Eraser size={14} />, () => editor.chain().focus().clearNodes().unsetAllMarks().run(), false)}
          </div>
        </>
      )}
    </div>
  );
}


function EditorBubbleMenu({ 
  editor, 
  onAddComment,
  ydoc,
  pendingConnectionFragment,
  setPendingConnectionFragment,
  setActiveTab
}: { 
  editor: Editor; 
  onAddComment: () => void;
  ydoc: Y.Doc;
  pendingConnectionFragment: any | null;
  setPendingConnectionFragment: React.Dispatch<React.SetStateAction<any | null>>;
  setActiveTab: (tab: "connections") => void;
}) {
  const [openPicker, setOpenPicker] = useState<'text' | 'highlight' | null>(null);
  const colors = ["#ef4444", "#f97316", "#eab308", "#22c55e", "#3b82f6", "#a855f7", "#ec4899", "#000000", "#ffffff"];

  useEffect(() => {
    const handleSelectionUpdate = () => {
      if (editor.state.selection.empty) {
        setOpenPicker(null);
      }
    };
    editor.on('selectionUpdate', handleSelectionUpdate);
    return () => {
      editor.off('selectionUpdate', handleSelectionUpdate);
    };
  }, [editor]);

  if (openPicker) {
    return (
      <BubbleMenu editor={editor}>
        <div style={{ display: "flex", flexDirection: "column", gap: "8px", padding: "8px", borderRadius: "8px", border: "1px solid var(--border-color)", background: "var(--bg-glass)", backdropFilter: "blur(12px)", boxShadow: "var(--shadow-md)" }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: "4px" }}>
            {colors.map(c => (
              <button 
                key={c} 
                onClick={() => {
                  if (openPicker === 'text') editor.chain().focus().setColor(c).run();
                  else editor.chain().focus().toggleHighlight({ color: c }).run();
                  setOpenPicker(null);
                }} 
                style={{ width: 24, height: 24, backgroundColor: c, border: "1px solid #ccc", borderRadius: "4px", cursor: "pointer" }} 
              />
            ))}
          </div>
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <ToolbarButton label="Clear" onClick={() => {
               if (openPicker === 'text') editor.chain().focus().unsetColor().run();
               else editor.chain().focus().unsetHighlight().run();
               setOpenPicker(null);
            }}>
              <span style={{ fontSize: 12 }}>Clear</span>
            </ToolbarButton>
            <ToolbarButton label="Back" onClick={() => { setOpenPicker(null); editor.commands.focus(); }}>
              <span style={{ fontSize: 12 }}>Back</span>
            </ToolbarButton>
          </div>
        </div>
      </BubbleMenu>
    );
  }

  const completeConnection = () => {
    const toFragment = captureSelectionAsFragment(editor, ydoc);
    if (!toFragment) return;
    const connId = `conn-${Date.now().toString(36)}`;
    const newConn = new Y.Map();
    newConn.set('fragments', Y.Array.from([pendingConnectionFragment, toFragment]));
    newConn.set('label', defaultConnectionLabel(editor, pendingConnectionFragment, toFragment));
    newConn.set('createdBy', 'user');
    newConn.set('createdAt', new Date().toISOString());
    ydoc.getMap('connections').set(connId, newConn);
    setPendingConnectionFragment(null);
    (editor.storage as any).connections.pendingConnectionFragment = null;
    editor.view.dispatch(editor.view.state.tr.setMeta(ConnectionsPluginKey, { update: true }));
    setActiveTab("connections");
  };

  // ── Connection-mode bubble: full-width CTA ─────────────────────────────
  if (pendingConnectionFragment) {
    return (
      <BubbleMenu editor={editor}>
        <div className="bubbleConnectCta">
          <Waypoints size={13} className="bubbleConnectIcon" />
          <span className="bubbleConnectLabel">Connect to this selection</span>
          <button type="button" className="bubbleConnectBtn" onClick={completeConnection}>
            Connect Here
          </button>
          <button
            type="button"
            className="bubbleConnectCancel"
            title="Cancel connection"
            onClick={() => {
              setPendingConnectionFragment(null);
              (editor.storage as any).connections.pendingConnectionFragment = null;
              editor.view.dispatch(editor.view.state.tr.setMeta(ConnectionsPluginKey, { update: true }));
            }}
          >
            <X size={12} />
          </button>
        </div>
      </BubbleMenu>
    );
  }

  const HEADING_OPTIONS = [
    { label: "P",  title: "Paragraph",  action: () => editor.chain().focus().setParagraph().run(),          active: () => editor.isActive("paragraph") },
    { label: "H1", title: "Heading 1",  action: () => editor.chain().focus().toggleHeading({ level: 1 }).run(), active: () => editor.isActive("heading", { level: 1 }) },
    { label: "H2", title: "Heading 2",  action: () => editor.chain().focus().toggleHeading({ level: 2 }).run(), active: () => editor.isActive("heading", { level: 2 }) },
    { label: "H3", title: "Heading 3",  action: () => editor.chain().focus().toggleHeading({ level: 3 }).run(), active: () => editor.isActive("heading", { level: 3 }) },
    { label: "H4", title: "Heading 4",  action: () => editor.chain().focus().toggleHeading({ level: 4 }).run(), active: () => editor.isActive("heading", { level: 4 }) },
  ];

  return (
    <BubbleMenu editor={editor}>
      <div className="bubbleMenuBar">
        {/* Heading type */}
        {HEADING_OPTIONS.map(h => (
          <button
            key={h.label}
            type="button"
            className={`bubbleHeadingBtn${h.active() ? " active" : ""}`}
            title={h.title}
            onMouseDown={(event) => {
              event.preventDefault();
              h.action();
            }}
            onClick={(event) => {
              if (event.detail === 0) h.action();
            }}
          >
            {h.label}
          </button>
        ))}
        <span className="toolDivider" />
        {/* Inline formatting */}
        <ToolbarButton label="Bold" active={editor.isActive("bold")} onClick={() => editor.chain().focus().toggleBold().run()}>
          <Bold size={15} />
        </ToolbarButton>
        <ToolbarButton label="Italic" active={editor.isActive("italic")} onClick={() => editor.chain().focus().toggleItalic().run()}>
          <Italic size={15} />
        </ToolbarButton>
        <ToolbarButton label="Underline" active={editor.isActive("underline")} onClick={() => editor.chain().focus().toggleUnderline().run()}>
          <UnderlineIcon size={15} />
        </ToolbarButton>
        <span className="toolDivider" />
        <ToolbarButton label="Text Color" onClick={() => setOpenPicker('text')}>
          <Palette size={15} />
        </ToolbarButton>
        <ToolbarButton label="Highlight Color" onClick={() => setOpenPicker('highlight')}>
          <Highlighter size={15} />
        </ToolbarButton>
        <ToolbarButton label="Clear Formatting" onClick={() => editor.chain().focus().unsetAllMarks().run()}>
          <span style={{ fontSize: 12, fontWeight: "bold", letterSpacing: "-0.5px" }}>Tx</span>
        </ToolbarButton>
        <span className="toolDivider" />
        <ToolbarButton label="Add Comment" onClick={onAddComment}>
          <MessageSquarePlus size={15} />
        </ToolbarButton>
        <ToolbarButton
          label="Start Connection"
          onClick={() => {
            const fromFragment = captureSelectionAsFragment(editor, ydoc);
            if (!fromFragment) return;
            setPendingConnectionFragment(fromFragment);
            (editor.storage as any).connections.pendingConnectionFragment = fromFragment;
            editor.view.dispatch(editor.view.state.tr.setMeta(ConnectionsPluginKey, { update: true }));
          }}
        >
          <Waypoints size={15} />
        </ToolbarButton>
      </div>
    </BubbleMenu>
  );
}

/** Generate a readable default label for a new connection from the two text snippets. */
function defaultConnectionLabel(editor: Editor, fromFrag: { fromAbs: number; toAbs: number }, toFrag: { fromAbs: number; toAbs: number }): string {
  const snippet = (from: number, to: number) => {
    try {
      const text = editor.state.doc.textBetween(Math.min(from, to), Math.max(from, to), " ").trim();
      if (!text) return "";
      // Take up to 28 chars, break at last space to avoid mid-word cuts
      if (text.length <= 28) return text;
      const cut = text.slice(0, 28).replace(/\s\S*$/, "");
      return (cut || text.slice(0, 28)) + "…";
    } catch { return ""; }
  };
  const a = snippet(fromFrag.fromAbs, fromFrag.toAbs);
  const b = snippet(toFrag.fromAbs, toFrag.toAbs);
  if (a && b) return `${a} ↔ ${b}`;
  if (a) return a;
  if (b) return b;
  return `Connection ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

export function DocumentEditor({ document, myRole }: Readonly<{ document: DocumentMetadata; myRole?: string }>) {
  useEffect(() => {
    if (document?.workspaceId) {
      localStorage.setItem("insync_active_workspace", document.workspaceId);
    }
  }, [document?.workspaceId]);

  const [ydocState, setYdocState] = useState<{ documentId: string; doc: Y.Doc } | null>(null);

  const [isWasmReady, setIsWasmReady] = useState(false);
  const [isSyncReady, setIsSyncReady] = useState(false);
  const syncReadyRef = useRef({ idb: false, ws: false });

  const checkSyncReady = useCallback(() => {
    // Show the editor as soon as local IndexedDB data is ready — don't wait for
    // WebSocket round-trip. WS updates arrive naturally via Yjs CRDT merge and
    // observeDeep keeps all live components in sync.
    if (syncReadyRef.current.idb) {
      setIsSyncReady(true);
    }
  }, []);

  // Timeout fallback: always render after 1.5s even if IDB never fires (e.g. private browsing)
  useEffect(() => {
    const timer = setTimeout(() => setIsSyncReady(true), 1500);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const shared = await import("@insync/shared");
        // @ts-ignore
        if (shared.initMarkdownWasm) {
          // @ts-ignore
          await shared.initMarkdownWasm();
        }
      } catch (error) {
        console.error("Failed to initialize Markdown WASM; using JS fallback", error);
      } finally {
        if (!cancelled) {
          setIsWasmReady(true);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setYdocState(null);
    // Reset sync flags for the new document
    syncReadyRef.current = { idb: false, ws: false };
    setIsSyncReady(false);

    const doc = new Y.Doc();
    const provider = new WebsocketProvider(
      getSyncWebSocketUrl(),
      `insync-doc-${document.documentId}`,
      doc,
      { connect: false },
    );

    // One ID per mounted editor. Provider reconnects reuse it; a page reload creates a new one.
    const editorInstanceId = crypto.randomUUID();
    const authentication = createSyncAuthenticator(provider, getAccessToken, editorInstanceId);
    provider.on('status', authentication.onStatus);

    // Wire up offline persistence
    let persistence: IndexeddbPersistence | null = null;
    try {
      persistence = new IndexeddbPersistence(`insync-doc-${document.documentId}`, doc);
    } catch (e) {
      console.warn("IndexedDB unavailable, offline sync disabled:", e);
    }

    // Inject the initial document content if the ydoc is empty
    const handlePersistenceSynced = () => {
      if (doc.getMap('prosemirror').keys().next().done) {
        // Fallback or initialization logic could go here if needed
      }
      syncReadyRef.current.idb = true;
      provider.connect();
      checkSyncReady();
    };

    const handleWsSynced = (isSynced: boolean) => {
      if (isSynced) {
        syncReadyRef.current.ws = true;
        checkSyncReady();
      }
    };

    if (persistence) {
      persistence.on('synced', handlePersistenceSynced);
    } else {
      // IDB unavailable — skip local sync, connect directly via WebSocket
      syncReadyRef.current.idb = true;
      provider.connect();
      checkSyncReady();
    }
    provider.on('sync', handleWsSynced);

    setYdocState({ documentId: document.documentId, doc });

    return () => {
      authentication.dispose();
      if (persistence) {
        persistence.off('synced', handlePersistenceSynced);
        persistence.destroy();
      }
      provider.off('status', authentication.onStatus);
      provider.off('sync', handleWsSynced);
      provider.destroy();
      doc.destroy();
    };
  }, [document.documentId, checkSyncReady]);

  if (!ydocState || ydocState.documentId !== document.documentId || !isSyncReady) {
    return (
      <div className="documentEditorShell" style={{ justifyContent: 'center', alignItems: 'center' }}>
        <p style={{ color: 'var(--text-secondary)' }}>Loading document...</p>
      </div>
    );
  }

  // isWasmReady is passed down so the Markdown toggle can disable itself while
  // the WASM module initialises in the background — the editor itself does not
  // need to wait for it.
  return <DocumentEditorInner key={document.documentId} document={document} ydoc={ydocState.doc} isWasmReady={isWasmReady} {...(myRole !== undefined ? { myRole } : {})} />;
}
