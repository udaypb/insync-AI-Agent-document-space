"use client";
/**
 * Insync Inline Database
 *
 * Inline database as a Tiptap atom node.
 *
 * CRDT schema — all stored in ydoc, fully CRDT-native (Y.Array<Y.Map> throughout):
 *
 *   ydoc.getMap(`db-${id}`)
 *     'title'         → string
 *     'activeViewId'  → string
 *     'columns'       → Y.Array<Y.Map {id, name, type, width?, hidden?,
 *                                       options?: Y.Array<Y.Map {id,label,color}>}>
 *     'rows'          → Y.Array<Y.Map {id, [colId]: primitive}>
 *     'views'         → Y.Array<Y.Map {id, name, type,
 *                                       hiddenCols(JSON), filters(JSON), sorts(JSON), groupBy?}>
 *
 * Concurrent column additions, row additions, and option additions are all safe.
 * Cell values for multi_select are stored as JSON strings (small arrays, rare concurrent edit).
 *
 * Agent API (exported):
 *   dbGetState   — full state with column-name keys, no IDs exposed
 *   dbAddRow     — add row by column name/slug, returns rowId
 *   dbUpdateRow  — update cells by column name/slug
 *   dbDeleteRow  — delete by rowId
 *   dbAddColumn  — add column with optional options
 *   dbQuery      — filtered/sorted rows with name keys
 *
 * All ydoc.transact() calls from agent API pass origin='agent' for audit attribution.
 */

import React, {
  useState, useEffect, useCallback, useRef, useMemo,
} from "react";
import { createPortal } from "react-dom";
import { Node, mergeAttributes } from "@tiptap/core";
import { ReactNodeViewRenderer, NodeViewWrapper, EditorContent, useEditor } from "@tiptap/react";
import { BubbleMenu } from "@tiptap/react/menus";
import StarterKit from "@tiptap/starter-kit";
import { CommentMark } from "./extensions/comment-mark.js";
import * as Y from "yjs";
import {
  Database, Plus, ChevronDown, MoreHorizontal, X, Check,
  Trash2, Filter, ArrowUpDown, Search, Maximize2,
  LayoutGrid, Columns3, List, Table2, Eye, EyeOff,
  AlignLeft, Hash, Calendar, CheckSquare, Link2, Tag, Type,
  ChevronRight, Pencil, ExternalLink, Settings2,
  SortAsc, SortDesc, Circle, Square, MessageSquarePlus,
} from "lucide-react";
import {
  DEFAULT_COL_WIDTH,
  SELECT_COLORS,
  dbAddRow,
  dbDeleteRow,
  getColumnsArr,
  getDb,
  getRowsArr,
  getViewsArr,
  initDatabase,
  nameToSlug,
  readColumns,
  readRows,
  readViews,
  safeJson,
} from "@insync/shared/document/inline-database";
import type {
  ColType,
  Column,
  DatabaseView,
  Filter as DbFilter,
  Row,
  SelectOption,
  Sort,
  ViewType,
} from "@insync/shared/document/inline-database";
export type {
  ColType,
  Column,
  DatabaseView,
  DbState,
  Filter,
  Row,
  SelectOption,
  Sort,
  ViewType,
} from "@insync/shared/document/inline-database";
export {
  SELECT_COLORS,
  dbAddColumn,
  dbAddRow,
  dbDeleteRow,
  dbGetState,
  dbQuery,
  dbUpdateRow,
  initDatabase,
  nameToSlug,
} from "@insync/shared/document/inline-database";

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 1 · UI constants
// ─────────────────────────────────────────────────────────────────────────────

const COL_TYPE_LABELS: Record<ColType, string> = {
  title: "Title", text: "Text", number: "Number",
  select: "Select", multi_select: "Multi-select",
  date: "Date", checkbox: "Checkbox", url: "URL",
};

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 2 · useDatabase hook
// ─────────────────────────────────────────────────────────────────────────────

function useDatabase(ydoc: Y.Doc | null, dbId: string) {
  const db = useMemo(() => (ydoc ? getDb(ydoc, dbId) : null), [ydoc, dbId]);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!db) return;
    const handler = () => setTick((t) => t + 1);
    db.observeDeep(handler);
    return () => db.unobserveDeep(handler);
  }, [db]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const columns = useMemo((): Column[] => (db ? readColumns(db) : []), [db, tick]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const rows = useMemo((): Row[] => (db ? readRows(db) : []), [db, tick]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const views = useMemo((): DatabaseView[] => (db ? readViews(db) : []), [db, tick]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const activeViewId = useMemo(() => (db?.get("activeViewId") as string) ?? "", [db, tick]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const title = useMemo(() => (db?.get("title") as string) ?? "Untitled database", [db, tick]);

  const setTitle = useCallback(
    (t: string) => ydoc && db && ydoc.transact(() => db.set("title", t)),
    [ydoc, db],
  );
  const setActiveViewId = useCallback(
    (id: string) => ydoc && db && ydoc.transact(() => db.set("activeViewId", id)),
    [ydoc, db],
  );

  const addRow = useCallback(
    (values?: Record<string, any>): string => {
      if (!ydoc || !db) return "";
      return dbAddRow(ydoc, dbId, values ?? {}, "user");
    },
    [ydoc, db, dbId],
  );

  const updateCell = useCallback(
    (rowId: string, colId: string, value: any) => {
      if (!ydoc || !db) return;
      const arr = getRowsArr(db);
      const idx = arr.toArray().findIndex((r) => r.get("id") === rowId);
      if (idx >= 0) ydoc.transact(() => arr.get(idx).set(colId, value));
    },
    [ydoc, db],
  );

  const deleteRow = useCallback(
    (rowId: string) => ydoc && db ? dbDeleteRow(ydoc, dbId, rowId, "user") : false,
    [ydoc, db, dbId],
  );

  const addColumn = useCallback(
    (col: { name: string; type: ColType; options?: SelectOption[] }): string => {
      if (!ydoc || !db) return "";
      const colId = `col-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
      const yCol = new Y.Map<any>();
      yCol.set("id", colId);
      yCol.set("name", col.name);
      yCol.set("type", col.type);
      yCol.set("width", DEFAULT_COL_WIDTH);
      if (col.type === "select" || col.type === "multi_select") {
        const optsArr = new Y.Array<Y.Map<any>>();
        for (const opt of col.options ?? []) {
          const o = new Y.Map<any>();
          o.set("id", `opt-${Math.random().toString(36).slice(2, 7)}`);
          o.set("label", opt.label);
          o.set("color", opt.color);
          optsArr.push([o]);
        }
        yCol.set("options", optsArr);
      }
      ydoc.transact(() => getColumnsArr(db).push([yCol]));
      return colId;
    },
    [ydoc, db],
  );

  const updateColumn = useCallback(
    (colId: string, patch: Partial<Omit<Column, "id">>) => {
      if (!ydoc || !db) return;
      const arr = getColumnsArr(db);
      const idx = arr.toArray().findIndex((c) => c.get("id") === colId);
      if (idx < 0) return;
      const yCol = arr.get(idx);
      ydoc.transact(() => {
        if (patch.name !== undefined) yCol.set("name", patch.name);
        if (patch.type !== undefined) yCol.set("type", patch.type);
        if (patch.width !== undefined) yCol.set("width", patch.width);
        if (patch.hidden !== undefined) yCol.set("hidden", patch.hidden);
      });
    },
    [ydoc, db],
  );

  const deleteColumn = useCallback(
    (colId: string) => {
      if (!ydoc || !db) return;
      const arr = getColumnsArr(db);
      const idx = arr.toArray().findIndex((c) => c.get("id") === colId);
      if (idx >= 0) ydoc.transact(() => arr.delete(idx, 1));
    },
    [ydoc, db],
  );

  const addSelectOption = useCallback(
    (colId: string, opt: Omit<SelectOption, "id">): string => {
      if (!ydoc || !db) return "";
      const arr = getColumnsArr(db);
      const idx = arr.toArray().findIndex((c) => c.get("id") === colId);
      if (idx < 0) return "";
      const yCol = arr.get(idx);
      let optsArr = yCol.get("options") as Y.Array<Y.Map<any>> | undefined;
      const optId = `opt-${Math.random().toString(36).slice(2, 7)}`;
      ydoc.transact(() => {
        if (!optsArr) {
          optsArr = new Y.Array<Y.Map<any>>();
          yCol.set("options", optsArr);
        }
        const o = new Y.Map<any>();
        o.set("id", optId);
        o.set("label", opt.label);
        o.set("color", opt.color);
        optsArr!.push([o]);
      });
      return optId;
    },
    [ydoc, db],
  );

  const addView = useCallback(
    (view: Omit<DatabaseView, "id">): string => {
      if (!ydoc || !db) return "";
      const viewId = `view-${Math.random().toString(36).slice(2, 7)}`;
      const yView = new Y.Map<any>();
      yView.set("id", viewId);
      yView.set("name", view.name);
      yView.set("type", view.type);
      yView.set("hiddenCols", JSON.stringify(view.hiddenCols));
      yView.set("filters", JSON.stringify(view.filters));
      yView.set("sorts", JSON.stringify(view.sorts));
      if (view.groupBy) yView.set("groupBy", view.groupBy);
      ydoc.transact(() => {
        getViewsArr(db).push([yView]);
        db.set("activeViewId", viewId);
      });
      return viewId;
    },
    [ydoc, db],
  );

  const updateView = useCallback(
    (viewId: string, patch: Partial<Omit<DatabaseView, "id">>) => {
      if (!ydoc || !db) return;
      const arr = getViewsArr(db);
      const idx = arr.toArray().findIndex((v) => v.get("id") === viewId);
      if (idx < 0) return;
      const yView = arr.get(idx);
      ydoc.transact(() => {
        if (patch.name !== undefined) yView.set("name", patch.name);
        if (patch.type !== undefined) yView.set("type", patch.type);
        if (patch.hiddenCols !== undefined) yView.set("hiddenCols", JSON.stringify(patch.hiddenCols));
        if (patch.filters !== undefined) yView.set("filters", JSON.stringify(patch.filters));
        if (patch.sorts !== undefined) yView.set("sorts", JSON.stringify(patch.sorts));
        if (patch.groupBy !== undefined) yView.set("groupBy", patch.groupBy);
      });
    },
    [ydoc, db],
  );

  const deleteView = useCallback(
    (viewId: string) => {
      if (!ydoc || !db) return;
      const arr = getViewsArr(db);
      const idx = arr.toArray().findIndex((v) => v.get("id") === viewId);
      if (idx < 0) return;
      ydoc.transact(() => {
        arr.delete(idx, 1);
        const remaining = arr.toArray();
        if (remaining.length > 0 && db.get("activeViewId") === viewId) {
          db.set("activeViewId", remaining[0]?.get("id") as string);
        }
      });
    },
    [ydoc, db],
  );

  return {
    columns, rows, views, activeViewId, title,
    setTitle, setActiveViewId,
    addRow, updateCell, deleteRow,
    addColumn, updateColumn, deleteColumn, addSelectOption,
    addView, updateView, deleteView,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 7 · Tiptap extension
// ─────────────────────────────────────────────────────────────────────────────

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    inlineDatabase: {
      insertInlineDatabase: () => ReturnType;
    };
  }
}

export const InlineDatabaseExtension = Node.create({
  name: "inlineDatabase",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,

  addOptions() {
    return { 
      ydoc: null as Y.Doc | null,
      onAddComment: ((_comment: any) => {}) as (comment: any) => void
    };
  },

  addStorage() {
    return { 
      ydoc: null as Y.Doc | null,
      onAddComment: ((_comment: any) => {}) as (comment: any) => void
    };
  },

  onBeforeCreate() {
    // Set storage before EditorView (and NodeViews) are created so the NodeView
    // renderer reads a non-null ydoc on its first render, not after a click.
    this.storage.ydoc = this.options.ydoc;
    this.storage.onAddComment = this.options.onAddComment;
  },

  addAttributes() {
    return {
      databaseId: { default: null },
      fullWidth: { default: false },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="inline-database"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes(HTMLAttributes, { "data-type": "inline-database" })];
  },

  addCommands() {
    return {
      insertInlineDatabase:
        () =>
        ({ commands }) => {
          const ydoc = this.options.ydoc as Y.Doc | null;
          const dbId = `db-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
          if (ydoc) initDatabase(ydoc, dbId);
          return commands.insertContent({ type: this.name, attrs: { databaseId: dbId, fullWidth: false } });
        },
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(InlineDatabaseView as any);
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 8 · Shared micro-components
// ─────────────────────────────────────────────────────────────────────────────

function PropertyTypeIcon({ type, size = 13 }: { type: ColType; size?: number }) {
  const s = { size, style: { opacity: 0.65, flexShrink: 0 } };
  switch (type) {
    case "title": return <Type {...s} />;
    case "text": return <AlignLeft {...s} />;
    case "number": return <Hash {...s} />;
    case "select": return <Circle {...s} />;
    case "multi_select": return <Tag {...s} />;
    case "date": return <Calendar {...s} />;
    case "checkbox": return <CheckSquare {...s} />;
    case "url": return <Link2 {...s} />;
    default: return <Square {...s} />;
  }
}

function SelectTag({ label, color, onRemove }: {
  label: string; color: string; onRemove?: () => void;
}) {
  return (
    <span
      className="idbTag"
      style={{ background: `${color}28`, color, borderColor: `${color}50` }}
    >
      {label}
      {onRemove && (
        <button
          className="idbTagRemove"
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); onRemove(); }}
          aria-label="Remove"
        >
          <X size={9} />
        </button>
      )}
    </span>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 9 · CellValue (read-only display)
// ─────────────────────────────────────────────────────────────────────────────

function CellValue({ col, value }: { col: Column; value: any }) {
  if (col.type === "checkbox") {
    return (
      <span className={`idbCheckbox${value ? " checked" : ""}`}>
        {value && <Check size={10} />}
      </span>
    );
  }
  if (col.type === "select") {
    const opt = col.options.find((o) => o.id === value);
    return opt ? <SelectTag label={opt.label} color={opt.color} /> : <span className="idbCellEmpty" />;
  }
  if (col.type === "multi_select") {
    const ids: string[] = safeJson(value, []);
    return (
      <span className="idbMultiSelect">
        {ids.map((id) => {
          const opt = col.options.find((o) => o.id === id);
          return opt ? <SelectTag key={id} label={opt.label} color={opt.color} /> : null;
        })}
      </span>
    );
  }
  if (col.type === "url" && value) {
    return (
      <a
        className="idbUrlCell"
        href={value}
        target="_blank"
        rel="noreferrer"
        onClick={(e) => e.stopPropagation()}
      >
        <Link2 size={11} />
        <span className="idbUrlText">{value}</span>
        <ExternalLink size={9} style={{ opacity: 0.45 }} />
      </a>
    );
  }
  if (col.type === "date" && value) {
    try {
      return <span className="idbDateCell">{new Date(value).toLocaleDateString()}</span>;
    } catch { return null; }
  }
  if (value === null || value === undefined || value === "") return <span className="idbCellEmpty" />;
  
  if (col.type === "title" || col.type === "text") {
    const isHtml = typeof value === "string" && (value.startsWith("<p>") || value.includes("<span"));
    if (isHtml) {
      return <span className="idbTextCell" dangerouslySetInnerHTML={{ __html: value }} />;
    }
  }

  return <span className="idbTextCell">{String(value)}</span>;
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 10 · Cell editors (one component per type to keep hooks clean)
// ─────────────────────────────────────────────────────────────────────────────

interface CellEditorProps {
  col: Column;
  value: any;
  onSave: (v: any) => void;
  onClose: () => void;
  anchorRect: DOMRect;
  addOption: (label: string) => string;
  onTabNext?: (() => void) | undefined;
  dbId: string;
  rowId: string;
  onAddComment?: ((comment: any) => void) | undefined;
}

/** Dispatches to the correct typed editor. No hooks above the dispatch. */
function CellEditor(props: CellEditorProps) {
  const { col } = props;
  if (col.type === "checkbox") return <CheckboxEditor {...props} />;
  if (col.type === "select" || col.type === "multi_select") return <SelectEditor {...props} />;
  if (col.type === "date") return <DateEditor {...props} />;
  return <TextEditor {...props} />;
}

function CheckboxEditor({ value, onSave, onClose }: CellEditorProps) {
  useEffect(() => {
    onSave(!value);
    onClose();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

function SelectEditor({ col, value, onSave, onClose, anchorRect, addOption, onTabNext }: CellEditorProps) {
  const isMulti = col.type === "multi_select";
  const initialSelected: string[] = isMulti ? safeJson(value, []) : (value ? [value] : []);
  const [selected, setSelected] = useState<string[]>(initialSelected);
  const [search, setSearch] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  // Keep a ref so the useOutsideClick handler always reads the latest selection,
  // not the stale value captured at mount.
  const selectedRef = useRef(selected);
  useEffect(() => { selectedRef.current = selected; }, [selected]);

  useOutsideClick(ref, () => {
    onSave(isMulti ? JSON.stringify(selectedRef.current) : (selectedRef.current[0] ?? null));
    onClose();
  });
  useFitScreen(ref);

  const filtered = col.options.filter((o) =>
    o.label.toLowerCase().includes(search.toLowerCase()),
  );

  const toggle = (optId: string) => {
    if (isMulti) {
      setSelected((prev) =>
        prev.includes(optId) ? prev.filter((id) => id !== optId) : [...prev, optId],
      );
    } else {
      const next = selected[0] === optId ? [] : [optId];
      setSelected(next);
      onSave(next[0] ?? null);
      onClose();
    }
  };

  const handleCreate = () => {
    const label = search.trim();
    if (!label) return;
    const colors = col.options;
    const color = SELECT_COLORS[colors.length % SELECT_COLORS.length];
    const newId = addOption(label);
    toggle(newId);
    setSearch("");
  };

  return createPortal(
    <div
      ref={ref}
      className="idbFloating idbSelectPicker"
      style={{
        position: "fixed",
        top: anchorRect.bottom + 2,
        left: anchorRect.left,
        minWidth: Math.max(anchorRect.width, 220),
        zIndex: 10001,
      }}
      onKeyDown={(e) => {
        if (e.key === "Tab") {
          e.preventDefault(); e.stopPropagation();
          onSave(isMulti ? JSON.stringify(selectedRef.current) : (selectedRef.current[0] ?? null));
          onClose();
          onTabNext?.();
        }
      }}
    >
      <input
        className="idbSelectSearch"
        placeholder="Search or create option..."
        value={search}
        autoFocus
        onChange={(e) => setSearch(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") { if (filtered.length === 0) handleCreate(); else if (filtered[0]) toggle(filtered[0].id); }
          if (e.key === "Escape") { onSave(isMulti ? JSON.stringify(selected) : (selected[0] ?? null)); onClose(); }
        }}
      />
      <div className="idbSelectOptions">
        {filtered.map((opt) => (
          <button
            key={opt.id}
            className={`idbSelectOption${selected.includes(opt.id) ? " selected" : ""}`}
            onMouseDown={(e) => { e.preventDefault(); toggle(opt.id); }}
          >
            <SelectTag label={opt.label} color={opt.color} />
            {selected.includes(opt.id) && <Check size={12} style={{ marginLeft: "auto", flexShrink: 0 }} />}
          </button>
        ))}
        {search && filtered.length === 0 && (
          <button className="idbSelectOption idbSelectCreate" onMouseDown={(e) => { e.preventDefault(); handleCreate(); }}>
            <Plus size={12} /> Create <strong>&ldquo;{search}&rdquo;</strong>
          </button>
        )}
      </div>
      {isMulti && (
        <div className="idbSelectFooter">
          <button className="idbSelectDone" onClick={() => { onSave(JSON.stringify(selected)); onClose(); }}>
            <Check size={12} /> Done
          </button>
        </div>
      )}
    </div>,
    document.body,
  );
}

function DateEditor({ value, onSave, onClose, anchorRect, onTabNext }: CellEditorProps) {
  const [draft, setDraft] = useState<string>(value ?? "");
  const ref = useRef<HTMLDivElement>(null);
  useFitScreen(ref);

  return createPortal(
    <div
      ref={ref}
      className="idbFloating"
      style={{
        position: "fixed",
        top: anchorRect.bottom + 2,
        left: anchorRect.left,
        zIndex: 10001,
        padding: "8px",
      }}
    >
      <input
        type="date"
        className="idbDateInput"
        value={draft}
        autoFocus
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => { onSave(draft || null); onClose(); }}
        onKeyDown={(e) => {
          if (e.key === "Tab") { e.preventDefault(); e.stopPropagation(); onSave(draft || null); onClose(); onTabNext?.(); }
          if (e.key === "Enter") { onSave(draft || null); onClose(); }
          if (e.key === "Escape") onClose();
        }}
      />
    </div>,
    document.body,
  );
}

function TextEditor({ col, value, onSave, onClose, anchorRect, onTabNext, dbId, rowId, onAddComment }: CellEditorProps) {
  const [draft, setDraft] = useState<string>(value ?? "");
  const isMultiline = col.type === "title" || col.type === "text";

  const editor = useEditor({
    extensions: [StarterKit, CommentMark],
    content: value ?? "",
    editorProps: {
      attributes: {
        class: "idbCellInput idbCellTextarea",
        style: `min-width: ${Math.max(anchorRect.width, 200)}px; min-height: ${anchorRect.height}px; outline: none;`,
      },
    },
    onBlur: ({ editor }) => {
      if (isMultiline) {
        onSave(editor.getHTML());
        // Delay close slightly so bubble menu clicks can register
        setTimeout(() => onClose(), 100);
      }
    }
  });

  useEffect(() => {
    if (isMultiline && editor) {
      editor.commands.focus("end");
    }
  }, [isMultiline, editor]);

  const ref = useRef<HTMLDivElement>(null);
  useFitScreen(ref);

  return createPortal(
    <div ref={ref} style={{ position: "fixed", top: anchorRect.top, left: anchorRect.left, zIndex: 10001 }}>
      {isMultiline && editor ? (
        <div
          onKeyDown={(e) => {
            if (e.key === "Tab") { e.preventDefault(); e.stopPropagation(); onSave(editor?.getHTML() ?? ""); onClose(); onTabNext?.(); }
            if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onSave(editor?.getHTML() ?? ""); onClose(); }
            if (e.key === "Escape") onClose();
          }}
        >
          {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
          <BubbleMenu {...{ editor, tippyOptions: { duration: 100 } } as any}>
            <div className="toolbarGroup" style={{ background: "var(--bg-popover)", padding: "4px", borderRadius: "6px", border: "1px solid var(--border)", boxShadow: "0 4px 12px rgba(0,0,0,0.1)" }}>
              <button 
                type="button"
                className="toolbarBtn"
                title="Add Comment"
                onMouseDown={(e) => {
                  e.preventDefault();
                  if (!editor || !onAddComment) return;
                  const { from, to } = editor.state.selection;
                  if (from === to) return;
                  const text = editor.state.doc.textBetween(from, to, " ");
                  const id = `comment-${Math.random().toString(36).substring(2, 9)}`;
                  editor.chain().focus().setMark("commentMark", { commentId: id }).run();
                  onSave(editor.getHTML());
                  onAddComment({
                    id, from, to, selectedText: text,
                    target: { type: "database-cell", dbId, rowId, colId: col.id }
                  });
                  onClose();
                }}
              >
                <MessageSquarePlus size={14} />
              </button>
            </div>
          </BubbleMenu>
          <EditorContent editor={editor} />
        </div>
      ) : (
        <input
          autoFocus
          className="idbCellInput"
          type={col.type === "number" ? "number" : "text"}
          value={draft}
          style={{ minWidth: Math.max(anchorRect.width, 200) }}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => { onSave(col.type === "number" ? Number(draft) || null : draft); onClose(); }}
          onKeyDown={(e) => {
            if (e.key === "Tab") { e.preventDefault(); e.stopPropagation(); onSave(col.type === "number" ? Number(draft) || null : draft); onClose(); onTabNext?.(); }
            if (e.key === "Enter") { onSave(col.type === "number" ? Number(draft) || null : draft); onClose(); }
            if (e.key === "Escape") onClose();
          }}
        />
      )}
    </div>,
    document.body,
  );
}

/** Prevent Tab from ever escaping the database to the browser chrome. */
const trapTab = (e: React.KeyboardEvent) => {
  if (e.key === "Tab") { e.preventDefault(); e.stopPropagation(); }
};

function useOutsideClick(ref: React.RefObject<HTMLElement | null>, handler: () => void) {
  useEffect(() => {
    const listener = (e: MouseEvent) => {
      if (ref.current && e.target instanceof window.Node && !ref.current.contains(e.target)) handler();
    };
    // Delay attaches to avoid triggering on the click that opened the editor
    const t = setTimeout(() => document.addEventListener("mousedown", listener), 0);
    return () => { clearTimeout(t); document.removeEventListener("mousedown", listener); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

function useFitScreen(ref: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!ref.current) return;
    const el = ref.current;
    
    const adjustPosition = () => {
      const rect = el.getBoundingClientRect();
      const pad = 12;
      let dx = 0;
      let dy = 0;
      
      // Calculate how much we overflow
      if (rect.right > window.innerWidth - pad) dx = -(rect.right - (window.innerWidth - pad));
      if (rect.left < pad) dx = pad - rect.left;
      
      if (rect.bottom > window.innerHeight - pad) dy = -(rect.bottom - (window.innerHeight - pad));
      if (rect.top < pad) dy = pad - rect.top;
      
      if (dx !== 0 || dy !== 0) {
        // If it already had a transform, this overrides it, but we only use this for fixed absolute popups
        el.style.transform = `translate(${dx}px, ${dy}px)`;
      }
    };

    // Run once on mount
    requestAnimationFrame(adjustPosition);

    // Also run on resize
    const ro = new ResizeObserver(() => requestAnimationFrame(adjustPosition));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 11 · Column header menu
// ─────────────────────────────────────────────────────────────────────────────

function ColumnHeaderMenu({
  col, pos, onClose,
  onRename, onChangeType, onToggleHide, onDelete, onInsertAfter, onSort,
}: {
  col: Column;
  pos: { top: number; left: number };
  onClose: () => void;
  onRename: (name: string) => void;
  onChangeType: (type: ColType) => void;
  onToggleHide: () => void;
  onDelete: () => void;
  onInsertAfter: () => void;
  onSort: (dir: "asc" | "desc") => void;
}) {
  const [mode, setMode] = useState<"main" | "rename" | "type">("main");
  const [nameInput, setNameInput] = useState(col.name);
  const ref = useRef<HTMLDivElement>(null);

  useOutsideClick(ref, onClose);
  useFitScreen(ref);

  return createPortal(
    <div
      ref={ref}
      className="idbFloating idbColMenu"
      style={{ position: "fixed", top: pos.top, left: pos.left, zIndex: 10002 }}
      onKeyDown={trapTab}
    >
      {mode === "main" && (
        <>
          <button className="idbColMenuItem" onClick={() => setMode("rename")}>
            <Pencil size={13} /> Rename
          </button>
          <button className="idbColMenuItem" onClick={() => setMode("type")}>
            <PropertyTypeIcon type={col.type} /> Change type
          </button>
          <div className="idbColMenuDivider" />
          <button className="idbColMenuItem" onClick={() => { onSort("asc"); onClose(); }}>
            <SortAsc size={13} /> Sort ascending
          </button>
          <button className="idbColMenuItem" onClick={() => { onSort("desc"); onClose(); }}>
            <SortDesc size={13} /> Sort descending
          </button>
          <div className="idbColMenuDivider" />
          <button className="idbColMenuItem" onClick={() => { onInsertAfter(); onClose(); }}>
            <Plus size={13} /> Insert column after
          </button>
          <button className="idbColMenuItem" onClick={() => { onToggleHide(); onClose(); }}>
            {col.hidden ? <Eye size={13} /> : <EyeOff size={13} />}
            {col.hidden ? "Show column" : "Hide column"}
          </button>
          {col.type !== "title" && (
            <button className="idbColMenuItem danger" onClick={() => { onDelete(); onClose(); }}>
              <Trash2 size={13} /> Delete column
            </button>
          )}
        </>
      )}
      {mode === "rename" && (
        <div className="idbColMenuRename">
          <input
            className="idbColMenuInput"
            value={nameInput}
            autoFocus
            onChange={(e) => setNameInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") { onRename(nameInput); onClose(); }
              if (e.key === "Escape") setMode("main");
            }}
          />
          <div className="idbColMenuActions">
            <button className="idbColMenuBtn" onClick={() => setMode("main")}>Cancel</button>
            <button className="idbColMenuBtn primary" onClick={() => { onRename(nameInput); onClose(); }}>Save</button>
          </div>
        </div>
      )}
      {mode === "type" && (
        <>
          <button className="idbColMenuItem" onClick={() => setMode("main")}>
            <ChevronRight size={13} style={{ transform: "rotate(180deg)" }} /> Back
          </button>
          <div className="idbColMenuDivider" />
          {(Object.keys(COL_TYPE_LABELS) as ColType[]).filter((t) => t !== "title").map((t) => (
            <button
              key={t}
              className={`idbColMenuItem${col.type === t ? " active" : ""}`}
              onClick={() => { onChangeType(t); onClose(); }}
            >
              <PropertyTypeIcon type={t} /> {COL_TYPE_LABELS[t]}
              {col.type === t && <Check size={12} style={{ marginLeft: "auto" }} />}
            </button>
          ))}
        </>
      )}
    </div>,
    document.body,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 12 · Row detail panel
// ─────────────────────────────────────────────────────────────────────────────

function RowDetailPanel({
  row, columns, onUpdateCell, onClose, addOption,
}: {
  row: Row;
  columns: Column[];
  onUpdateCell: (colId: string, value: any) => void;
  onClose: () => void;
  addOption: (colId: string, label: string) => string;
}) {
  const titleCol = columns.find((c) => c.type === "title");

  return createPortal(
    <div className="idbDetailBackdrop" onMouseDown={onClose} onKeyDown={trapTab}>
      <div className="idbDetailPanel" onMouseDown={(e) => e.stopPropagation()}>
        <div className="idbDetailHeader">
          <h3 className="idbDetailTitle">
            {(titleCol && row[titleCol.id]) || "Untitled"}
          </h3>
          <button className="idbDetailClose" onClick={onClose}><X size={15} /></button>
        </div>
        <div className="idbDetailBody">
          {columns.map((col) => (
            <DetailPropRow
              key={col.id}
              col={col}
              value={row[col.id]}
              onSave={(v) => onUpdateCell(col.id, v)}
              addOption={(label) => addOption(col.id, label)}
            />
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function DetailPropRow({
  col, value, onSave, addOption,
}: {
  col: Column; value: any;
  onSave: (v: any) => void;
  addOption: (label: string) => string;
}) {
  const [editing, setEditing] = useState(false);
  const cellRef = useRef<HTMLDivElement>(null);
  const [rect, setRect] = useState<DOMRect | null>(null);

  const startEdit = () => {
    if (!cellRef.current) return;
    setRect(cellRef.current.getBoundingClientRect());
    setEditing(true);
  };

  return (
    <div className="idbDetailRow">
      <div className="idbDetailPropName">
        <PropertyTypeIcon type={col.type} size={12} />
        <span>{col.name}</span>
      </div>
      <div
        ref={cellRef}
        className="idbDetailPropValue"
        onClick={startEdit}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => e.key === "Enter" && startEdit()}
      >
        <CellValue col={col} value={value} />
        {(value === null || value === undefined || value === "") && (
          <span className="idbDetailEmpty">Click to add...</span>
        )}
      </div>
      {editing && rect && (
        <CellEditor
          col={col}
          value={value}
          onSave={onSave}
          onClose={() => setEditing(false)}
          anchorRect={rect}
          addOption={addOption}
          dbId=""
          rowId=""
        />
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 13 · Filter + Sort + Properties panels
// ─────────────────────────────────────────────────────────────────────────────

function FilterPanel({ view, columns, onUpdate, onClose, anchorEl }: {
  view: DatabaseView; columns: Column[];
  onUpdate: (f: DbFilter[]) => void; onClose: () => void;
  anchorEl: HTMLElement | null;
}) {
  const [filters, setFilters] = useState<DbFilter[]>(view.filters);
  const ref = useRef<HTMLDivElement>(null);
  const rect = anchorEl?.getBoundingClientRect();

  useOutsideClick(ref, onClose);
  useFitScreen(ref);

  const save = (next: DbFilter[]) => { setFilters(next); onUpdate(next); };

  return createPortal(
    <div
      ref={ref}
      className="idbFloating idbPanel"
      style={{ position: "fixed", top: (rect?.bottom ?? 32) + 4, right: 16, zIndex: 10002, minWidth: 380 }}
      onKeyDown={trapTab}
    >
      <div className="idbPanelHeader"><span>Filter</span><button className="idbIconBtn" onClick={onClose}><X size={13} /></button></div>
      {filters.length === 0 && <p className="idbPanelEmpty">No filters applied. Add one below.</p>}
      {filters.map((f, i) => (
        <div key={i} className="idbFilterRow">
          <select className="idbSelect" value={f.colId} onChange={(e) => save(filters.map((x, j) => j === i ? { ...x, colId: e.target.value } : x))}>
            {columns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <select className="idbSelect" value={f.op} onChange={(e) => save(filters.map((x, j) => j === i ? { ...x, op: e.target.value as DbFilter["op"] } : x))}>
            {(["contains","is","is_not","is_empty","is_not_empty"] as DbFilter["op"][]).map((op) => (
              <option key={op} value={op}>{op.replace(/_/g," ")}</option>
            ))}
          </select>
          {!["is_empty","is_not_empty"].includes(f.op) && (
            <input className="idbInput" value={f.value} placeholder="Value" onChange={(e) => save(filters.map((x, j) => j === i ? { ...x, value: e.target.value } : x))} />
          )}
          <button className="idbIconBtn" onClick={() => save(filters.filter((_, j) => j !== i))}><X size={12} /></button>
        </div>
      ))}
      <button className="idbPanelAddBtn" onClick={() => save([...filters, { colId: columns[0]?.id ?? "", op: "contains", value: "" }])}>
        <Plus size={12} /> Add filter
      </button>
    </div>,
    document.body,
  );
}

function SortPanel({ view, columns, onUpdate, onClose, anchorEl }: {
  view: DatabaseView; columns: Column[];
  onUpdate: (s: Sort[]) => void; onClose: () => void;
  anchorEl: HTMLElement | null;
}) {
  const [sorts, setSorts] = useState<Sort[]>(view.sorts);
  const ref = useRef<HTMLDivElement>(null);
  const rect = anchorEl?.getBoundingClientRect();

  useOutsideClick(ref, onClose);
  useFitScreen(ref);

  const save = (next: Sort[]) => { setSorts(next); onUpdate(next); };

  return createPortal(
    <div
      ref={ref}
      className="idbFloating idbPanel"
      style={{ position: "fixed", top: (rect?.bottom ?? 32) + 4, right: 16, zIndex: 10002, minWidth: 320 }}
    >
      <div className="idbPanelHeader"><span>Sort</span><button className="idbIconBtn" onClick={onClose}><X size={13} /></button></div>
      {sorts.length === 0 && <p className="idbPanelEmpty">No sorts applied.</p>}
      {sorts.map((s, i) => (
        <div key={i} className="idbFilterRow">
          <select className="idbSelect" value={s.colId} onChange={(e) => save(sorts.map((x, j) => j === i ? { ...x, colId: e.target.value } : x))}>
            {columns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          <select className="idbSelect" value={s.dir} onChange={(e) => save(sorts.map((x, j) => j === i ? { ...x, dir: e.target.value as "asc"|"desc" } : x))}>
            <option value="asc">Ascending</option>
            <option value="desc">Descending</option>
          </select>
          <button className="idbIconBtn" onClick={() => save(sorts.filter((_, j) => j !== i))}><X size={12} /></button>
        </div>
      ))}
      <button className="idbPanelAddBtn" onClick={() => save([...sorts, { colId: columns[0]?.id ?? "", dir: "asc" }])}>
        <Plus size={12} /> Add sort
      </button>
    </div>,
    document.body,
  );
}

function PropertiesPanel({ columns, view, onUpdateView, onClose, anchorEl }: {
  columns: Column[]; view: DatabaseView;
  onUpdateView: (patch: Partial<DatabaseView>) => void;
  onClose: () => void; anchorEl: HTMLElement | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const rect = anchorEl?.getBoundingClientRect();

  useOutsideClick(ref, onClose);
  useFitScreen(ref);

  const toggle = (colId: string) => {
    const hidden = view.hiddenCols.includes(colId)
      ? view.hiddenCols.filter((id) => id !== colId)
      : [...view.hiddenCols, colId];
    onUpdateView({ hiddenCols: hidden });
  };

  return createPortal(
    <div
      ref={ref}
      className="idbFloating idbPanel"
      style={{ position: "fixed", top: (rect?.bottom ?? 32) + 4, right: 16, zIndex: 10002, minWidth: 260 }}
    >
      <div className="idbPanelHeader"><span>Properties</span><button className="idbIconBtn" onClick={onClose}><X size={13} /></button></div>
      {columns.map((col) => (
        <label key={col.id} className="idbPropRow">
          <PropertyTypeIcon type={col.type} size={12} />
          <span className="idbPropName">{col.name}</span>
          <input
            type="checkbox"
            checked={!view.hiddenCols.includes(col.id)}
            onChange={() => col.type !== "title" && toggle(col.id)}
            disabled={col.type === "title"}
          />
        </label>
      ))}
    </div>,
    document.body,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 14 · Add column panel
// ─────────────────────────────────────────────────────────────────────────────

function AddColumnPanel({ onAdd, onClose, anchorRect }: {
  onAdd: (col: { name: string; type: ColType }) => void;
  onClose: () => void;
  anchorRect: DOMRect;
}) {
  const [name, setName] = useState("Untitled");
  const [type, setType] = useState<ColType>("text");
  const ref = useRef<HTMLDivElement>(null);

  useOutsideClick(ref, onClose);
  useFitScreen(ref);

  return createPortal(
    <div
      ref={ref}
      className="idbFloating idbAddColPanel"
      style={{ position: "fixed", top: anchorRect.bottom + 4, left: anchorRect.left, zIndex: 10002 }}
      onKeyDown={trapTab}
    >
      <p className="idbAddColLabel">Property name</p>
      <input
        className="idbColMenuInput"
        value={name}
        autoFocus
        onChange={(e) => setName(e.target.value)}
        onClick={(e) => (e.target as HTMLInputElement).select()}
        onKeyDown={(e) => {
          if (e.key === "Enter") { onAdd({ name, type }); onClose(); }
          if (e.key === "Escape") onClose();
        }}
      />
      <p className="idbAddColLabel" style={{ marginTop: 12 }}>Property type</p>
      <div className="idbTypeGrid">
        {(Object.keys(COL_TYPE_LABELS) as ColType[]).filter((t) => t !== "title").map((t) => (
          <button
            key={t}
            className={`idbTypeOption${type === t ? " selected" : ""}`}
            onClick={() => setType(t)}
          >
            <PropertyTypeIcon type={t} size={12} />
            <span>{COL_TYPE_LABELS[t]}</span>
          </button>
        ))}
      </div>
      <div className="idbColMenuActions" style={{ marginTop: 12 }}>
        <button className="idbColMenuBtn" onClick={onClose}>Cancel</button>
        <button className="idbColMenuBtn primary" onClick={() => { onAdd({ name, type }); onClose(); }}>Create</button>
      </div>
    </div>,
    document.body,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 15 · Row data processing
// ─────────────────────────────────────────────────────────────────────────────

function applyView(rows: Row[], columns: Column[], view: DatabaseView): Row[] {
  let result = [...rows];

  for (const f of view.filters) {
    result = result.filter((row) => {
      const col = columns.find((c) => c.id === f.colId);
      if (!col) return true;
      const raw = row[col.id];
      let cell = "";
      if (col.type === "select") cell = col.options.find((o) => o.id === raw)?.label ?? "";
      else if (col.type === "multi_select") {
        cell = safeJson<string[]>(raw, []).map(
          (id: string) => col.options.find((o) => o.id === id)?.label ?? id,
        ).join(", ");
      } else cell = String(raw ?? "");
      switch (f.op) {
        case "contains": return cell.toLowerCase().includes(f.value.toLowerCase());
        case "is": return cell === f.value;
        case "is_not": return cell !== f.value;
        case "is_empty": return !cell;
        case "is_not_empty": return !!cell;
        default: return true;
      }
    });
  }

  for (const s of [...view.sorts].reverse()) {
    result.sort((a, b) =>
      s.dir === "asc"
        ? String(a[s.colId] ?? "").localeCompare(String(b[s.colId] ?? ""))
        : String(b[s.colId] ?? "").localeCompare(String(a[s.colId] ?? "")),
    );
  }

  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 16 · Table view
// ─────────────────────────────────────────────────────────────────────────────

function TableView({
  columns, rows, view,
  onUpdateCell, onAddRow, onDeleteRow,
  onUpdateColumn, onDeleteColumn,
  onAddColumnAt, onAddSelectOption,
  onUpdateView, onOpenRow,
  dbId, onAddComment,
}: {
  columns: Column[]; rows: Row[]; view: DatabaseView;
  onUpdateCell: (rowId: string, colId: string, value: any) => void;
  onAddRow: () => void;
  onDeleteRow: (rowId: string) => void;
  onUpdateColumn: (colId: string, patch: Partial<Column>) => void;
  onDeleteColumn: (colId: string) => void;
  onAddColumnAt: (rect: DOMRect) => void;
  onAddSelectOption: (colId: string, label: string) => string;
  onUpdateView: (patch: Partial<DatabaseView>) => void;
  onOpenRow: (row: Row) => void;
  dbId: string;
  onAddComment?: (comment: any) => void;
}) {
  const visibleCols = columns.filter((c) => !view.hiddenCols.includes(c.id));
  const processedRows = useMemo(() => applyView(rows, columns, view), [rows, columns, view]);
  const propertyWidth = visibleCols.reduce((total, col) => total + (col.width ?? DEFAULT_COL_WIDTH), 0);

  const [activeCell, setActiveCell] = useState<{ rowId: string; colId: string; rect: DOMRect } | null>(null);
  const [colMenu, setColMenu] = useState<{ colId: string; pos: { top: number; left: number } } | null>(null);
  const [hoveredRow, setHoveredRow] = useState<string | null>(null);

  return (
    <div className="idbTableWrap">
      <div className="idbTableScroll">
        <table className="idbTable" style={{ minWidth: propertyWidth + 68 }}>
          {/* Keep utility gutters fixed while property columns share surplus space. */}
          <colgroup>
            <col style={{ width: 32 }} />
            {visibleCols.map((col) => <col key={col.id} style={{ width: `calc((100% - 68px) * ${(col.width ?? DEFAULT_COL_WIDTH) / propertyWidth})` }} />)}
            <col style={{ width: 36 }} />
          </colgroup>
          <thead>
            <tr>
              <th className="idbThGutter" />
              {visibleCols.map((col) => (
                <th
                  key={col.id}
                  className="idbThCell"
                >
                  <button
                    className="idbThBtn"
                    onClick={(e) => {
                      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                      setColMenu({ colId: col.id, pos: { top: r.bottom + 2, left: r.left } });
                    }}
                  >
                    <PropertyTypeIcon type={col.type} />
                    <span className="idbThName">{col.name}</span>
                    <ChevronDown size={10} style={{ marginLeft: "auto", opacity: 0.4, flexShrink: 0 }} />
                  </button>
                </th>
              ))}
              <th className="idbThAdd">
                <button
                  className="idbAddColBtn"
                  title="Add property"
                  onClick={(e) => onAddColumnAt((e.currentTarget as HTMLElement).getBoundingClientRect())}
                >
                  <Plus size={13} />
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            {processedRows.map((row) => (
              <tr
                key={row.id}
                className={`idbTr${hoveredRow === row.id ? " hovered" : ""}`}
                onMouseEnter={() => setHoveredRow(row.id)}
                onMouseLeave={() => setHoveredRow(null)}
              >
                <td className="idbTdGutter">
                  {hoveredRow === row.id && (
                    <button className="idbRowOpenBtn" onClick={() => onOpenRow(row)} title="Open row">
                      <ExternalLink size={11} />
                    </button>
                  )}
                </td>
                {visibleCols.map((col) => (
                  <td
                    key={col.id}
                    data-cell={`${row.id}-${col.id}`}
                    className={`idbTdCell${activeCell?.rowId === row.id && activeCell?.colId === col.id ? " editing" : ""}`}
                    onClick={(e) => {
                      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                      setActiveCell({ rowId: row.id, colId: col.id, rect: r });
                    }}
                  >
                    {!(activeCell?.rowId === row.id && activeCell?.colId === col.id) && (
                      <CellValue col={col} value={row[col.id]} />
                    )}
                  </td>
                ))}
                <td className="idbTdEmpty" />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button className="idbAddRowBtn" onClick={onAddRow}>
        <Plus size={13} /> New row
      </button>

      {activeCell && (() => {
        const col = columns.find((c) => c.id === activeCell.colId);
        if (!col) return null;
        const colIdx = visibleCols.findIndex((c) => c.id === activeCell.colId);
        const rowIdx = processedRows.findIndex((r) => r.id === activeCell.rowId);
        const nextCell = (): { rowId: string; colId: string } => {
          const nextColId = colIdx < visibleCols.length - 1 ? visibleCols[colIdx + 1]?.id : undefined;
          if (nextColId) return { rowId: activeCell.rowId, colId: nextColId };
          const nextRow = processedRows[(rowIdx + 1) % processedRows.length];
          const firstColId = visibleCols[0]?.id ?? "";
          return { rowId: nextRow?.id ?? activeCell.rowId, colId: firstColId };
        };
        const onTabNext = () => {
          const next = nextCell();
          const td = document.querySelector(`[data-cell="${next.rowId}-${next.colId}"]`) as HTMLElement | null;
          const rect = td?.getBoundingClientRect() ?? new DOMRect(0, 0, 0, 0);
          setActiveCell({ rowId: next.rowId, colId: next.colId, rect });
        };
        return (
          <CellEditor
            col={col}
            value={rows.find((r) => r.id === activeCell.rowId)?.[activeCell.colId]}
            onSave={(v) => { onUpdateCell(activeCell.rowId, activeCell.colId, v); }}
            onClose={() => setActiveCell(null)}
            anchorRect={activeCell.rect}
            addOption={(label) => onAddSelectOption(activeCell.colId, label)}
            onTabNext={onTabNext}
            dbId={dbId}
            rowId={activeCell.rowId}
            onAddComment={onAddComment}
          />
        );
      })()}

      {colMenu && (() => {
        const col = columns.find((c) => c.id === colMenu.colId);
        if (!col) return null;
        return (
          <ColumnHeaderMenu
            col={col}
            pos={colMenu.pos}
            onClose={() => setColMenu(null)}
            onRename={(name) => { onUpdateColumn(col.id, { name }); }}
            onChangeType={(type) => { onUpdateColumn(col.id, { type }); }}
            onToggleHide={() => {
              const hidden = view.hiddenCols.includes(col.id)
                ? view.hiddenCols.filter((id) => id !== col.id)
                : [...view.hiddenCols, col.id];
              onUpdateView({ hiddenCols: hidden });
            }}
            onDelete={() => onDeleteColumn(col.id)}
            onInsertAfter={() => { /* AddColumnPanel opened by parent */ }}
            onSort={(dir) => onUpdateView({ sorts: [{ colId: col.id, dir }] })}
          />
        );
      })()}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 17 · Board view
// ─────────────────────────────────────────────────────────────────────────────

function BoardView({ columns, rows, view, onAddRow, onOpenRow }: {
  columns: Column[]; rows: Row[]; view: DatabaseView;
  onAddRow: () => void;
  onOpenRow: (row: Row) => void;
}) {
  const groupCol = columns.find((c) => c.id === view.groupBy && c.type === "select")
    ?? columns.find((c) => c.type === "select");
  const titleCol = columns.find((c) => c.type === "title");
  const processedRows = useMemo(() => applyView(rows, columns, view), [rows, columns, view]);
  const previewCols = useMemo(
    () => columns.filter((c) => c.type !== "title" && c.type !== "select" && !view.hiddenCols.includes(c.id)).slice(0, 3),
    [columns, view],
  );

  if (!groupCol) {
    return (
      <div className="idbEmptyState">
        Board view requires a Select column. Add one to group rows.
      </div>
    );
  }

  const groups = [
    ...groupCol.options.map((opt) => ({
      optId: opt.id, label: opt.label, color: opt.color,
      rows: processedRows.filter((r) => r[groupCol.id] === opt.id),
    })),
    {
      optId: null as string | null, label: "No status", color: "#6b7280",
      rows: processedRows.filter((r) => !groupCol.options.find((o) => o.id === r[groupCol.id])),
    },
  ];

  return (
    <div className="idbBoardWrap">
      {groups.map((group) => (
        <div key={group.optId ?? "__none"} className="idbBoardCol">
          <div className="idbBoardColHeader">
            <span className="idbBoardDot" style={{ background: group.color }} />
            <span className="idbBoardColName">{group.label}</span>
            <span className="idbBoardCount">{group.rows.length}</span>
          </div>
          <div className="idbBoardCards">
            {group.rows.map((row) => (
              <div key={row.id} className="idbBoardCard" onClick={() => onOpenRow(row)}>
                <span className="idbBoardCardTitle">
                  {(titleCol && row[titleCol.id]) || "Untitled"}
                </span>
                {previewCols.map((col) =>
                  row[col.id] !== undefined && row[col.id] !== null && row[col.id] !== "" ? (
                    <div key={col.id} className="idbBoardCardProp">
                      <PropertyTypeIcon type={col.type} size={10} />
                      <CellValue col={col} value={row[col.id]} />
                    </div>
                  ) : null,
                )}
              </div>
            ))}
            <button className="idbBoardAddCard" onClick={onAddRow}>
              <Plus size={12} /> New
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 18 · Gallery view
// ─────────────────────────────────────────────────────────────────────────────

function GalleryView({ columns, rows, view, onOpenRow }: {
  columns: Column[]; rows: Row[]; view: DatabaseView;
  onOpenRow: (row: Row) => void;
}) {
  const titleCol = columns.find((c) => c.type === "title");
  const previewCols = columns.filter((c) => c.type !== "title" && !view.hiddenCols.includes(c.id)).slice(0, 4);
  const processedRows = useMemo(() => applyView(rows, columns, view), [rows, columns, view]);

  return (
    <div className="idbGalleryGrid">
      {processedRows.map((row) => (
        <div key={row.id} className="idbGalleryCard" onClick={() => onOpenRow(row)}>
          <div className="idbGalleryCover" />
          <div className="idbGalleryBody">
            <span className="idbGalleryTitle">
              {(titleCol && row[titleCol.id]) || "Untitled"}
            </span>
            {previewCols.map((col) =>
              row[col.id] !== undefined && row[col.id] !== "" ? (
                <div key={col.id} className="idbGalleryProp">
                  <span className="idbGalleryPropName">{col.name}</span>
                  <CellValue col={col} value={row[col.id]} />
                </div>
              ) : null,
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 19 · List view
// ─────────────────────────────────────────────────────────────────────────────

function ListView({ columns, rows, view, onOpenRow, onAddRow }: {
  columns: Column[]; rows: Row[]; view: DatabaseView;
  onOpenRow: (row: Row) => void; onAddRow: () => void;
}) {
  const titleCol = columns.find((c) => c.type === "title");
  const visibleCols = columns.filter((c) => c.type !== "title" && !view.hiddenCols.includes(c.id));
  const processedRows = useMemo(() => applyView(rows, columns, view), [rows, columns, view]);

  return (
    <div className="idbListWrap">
      <div className="idbListHeader">
        <span className="idbListTitleH">Name</span>
        {visibleCols.map((col) => (
          <span key={col.id} className="idbListPropH">{col.name}</span>
        ))}
      </div>
      {processedRows.map((row) => (
        <div key={row.id} className="idbListRow" onClick={() => onOpenRow(row)}>
          <span className="idbListName">{(titleCol && row[titleCol.id]) || "Untitled"}</span>
          {visibleCols.map((col) => (
            <span key={col.id} className="idbListCell">
              <CellValue col={col} value={row[col.id]} />
            </span>
          ))}
        </div>
      ))}
      <button className="idbAddRowBtn" onClick={onAddRow}>
        <Plus size={13} /> New row
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SECTION 20 · Main NodeView
// ─────────────────────────────────────────────────────────────────────────────

const VIEW_ICONS: Record<ViewType, React.ReactNode> = {
  table: <Table2 size={13} />,
  board: <Columns3 size={13} />,
  gallery: <LayoutGrid size={13} />,
  list: <List size={13} />,
};

function InlineDatabaseView({ node, updateAttributes, selected, editor }: {
  node: { attrs: { databaseId: string; fullWidth: boolean } };
  updateAttributes: (attrs: Record<string, any>) => void;
  selected: boolean;
  editor: any;
}) {
  const { databaseId, fullWidth } = node.attrs;
  const ydoc = (editor.storage.inlineDatabase?.ydoc ?? null) as Y.Doc | null;

  const db = useDatabase(ydoc, databaseId);
  const {
    columns, rows, views, activeViewId, title,
    setTitle, setActiveViewId,
    addRow, updateCell, deleteRow,
    addColumn, updateColumn, deleteColumn, addSelectOption,
    addView, updateView, deleteView,
  } = db;

  const activeView = views.find((v) => v.id === activeViewId) ?? views[0] ?? null;

  // UI state
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(title);
  useEffect(() => { if (!editingTitle) setTitleDraft(title); }, [title, editingTitle]);

  const [showFilter, setShowFilter] = useState(false);
  const [showSort, setShowSort] = useState(false);
  const [showProps, setShowProps] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [openRow, setOpenRow] = useState<Row | null>(null);
  const [addColRect, setAddColRect] = useState<DOMRect | null>(null);
  const [addingView, setAddingView] = useState(false);
  const [isModalOpen, setIsModalOpen] = useState(false);

  const filterBtnRef = useRef<HTMLButtonElement>(null);
  const sortBtnRef = useRef<HTMLButtonElement>(null);
  const propsBtnRef = useRef<HTMLButtonElement>(null);

  const titleColId = useMemo(() => columns.find((c) => c.type === "title")?.id ?? "", [columns]);

  const visibleRows = useMemo(() => {
    if (!searchQuery) return rows;
    return rows.filter((r) =>
      String(r[titleColId] ?? "").toLowerCase().includes(searchQuery.toLowerCase()),
    );
  }, [rows, searchQuery, titleColId]);

  const handleAddSelectOption = useCallback(
    (colId: string, label: string): string => {
      const col = columns.find((c) => c.id === colId);
      const color = SELECT_COLORS[(col?.options.length ?? 0) % SELECT_COLORS.length] ?? SELECT_COLORS[0]!;
      return addSelectOption(colId, { label, color });
    },
    [columns, addSelectOption],
  );

  if (!ydoc) {
    return (
      <NodeViewWrapper>
        <div className="idbContainer" contentEditable={false}>
          <div className="idbEmptyState">Connecting...</div>
        </div>
      </NodeViewWrapper>
    );
  }

  if (!activeView) {
    // ydoc is ready but views haven't arrived yet (WS sync still in flight on a
    // new device with no local IDB). Render a skeleton shell so there's no jarring
    // flash of a loading message — data will arrive via observeDeep shortly.
    return (
      <NodeViewWrapper>
        <div className="idbContainer" contentEditable={false}>
          <div className="idbHeader">
            <div className="idbTitleArea">
              <Database size={14} style={{ opacity: 0.5, flexShrink: 0 }} />
              <span className="idbTitleText" style={{ opacity: 0.5 }}>{title || "Untitled database"}</span>
            </div>
          </div>
          <div className="idbEmptyState" style={{ opacity: 0.5 }}>Loading...</div>
        </div>
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper>
      <div
        className={`idbContainer${fullWidth ? " idbFullWidth" : ""}${selected ? " idbSelected" : ""}`}
        contentEditable={false}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={trapTab}
      >
        {/* ── Header ── */}
        <div className="idbHeader">
          <div className="idbTitleArea">
            <Database size={14} style={{ opacity: 0.5, flexShrink: 0 }} />
            {editingTitle ? (
              <input
                className="idbTitleInput"
                value={titleDraft}
                autoFocus
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => { setTitle(titleDraft); setEditingTitle(false); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") { setTitle(titleDraft); setEditingTitle(false); }
                  if (e.key === "Escape") { setTitleDraft(title); setEditingTitle(false); }
                }}
              />
            ) : (
              <span className="idbTitleText" onClick={() => setEditingTitle(true)} role="button" tabIndex={0} onKeyDown={(e) => e.key === "Enter" && setEditingTitle(true)}>
                {title}
              </span>
            )}
          </div>

          <div className="idbActionBar">
            {showSearch ? (
              <div className="idbSearchBox">
                <Search size={12} />
                <input
                  className="idbSearchInput"
                  placeholder="Search..."
                  value={searchQuery}
                  autoFocus
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Escape") { setShowSearch(false); setSearchQuery(""); } }}
                />
                <button className="idbIconBtn" onClick={() => { setShowSearch(false); setSearchQuery(""); }}><X size={11} /></button>
              </div>
            ) : (
              <button className="idbActionBtn" onClick={() => setShowSearch(true)}><Search size={13} /> Search</button>
            )}
            <button
              ref={filterBtnRef}
              className={`idbActionBtn${activeView.filters.length > 0 ? " active" : ""}`}
              onClick={() => { setShowFilter((v) => !v); setShowSort(false); setShowProps(false); }}
            >
              <Filter size={13} />
              {activeView.filters.length > 0 ? `Filter (${activeView.filters.length})` : "Filter"}
            </button>
            <button
              ref={sortBtnRef}
              className={`idbActionBtn${activeView.sorts.length > 0 ? " active" : ""}`}
              onClick={() => { setShowSort((v) => !v); setShowFilter(false); setShowProps(false); }}
            >
              <ArrowUpDown size={13} />
              {activeView.sorts.length > 0 ? `Sort (${activeView.sorts.length})` : "Sort"}
            </button>
            <button
              ref={propsBtnRef}
              className="idbActionBtn"
              onClick={() => { setShowProps((v) => !v); setShowFilter(false); setShowSort(false); }}
            >
              <Settings2 size={13} /> Properties
            </button>
            <button
              className="idbActionBtn"
              title="Open in full view"
              onClick={() => setIsModalOpen(true)}
            >
              <Maximize2 size={13} />
            </button>
          </div>
        </div>

        {/* ── View tabs ── */}
        <div className="idbViewBar">
          {views.map((v) => (
            <button
              key={v.id}
              className={`idbViewTab${v.id === activeViewId ? " active" : ""}`}
              onClick={() => setActiveViewId(v.id)}
            >
              {VIEW_ICONS[v.type]}
              <span>{v.name}</span>
            </button>
          ))}
          {addingView ? (
            <div className="idbAddViewPopup">
              {(["table", "board", "gallery", "list"] as ViewType[]).map((t) => (
                <button
                  key={t}
                  className="idbAddViewOption"
                  onClick={() => {
                    addView({ name: `${t.charAt(0).toUpperCase()}${t.slice(1)} View`, type: t, hiddenCols: [], filters: [], sorts: [] });
                    setAddingView(false);
                  }}
                >
                  {VIEW_ICONS[t]} {t.charAt(0).toUpperCase() + t.slice(1)}
                </button>
              ))}
              <button className="idbIconBtn" style={{ marginLeft: 4 }} onClick={() => setAddingView(false)}><X size={12} /></button>
            </div>
          ) : (
            <button className="idbAddViewBtn" onClick={() => setAddingView(true)}>
              <Plus size={13} /> Add view
            </button>
          )}
        </div>

        {/* ── Active view ── */}
        <div className="idbViewContent">
          {activeView.type === "table" && (
            <TableView
              columns={columns}
              rows={visibleRows}
              view={activeView}
              onUpdateCell={updateCell}
              onAddRow={addRow}
              onDeleteRow={deleteRow}
              onUpdateColumn={updateColumn}
              onDeleteColumn={deleteColumn}
              onAddColumnAt={setAddColRect}
              onAddSelectOption={handleAddSelectOption}
              onUpdateView={(patch) => updateView(activeView.id, patch)}
              onOpenRow={setOpenRow}
              dbId={databaseId}
              onAddComment={editor.storage.inlineDatabase?.onAddComment}
            />
          )}
          {activeView.type === "board" && (
            <BoardView
              columns={columns}
              rows={visibleRows}
              view={activeView}
              onAddRow={addRow}
              onOpenRow={setOpenRow}
            />
          )}
          {activeView.type === "gallery" && (
            <GalleryView
              columns={columns}
              rows={visibleRows}
              view={activeView}
              onOpenRow={setOpenRow}
            />
          )}
          {activeView.type === "list" && (
            <ListView
              columns={columns}
              rows={visibleRows}
              view={activeView}
              onOpenRow={setOpenRow}
              onAddRow={addRow}
            />
          )}
          {/* Print-only table — always in DOM, hidden on screen, shown in @media print */}
          {activeView.type !== "table" && (
            <div className="idbPrintTable">
              <TableView
                columns={columns}
                rows={visibleRows}
                view={activeView}
                onUpdateCell={() => {}}
                onAddRow={() => {}}
                onDeleteRow={() => {}}
                onUpdateColumn={() => {}}
                onDeleteColumn={() => {}}
                onAddColumnAt={() => {}}
                onAddSelectOption={() => ""}
                onUpdateView={() => {}}
                onOpenRow={() => {}}
                dbId={databaseId}
              />
            </div>
          )}
        </div>

        {/* ── Floating panels ── */}
        {showFilter && (
          <FilterPanel
            view={activeView}
            columns={columns}
            onUpdate={(filters) => updateView(activeView.id, { filters })}
            onClose={() => setShowFilter(false)}
            anchorEl={filterBtnRef.current}
          />
        )}
        {showSort && (
          <SortPanel
            view={activeView}
            columns={columns}
            onUpdate={(sorts) => updateView(activeView.id, { sorts })}
            onClose={() => setShowSort(false)}
            anchorEl={sortBtnRef.current}
          />
        )}
        {showProps && (
          <PropertiesPanel
            columns={columns}
            view={activeView}
            onUpdateView={(patch) => updateView(activeView.id, patch)}
            onClose={() => setShowProps(false)}
            anchorEl={propsBtnRef.current}
          />
        )}
        {addColRect && (
          <AddColumnPanel
            onAdd={(spec) => addColumn({ name: spec.name, type: spec.type })}
            onClose={() => setAddColRect(null)}
            anchorRect={addColRect}
          />
        )}
        {openRow && (
          <RowDetailPanel
            row={openRow}
            columns={columns}
            onUpdateCell={(colId, value) => {
              updateCell(openRow.id, colId, value);
              setOpenRow((prev) => prev ? { ...prev, [colId]: value } : null);
            }}
            onClose={() => setOpenRow(null)}
            addOption={handleAddSelectOption}
          />
        )}
      </div>

      {/* ── Fullscreen modal ── */}
      {isModalOpen && createPortal(
        <div className="idbModalOverlay" onMouseDown={() => setIsModalOpen(false)} onKeyDown={trapTab}>
          <div className="idbModal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="idbModalHeader">
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <Database size={14} style={{ opacity: 0.5, flexShrink: 0 }} />
                <span className="idbTitleText">{title || "Untitled database"}</span>
              </div>
              <button className="idbIconBtn" onClick={() => setIsModalOpen(false)} title="Close"><X size={14} /></button>
            </div>
            <div className="idbViewBar">
              {views.map((v) => (
                <button
                  key={v.id}
                  className={`idbViewTab${v.id === activeViewId ? " active" : ""}`}
                  onClick={() => setActiveViewId(v.id)}
                >
                  {VIEW_ICONS[v.type]}
                  <span>{v.name}</span>
                </button>
              ))}
            </div>
            <div className="idbModalContent">
              {activeView.type === "table" && (
                <TableView
                  columns={columns}
                  rows={visibleRows}
                  view={activeView}
                  onUpdateCell={updateCell}
                  onAddRow={addRow}
                  onDeleteRow={deleteRow}
                  onUpdateColumn={updateColumn}
                  onDeleteColumn={deleteColumn}
                  onAddColumnAt={setAddColRect}
                  onAddSelectOption={handleAddSelectOption}
                  onUpdateView={(patch) => updateView(activeView.id, patch)}
                  onOpenRow={setOpenRow}
                  dbId={databaseId}
                  onAddComment={editor.storage.inlineDatabase?.onAddComment}
                />
              )}
              {activeView.type === "board" && (
                <BoardView columns={columns} rows={visibleRows} view={activeView} onAddRow={addRow} onOpenRow={setOpenRow} />
              )}
              {activeView.type === "gallery" && (
                <GalleryView columns={columns} rows={visibleRows} view={activeView} onOpenRow={setOpenRow} />
              )}
              {activeView.type === "list" && (
                <ListView columns={columns} rows={visibleRows} view={activeView} onOpenRow={setOpenRow} onAddRow={addRow} />
              )}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </NodeViewWrapper>
  );
}
