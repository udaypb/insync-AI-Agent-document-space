"use client";

import React, { useEffect, useState, useCallback, useRef } from "react";
import * as Y from "yjs";
import { relativePositionToAbsolutePosition } from "y-prosemirror";
import { Trash2, Waypoints, Eye, EyeOff, ArrowUpToLine, ArrowDownToLine } from "lucide-react";
import type { Editor } from "@tiptap/core";
import type { Connection } from "@insync/shared";

// ── Helpers ───────────────────────────────────────────────────────────────────

function scrollToPos(editor: Editor, pos: number) {
  try {
    const safe = Math.max(1, Math.min(pos, editor.state.doc.content.size - 1));
    editor.chain().setTextSelection(safe).run();
    editor.view.focus();
    requestAnimationFrame(() => {
      const coords = editor.view.coordsAtPos(safe);
      const midY = (coords.top + coords.bottom) / 2;
      window.scrollBy({ top: midY - window.innerHeight / 2, behavior: "smooth" });
      
      const pulse = document.createElement("div");
      pulse.className = "cursor-pulse";
      pulse.style.position = "fixed";
      pulse.style.left = `${coords.left}px`;
      pulse.style.top = `${midY}px`;
      document.body.appendChild(pulse);
      
      setTimeout(() => {
        pulse.remove();
      }, 800);
    });
  } catch {
    // editor not ready — ignore
  }
}

/**
 * Resolve a fragment's current absolute position using Y.RelativePosition.
 * Falls back to the stored `fromAbs` snapshot if resolution fails.
 */
function resolveFragmentPos(frag: any, editor: Editor, ydoc: Y.Doc): number | null {
  try {
    const relJson = frag.fromRel ?? frag.from;
    if (!relJson) return frag.fromAbs ?? null;
    const type = ydoc.getXmlFragment("default");
    let mapping: any = null;
    for (const plugin of editor.state.plugins) {
      const s = plugin.getState(editor.state);
      if (s?.binding?.mapping) { mapping = s.binding.mapping; break; }
    }
    if (!mapping) return frag.fromAbs ?? null;
    const rel = Y.createRelativePositionFromJSON(relJson);
    const abs = relativePositionToAbsolutePosition(ydoc, type, rel, mapping);
    return typeof abs === "number" ? abs : (frag.fromAbs ?? null);
  } catch {
    return frag.fromAbs ?? null;
  }
}

function getFragmentText(frag: any, editor: Editor, ydoc: Y.Doc): string {
  try {
    const fromRelJson = frag.fromRel ?? frag.from;
    const toRelJson = frag.toRel ?? frag.to;
    
    if (!fromRelJson || !toRelJson) return "";
    
    const type = ydoc.getXmlFragment("default");
    let mapping: any = null;
    for (const plugin of editor.state.plugins) {
      const s = plugin.getState(editor.state);
      if (s?.binding?.mapping) { mapping = s.binding.mapping; break; }
    }
    if (!mapping) return "";
    
    const fromRel = Y.createRelativePositionFromJSON(fromRelJson);
    const toRel = Y.createRelativePositionFromJSON(toRelJson);
    
    const fromPos = relativePositionToAbsolutePosition(ydoc, type, fromRel, mapping) ?? frag.fromAbs;
    const toPos = relativePositionToAbsolutePosition(ydoc, type, toRel, mapping) ?? frag.toAbs;
    
    if (typeof fromPos !== 'number' || typeof toPos !== 'number') return "";
    
    const text = editor.state.doc.textBetween(Math.min(fromPos, toPos), Math.max(fromPos, toPos), " ").trim();
    return text || "";
  } catch {
    return "";
  }
}

/**
 * Returns which endpoint ("start" | "end") the cursor is closest to,
 * using the cursor's containing block for a stable block-level match.
 * Returns null when the cursor is not near either endpoint.
 */
function nearestEndpoint(
  editor: Editor,
  cursorPos: number,
  startAbsPos: number | null,
  endAbsPos: number | null,
): "start" | "end" | null {
  if (startAbsPos === null && endAbsPos === null) return null;

  // Resolve cursor block start for a stable block-level comparison
  const cursorBlockStart = (() => {
    try {
      const $pos = editor.state.doc.resolve(cursorPos);
      return $pos.start($pos.depth);
    } catch { return cursorPos; }
  })();

  const blockOf = (pos: number) => {
    try {
      const $p = editor.state.doc.resolve(pos);
      return $p.start($p.depth);
    } catch { return pos; }
  };

  const startBlock = startAbsPos !== null ? blockOf(startAbsPos) : null;
  const endBlock = endAbsPos !== null ? blockOf(endAbsPos) : null;

  // Exact block match takes priority
  if (startBlock === cursorBlockStart) return "start";
  if (endBlock === cursorBlockStart) return "end";

  // Fall back to character distance (threshold: within the same ~paragraph, 200 chars)
  const THRESHOLD = 200;
  const dStart = startAbsPos !== null ? Math.abs(cursorPos - startAbsPos) : Infinity;
  const dEnd   = endAbsPos   !== null ? Math.abs(cursorPos - endAbsPos)   : Infinity;
  if (dStart <= THRESHOLD && dStart <= dEnd) return "start";
  if (dEnd   <= THRESHOLD) return "end";
  return null;
}

// ── Component ─────────────────────────────────────────────────────────────────

export function ConnectionsSidebar({
  ydoc,
  editor,
  activeConnectionId,
  setActiveConnectionId,
  showAll,
  setShowAll,
}: {
  ydoc: Y.Doc;
  editor: Editor | null;
  activeConnectionId: string | null;
  setActiveConnectionId: (id: string | null) => void;
  showAll: boolean;
  setShowAll: (v: boolean) => void;
}) {
  const [connections, setConnections] = useState<Connection[]>([]);
  const [cursorPos, setCursorPos] = useState<number>(0);
  // Local label drafts: keyed by connectionId, updated on every keystroke,
  // committed to Yjs after 400 ms idle. Seeded from Yjs on connection load.
  const [labelDrafts, setLabelDrafts] = useState<Record<string, string>>({});

  // Sync connections from Yjs
  useEffect(() => {
    const map = ydoc.getMap("connections");
    const update = () => {
      const list: Connection[] = [];
      ydoc.getMap<Y.Map<any>>("connections").forEach((connMap, connectionId) => {
        list.push({
          connectionId,
          fragments: connMap.get("fragments")?.toArray() ?? [],
          label: connMap.get("label"),
          color: connMap.get("color"),
          createdBy: connMap.get("createdBy"),
          createdAt: connMap.get("createdAt"),
        });
      });
      list.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      setConnections(list);
      // Seed local label drafts for any connection not currently being edited
      setLabelDrafts(prev => {
        const next = { ...prev };
        for (const conn of list) {
          if (!(conn.connectionId in next)) {
            next[conn.connectionId] = conn.label ?? "";
          }
        }
        return next;
      });
    };
    map.observeDeep(update);
    update();
    return () => map.unobserveDeep(update);
  }, [ydoc]);

  // Track editor cursor position for Start/End highlighting
  useEffect(() => {
    if (!editor) return;
    const onSelection = () => setCursorPos(editor.state.selection.from);
    editor.on("selectionUpdate", onSelection);
    setCursorPos(editor.state.selection.from);
    return () => { editor.off("selectionUpdate", onSelection); };
  }, [editor]);

  const deleteConnection = useCallback(
    (e: React.MouseEvent, connectionId: string) => {
      e.stopPropagation();
      ydoc.getMap("connections").delete(connectionId);
      if (activeConnectionId === connectionId) setActiveConnectionId(null);
    },
    [ydoc, activeConnectionId, setActiveConnectionId]
  );

  // Debounce label writes to Yjs — one update per 400 ms of idle typing
  // rather than one per keystroke. The label still updates immediately in
  // local React state (controlled input); only the Yjs commit is deferred.
  const labelTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const updateLabel = useCallback(
    (connectionId: string, label: string) => {
      // Update local draft immediately so the input stays responsive
      setLabelDrafts(prev => ({ ...prev, [connectionId]: label }));
      // Debounce the Yjs commit — one write per 400 ms of idle typing
      clearTimeout(labelTimers.current[connectionId]);
      labelTimers.current[connectionId] = setTimeout(() => {
        const map = ydoc.getMap<Y.Map<any>>("connections").get(connectionId);
        if (map) map.set("label", label);
      }, 400);
    },
    [ydoc]
  );

  const goToFragment = useCallback(
    (e: React.MouseEvent, frag: any, connectionId: string) => {
      e.stopPropagation();
      // Activate the connection so the overlay renders its line
      setActiveConnectionId(connectionId);
      if (!editor) return;
      const pos: number | undefined = frag.fromAbs ?? frag.toAbs;
      if (typeof pos === "number") scrollToPos(editor, pos);
    },
    [editor, setActiveConnectionId]
  );

  // ── Empty state ─────────────────────────────────────────────────────────────
  if (connections.length === 0) {
    return (
      <div className="emptyState" style={{ padding: "24px 16px" }}>
        <Waypoints size={28} style={{ opacity: 0.25, marginBottom: 8 }} />
        <div>No connections yet</div>
        <div style={{ fontSize: "0.76rem", marginTop: 4, opacity: 0.6 }}>
          Select text and click <strong>Start Connection</strong>, then click any other block in the document to connect them.
        </div>
      </div>
    );
  }

  // ── List ────────────────────────────────────────────────────────────────────
  return (
    <div className="connectionsList">

      {/* Header: count + show-all toggle */}
      <div className="connectionsListHeader">
        <span className="connectionsListCount">
          {connections.length} connection{connections.length !== 1 ? "s" : ""}
        </span>
        <button
          type="button"
          className={`connectionsShowAllBtn${showAll ? " active" : ""}`}
          onClick={() => setShowAll(!showAll)}
          title={showAll ? "Hide all lines" : "Show all connection lines"}
        >
          {showAll ? <EyeOff size={12} /> : <Eye size={12} />}
          {showAll ? "Hide all" : "Show all"}
        </button>
      </div>

      {connections.map((conn) => {
        const isActive = conn.connectionId === activeConnectionId;
        const frags: any[] = conn.fragments ?? [];
        const startFrag = frags[0] ?? null;
        const endFrag = frags.length > 1 ? frags[frags.length - 1] : null;

        // Resolve live positions via Y.RelativePosition so they stay accurate after edits
        const startPos: number | null = editor && startFrag
          ? resolveFragmentPos(startFrag, editor, ydoc)
          : (startFrag?.fromAbs ?? null);
        const endPos: number | null = editor && endFrag
          ? resolveFragmentPos(endFrag, editor, ydoc)
          : (endFrag?.fromAbs ?? null);

        // Highlight whichever endpoint the cursor is near (only for the active card)
        const nearEnd = (isActive || showAll) && editor
          ? nearestEndpoint(editor, cursorPos, startPos, endPos)
          : null;

        const date = conn.createdAt
          ? new Date(conn.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })
          : null;

        return (
          <div
            key={conn.connectionId}
            className={`connectionCard${isActive || showAll ? " active" : ""}`}
            onClick={() => setActiveConnectionId(isActive ? null : conn.connectionId)}
          >
            {/* Header row */}
            <div className="connectionCardHeader">
              <span className="connectionCardMeta">
                <Waypoints size={11} />
                {frags.length} section{frags.length !== 1 ? "s" : ""}
                {date && <span className="connectionCardDate">{date}</span>}
              </span>
              <button
                type="button"
                className="connectionDeleteBtn"
                onClick={(e) => deleteConnection(e, conn.connectionId)}
                title="Delete connection"
                aria-label="Delete connection"
              >
                <Trash2 size={13} />
              </button>
            </div>

            {/* Editable label */}
            <input
              type="text"
              className="connectionLabelInput"
              placeholder="Connection name…"
              value={labelDrafts[conn.connectionId] ?? ""}
              onChange={(e) => updateLabel(conn.connectionId, e.target.value)}
              onClick={(e) => e.stopPropagation()}
            />

            {/* Start / End navigation — shown when editor is available */}
            {editor && (startFrag || endFrag) && (
              <div className="connectionNavRow">
                {startFrag && (
                  <button
                    type="button"
                    className={`connectionNavBtn${nearEnd === "start" ? " current" : ""}`}
                    title="Scroll to start of connection"
                    onClick={(e) => goToFragment(e, startFrag, conn.connectionId)}
                  >
                    <ArrowUpToLine size={12} style={{ flexShrink: 0, opacity: 0.6 }} />
                    <span className="connectionSnippet">
                      <span style={{ opacity: 0.5, marginRight: 4 }}>Start:</span>
                      {getFragmentText(startFrag, editor, ydoc) || "Empty block"}
                    </span>
                  </button>
                )}
                {endFrag && (
                  <button
                    type="button"
                    className={`connectionNavBtn${nearEnd === "end" ? " current" : ""}`}
                    title="Scroll to end of connection"
                    onClick={(e) => goToFragment(e, endFrag, conn.connectionId)}
                  >
                    <ArrowDownToLine size={12} style={{ flexShrink: 0, opacity: 0.6 }} />
                    <span className="connectionSnippet">
                      <span style={{ opacity: 0.5, marginRight: 4 }}>End:</span>
                      {getFragmentText(endFrag, editor, ydoc) || "Empty block"}
                    </span>
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
