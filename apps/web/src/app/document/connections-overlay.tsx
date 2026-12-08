import React, { useEffect, useRef, useCallback } from "react";
import * as Y from "yjs";
import type { Editor } from "@tiptap/core";
import { relativePositionToAbsolutePosition } from "y-prosemirror";

const DEFAULT_COLOR = "#a78bfa";

const ENDPOINT_GAP = 6; // px gap between line tip and text edge

function coordsForPos(
  editor: Editor,
  pos: number,
  side: "right" | "left" = "right"
): { x: number; y: number } | null {
  try {
    const safe = Math.max(1, Math.min(pos, editor.state.doc.content.size - 1));
    const c = editor.view.coordsAtPos(safe);
    const y = (c.top + c.bottom) / 2;
    // Anchor from the right edge of source text, left edge of target text,
    // with a small gap so the curve never sits on top of the characters.
    const x = side === "right" ? c.right + ENDPOINT_GAP : c.left - ENDPOINT_GAP;
    return { x, y };
  } catch {
    return null;
  }
}

function appendCurve(
  svg: SVGSVGElement,
  parentRect: DOMRect,
  x1: number, y1: number,
  x2: number, y2: number,
  color: string,
  strokeWidth: number,
  opacity: number,
  dashed: boolean
) {
  // Convert from viewport coords to SVG-local coords
  const lx1 = x1 - parentRect.left;
  const ly1 = y1 - parentRect.top;
  const lx2 = x2 - parentRect.left;
  const ly2 = y2 - parentRect.top;

  const bulge = Math.min(Math.abs(ly2 - ly1) * 0.4 + 48, 130);
  const d = `M ${lx1} ${ly1} C ${lx1 + bulge} ${ly1}, ${lx2 - bulge} ${ly2}, ${lx2} ${ly2}`;

  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", d);
  path.setAttribute("stroke", color);
  path.setAttribute("stroke-width", String(strokeWidth));
  path.setAttribute("fill", "none");
  path.setAttribute("stroke-dasharray", dashed ? "3 5" : "none");
  path.setAttribute("opacity", String(opacity));
  path.setAttribute("stroke-linecap", "round");
  svg.appendChild(path);

  // Small open-circle terminals — sit in the gap between text and curve
  for (const [cx, cy] of [[lx1, ly1], [lx2, ly2]] as [number, number][]) {
    const c = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    c.setAttribute("cx", String(cx));
    c.setAttribute("cy", String(cy));
    c.setAttribute("r", "3");
    c.setAttribute("fill", "none");
    c.setAttribute("stroke", color);
    c.setAttribute("stroke-width", "1.5");
    c.setAttribute("opacity", String(opacity));
    svg.appendChild(c);
  }
}

export function ConnectionsOverlay({
  editor,
  ydoc,
  activeConnectionId,
  showAll = false,
  pendingFromAbs,
}: {
  editor: Editor;
  ydoc: Y.Doc;
  activeConnectionId: string | null;
  showAll?: boolean;
  pendingFromAbs?: number | null;
}) {
  const svgRef = useRef<SVGSVGElement>(null);
  const mouseRef = useRef<{ x: number; y: number } | null>(null);
  const rafRef = useRef<number | null>(null);

  // Resolve a fragment's absolute position using the y-prosemirror mapping
  const resolveFragPos = useCallback((frag: any, fallbackKey: "fromAbs" | "toAbs"): number | null => {
    // Prefer stored absolute position — it's always up to date for the local session
    const abs = frag[fallbackKey];
    if (typeof abs === "number" && abs > 0) return abs;

    // Fall back to resolving relative position
    try {
      const relJson = frag.fromRel ?? frag.from;
      const type = ydoc.getXmlFragment("default");
      let mapping: any = null;
      for (const plugin of editor.state.plugins) {
        const s = plugin.getState(editor.state);
        if (s?.binding?.mapping) { mapping = s.binding.mapping; break; }
      }
      if (!mapping) return null;
      const rel = Y.createRelativePositionFromJSON(fallbackKey === "fromAbs" ? (frag.fromRel ?? frag.from) : (frag.toRel ?? frag.to));
      const resolved = relativePositionToAbsolutePosition(ydoc, type, rel, mapping);
      return typeof resolved === "number" ? resolved : null;
    } catch {
      return null;
    }
  }, [editor, ydoc]);

  const draw = useCallback(() => {
    const svg = svgRef.current;
    if (!svg || !editor?.view?.dom) return;

    while (svg.firstChild) svg.removeChild(svg.firstChild);

    const parentRect = svg.getBoundingClientRect();
    const connectionsMap = ydoc.getMap<Y.Map<any>>("connections");

    // ── Draw saved connections via coordsAtPos (no DOM span dependency) ───────
    connectionsMap.forEach((connMap, connectionId) => {
      const isActive = showAll || connectionId === activeConnectionId;
      // If a specific connection is active, only draw that one (unless showAll)
      if (!showAll && activeConnectionId !== null && !isActive) return;
      // If nothing selected and not showAll, draw nothing
      if (!showAll && activeConnectionId === null) return;

      const color = connMap.get("color") || DEFAULT_COLOR;
      const fragments: any[] = connMap.get("fragments")?.toArray() ?? [];
      if (fragments.length < 2) return;

      // Get coords for each fragment — source anchors at right edge, target at left edge
      const points: { x: number; y: number }[] = [];
      for (let fi = 0; fi < fragments.length; fi++) {
        const frag = fragments[fi]!;
        const absFrom = resolveFragPos(frag, "fromAbs");
        if (absFrom === null) continue;
        // First fragment exits right; subsequent fragments enter from left
        const side = fi === 0 ? "right" : "left";
        const coords = coordsForPos(editor, absFrom, side);
        if (coords) points.push(coords);
      }

      for (let i = 0; i < points.length - 1; i++) {
        const p1 = points[i]!;
        const p2 = points[i + 1]!;
        appendCurve(
          svg, parentRect,
          p1.x, p1.y, p2.x, p2.y,
          color,
          isActive ? 2 : 1.5,
          isActive ? 0.75 : 0.25,
          true
        );
      }
    });

    // ── Rubber-band: pending connection follows mouse ───────────────────────
    if (pendingFromAbs != null) {
      const fromCoords = coordsForPos(editor, pendingFromAbs, "right");
      const mouse = mouseRef.current;
      if (fromCoords && mouse) {
        appendCurve(
          svg, parentRect,
          fromCoords.x, fromCoords.y,
          mouse.x, mouse.y,
          DEFAULT_COLOR, 2, 0.7, true
        );
      }
    }
  }, [editor, ydoc, activeConnectionId, showAll, pendingFromAbs, resolveFragPos]);

  // Subscribe to Yjs changes, scroll, and resize — NOT editor transactions.
  // Connection lines don't move while typing within a line; they only need to
  // redraw when the user scrolls, the window resizes, or connection data changes.
  useEffect(() => {
    if (!editor?.view) return;

    const schedule = () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => { rafRef.current = null; draw(); });
    };

    const observer = new ResizeObserver(schedule);
    observer.observe(editor.view.dom);
    window.addEventListener("scroll", schedule, { passive: true, capture: true });
    ydoc.getMap("connections").observeDeep(schedule);
    // Redraw when the active connection or showAll changes (captured in draw via closure deps)
    // and when the document layout changes (resize). Typing within the same block doesn't
    // move connection anchors, so we skip per-transaction redraws.
    schedule();

    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", schedule, true);
      ydoc.getMap("connections").unobserveDeep(schedule);
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, [editor, ydoc, draw]);

  // Responsive rubber-band: track mouse and redraw every frame while pending
  useEffect(() => {
    if (pendingFromAbs == null) {
      mouseRef.current = null;
      return;
    }
    const onMove = (e: MouseEvent) => {
      mouseRef.current = { x: e.clientX, y: e.clientY };
      // Always cancel + reschedule so the line tracks the cursor responsively
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => { rafRef.current = null; draw(); });
    };
    window.addEventListener("mousemove", onMove);
    return () => window.removeEventListener("mousemove", onMove);
  }, [pendingFromAbs, draw]);

  return (
    <svg
      ref={svgRef}
      aria-hidden="true"
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        height: "100%",
        pointerEvents: "none",
        overflow: "visible",
        zIndex: 10,
      }}
    />
  );
}
