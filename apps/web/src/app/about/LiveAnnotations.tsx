"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

// ── Types ──────────────────────────────────────────────────────────────────

type ActualPlacement = "below" | "above" | "right" | "left";

interface Annotator {
  name: string;
  type: "human" | "agent";
  avatar: string;
  color: string;
  model?: string;
}

interface Annotation {
  targetId: string;
  actor: Annotator;
  comment: string;
  placement?: "below" | "above" | "right";
}

interface ComputedPos {
  top: number;
  left: number;
  actualPlacement: ActualPlacement;
}

interface ActiveAnnotation {
  annotation: Annotation;
  pos: ComputedPos;
  phase: "in" | "visible" | "out";
  id: number;
}

// ── Actors ─────────────────────────────────────────────────────────────────

const ACTORS = {
  claude: { name: "claude-opus", type: "agent", avatar: "C", color: "#a855f7", model: "Opus 4" },
  gpt4o:  { name: "gpt-4o",      type: "agent", avatar: "G", color: "#f59e0b", model: "GPT-4o" },
  ibot:   { name: "infra-bot",   type: "agent", avatar: "I", color: "#ef4444", model: "internal" },
  sarah:  { name: "Sarah K.",    type: "human", avatar: "S", color: "#3b82f6" },
  bob:    { name: "Bob T.",      type: "human", avatar: "B", color: "#10b981" },
} satisfies Record<string, Annotator>;

// ── All annotations — ordered by preference, first visible one wins ─────────
// hero-main-title  → landing page h1 (always first if on landing page)
// hero-gradient    → about page "AI-native era" span (first if on about page)
// Everything else  → only shown when scrolled into view

const ALL: Annotation[] = [
  // ── Hero (landing page) ──
  {
    targetId: "hero-main-title",
    actor: ACTORS.claude,
    comment: "This is the AI-native era. The proof is literally below you. Scroll. I'll wait.",
    placement: "right",
  },
  // ── Hero (about page) ──
  {
    targetId: "hero-gradient",
    actor: ACTORS.claude,
    comment: "Bold claim. I helped write it though, so I'll allow it.",
    placement: "right",
  },
  {
    targetId: "hero-title",
    actor: ACTORS.gpt4o,
    comment: "I've read 'Built for the' 47 times now. The next two words carry all the weight.",
    placement: "below",
  },
  {
    targetId: "hero-subtitle",
    actor: ACTORS.sarah,
    comment: "We should A/B test 'perfectly in sync' vs 'never out of sync'. Marketing instinct.",
    placement: "below",
  },
  // ── Capabilities (only appear when scrolled into view) ──
  {
    targetId: "cap-agent-relay",
    actor: ACTORS.gpt4o,
    comment: "I drafted §2, claude reviewed it, infra-bot revised it. Nobody opened a chat window. This is fine.",
    placement: "right",
  },
  {
    targetId: "cap-crdt",
    actor: ACTORS.claude,
    comment: "CRDT stands for Conflict-free Replicated Data Type. You're welcome, Ashwin.",
    placement: "right",
  },
  {
    targetId: "cap-mcp",
    actor: ACTORS.ibot,
    comment: "First-class collaborator. I have a badge and everything. It says 'infra-bot'.",
    placement: "right",
  },
  {
    targetId: "cap-comments",
    actor: ACTORS.gpt4o,
    comment: "Meta: I am currently commenting on a section about commenting. This is fine.",
    placement: "right",
  },
  {
    targetId: "cap-proposals",
    actor: ACTORS.sarah,
    comment: "I've accepted 12 of claude's proposals this week. My finger is getting tired.",
    placement: "right",
  },
  {
    targetId: "cap-dual-view",
    actor: ACTORS.bob,
    comment: "I only use Rich Text. Markdown gives me mild anxiety. Please don't tell the engineers.",
    placement: "right",
  },
  {
    targetId: "cap-security",
    actor: ACTORS.ibot,
    comment: "I flagged this for a security audit. Then approved it. Then flagged it again. Standard.",
    placement: "right",
  },
  {
    targetId: "acl-title",
    actor: ACTORS.claude,
    comment: "I have 'propose' access here. I am proposing that I get 'edit' access. Please advise.",
    placement: "below",
  },
];

// ── Helpers ────────────────────────────────────────────────────────────────

let UID = 0;


function computePos(rect: DOMRect, hint: "below" | "above" | "right" | undefined): ComputedPos {
  const vw      = window.innerWidth;
  const scrollY = window.scrollY;
  const BUBBLE_W = 300;
  const BUBBLE_H = 140;
  const GAP      = 12;
  const MARGIN   = 16;
  const NAV_H    = 72;

  let placement: ActualPlacement = hint ?? "below";

  const roomRight = vw - rect.right - GAP - MARGIN >= BUBBLE_W;
  const roomLeft  = rect.left - GAP - MARGIN >= BUBBLE_W;

  if (placement === "right") {
    if (!roomRight && roomLeft) placement = "left";
    else if (!roomRight && !roomLeft) placement = "below";
  }
  if (placement === "below" && rect.bottom + GAP + BUBBLE_H > window.innerHeight) {
    placement = "above";
  }

  // All top values use document-relative coords (rect is viewport-relative, so add scrollY).
  // The bubble is portaled to document.body with position:absolute, so these coords anchor
  // it to the element's position in the document — it stays put as the user scrolls.
  let top = 0, left = 0;

  if (placement === "below") {
    top  = rect.bottom + scrollY + GAP;
    left = Math.max(MARGIN, Math.min(vw - BUBBLE_W - MARGIN, rect.left + rect.width / 2 - BUBBLE_W / 2));
  } else if (placement === "above") {
    top  = Math.max(scrollY + NAV_H, rect.top + scrollY - BUBBLE_H - GAP);
    left = Math.max(MARGIN, Math.min(vw - BUBBLE_W - MARGIN, rect.left + rect.width / 2 - BUBBLE_W / 2));
  } else if (placement === "right") {
    left = Math.min(vw - BUBBLE_W - MARGIN, rect.right + GAP);
    top  = Math.max(scrollY + NAV_H, rect.top + scrollY + rect.height / 2 - BUBBLE_H / 2);
  } else {
    left = Math.max(MARGIN, rect.left - GAP - BUBBLE_W);
    top  = Math.max(scrollY + NAV_H, rect.top + scrollY + rect.height / 2 - BUBBLE_H / 2);
  }

  return { top, left, actualPlacement: placement };
}

// ── Timing ─────────────────────────────────────────────────────────────────

const SWEEP_MS   = 1150;  // marker sweep duration
const VISIBLE_MS = 5500;  // how long bubble stays visible
const FADE_MS    = 800;   // bubble fade-out duration
const GAP_MS     = 200;   // gap between end of one and start of next
const RETRY_MS   = 600;   // poll interval when nothing is in view

// ── Component ──────────────────────────────────────────────────────────────

export function LiveAnnotations({ excludeTargetIds = [] }: { excludeTargetIds?: string[] } = {}) {
  const annotations = React.useMemo(
    () => ALL.filter((annotation) => !excludeTargetIds.includes(annotation.targetId)),
    [excludeTargetIds],
  );
  const [active, setActive]   = useState<ActiveAnnotation | null>(null);
  const timerRef              = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastIdRef             = useRef<string>("");
  const openedRef             = useRef(false);
  const visibleIdsRef         = useRef<Set<string>>(new Set());
  const shownRef              = useRef<Set<string>>(new Set()); // track which we've shown this cycle
  const bubbleRef             = useRef<HTMLDivElement | null>(null);

  // Track which annotatable elements are in the viewport
  useEffect(() => {
    const els = document.querySelectorAll("[data-annotate-id]");
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          const id = (e.target as HTMLElement).dataset.annotateId!;
          if (e.isIntersecting) visibleIdsRef.current.add(id);
          else visibleIdsRef.current.delete(id);
        });
      },
      { threshold: 0.25 }
    );
    els.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, []);

  // No scroll handler needed: bubble uses position:absolute in a document.body portal
  // with document-relative coordinates, so it naturally stays anchored to its target element.

  const clear = () => { if (timerRef.current) clearTimeout(timerRef.current); };

  const show = useCallback((ann: Annotation, onDone: () => void) => {
    const el = document.querySelector(`[data-annotate-id="${ann.targetId}"]`);
    if (!el) { onDone(); return; }

    const rect = el.getBoundingClientRect();
    const pos  = computePos(rect, ann.placement);
    const id   = ++UID;
    lastIdRef.current    = ann.targetId;
    el.classList.remove("annotateHighlight", "annotateHighlightFading");
    void (el as HTMLElement).offsetWidth;
    el.classList.add("annotateHighlight");

    setActive({ annotation: ann, pos, phase: "in", id });

    timerRef.current = setTimeout(() => {
      el.classList.remove("annotateHighlight");
      void (el as HTMLElement).offsetWidth;
      el.classList.add("annotateHighlightFading");
      setActive(prev => prev?.id === id ? { ...prev, phase: "visible" } : prev);

      timerRef.current = setTimeout(() => {
        setActive(prev => prev?.id === id ? { ...prev, phase: "out" } : prev);

        timerRef.current = setTimeout(() => {
          el.classList.remove("annotateHighlightFading");
          setActive(null);
          timerRef.current = setTimeout(onDone, GAP_MS);
        }, FADE_MS);
      }, VISIBLE_MS);
    }, SWEEP_MS);
  }, []);

  const runNext = useCallback(() => {
    const visible = visibleIdsRef.current;
    const last    = lastIdRef.current;
    const shown   = shownRef.current;

    // Candidates: in viewport now, not what we just showed, not shown this cycle
    const candidates = annotations.filter(
      (a) => visible.has(a.targetId) && a.targetId !== last && !shown.has(a.targetId)
    );

    if (candidates.length === 0) {
      // If we've shown everything in view, reset the shown set and try again
      // (but keep `last` excluded to avoid immediate repeat)
      const anyInView = annotations.filter((a) => visible.has(a.targetId) && a.targetId !== last);
      if (anyInView.length === 0) {
        // Nothing in view at all — poll until something is
        timerRef.current = setTimeout(runNext, RETRY_MS);
        return;
      }
      // Reset cycle
      shownRef.current = new Set([last]);
      timerRef.current = setTimeout(runNext, GAP_MS);
      return;
    }

    // Pick the first unshown candidate in ALL[] order (deterministic, not random)
    const next   = candidates[0]!;
    shownRef.current.add(next.targetId);
    show(next, runNext);
  }, [annotations, show]);

  useEffect(() => {
    if (openedRef.current) return;
    openedRef.current = true;

    // First annotation: pick whichever hero target is actually on this page
    timerRef.current = setTimeout(() => {
      const opening = annotations.find((annotation) =>
        document.querySelector(`[data-annotate-id="${annotation.targetId}"]`)
      );
      if (!opening) {
        runNext();
        return;
      }

      shownRef.current.add(opening.targetId);
      show(opening, runNext);
    }, 900);

    return clear;
  }, [show, runNext]);

  if (!active) return null;

  const { annotation, pos, phase } = active;
  const { actor, comment } = annotation;
  const { actualPlacement: pl } = pos;

  const isIn  = phase === "in";
  const isOut = phase === "out";

  const bubble = (
    <div
      ref={bubbleRef}
      className={`liveBubble ${pl} ${isOut ? "fadeOut" : isIn ? "fadeIn" : "visible"}`}
      style={{ position: "absolute", top: pos.top, left: pos.left, width: 300 }}
      aria-hidden="true"
    >
      {(pl === "below" || pl === "above") && <div className={`liveBubbleArrow ${pl}`} />}
      {(pl === "right" || pl === "left")  && <div className={`liveBubbleArrow ${pl}`} />}
      <div className="liveBubbleInner">
        <div className="liveBubbleActor">
          <span
            className="liveBubbleAvatar"
            style={{
              background: actor.type === "agent"
                ? `linear-gradient(135deg, ${actor.color}cc, ${actor.color}44)`
                : actor.color,
              border: actor.type === "agent" ? `1.5px dashed ${actor.color}99` : "none",
            }}
          >
            {actor.avatar}
          </span>
          <div className="liveBubbleMeta">
            <span className="liveBubbleName" style={{ color: actor.color }}>{actor.name}</span>
            <span className="liveBubbleType">
              {actor.type === "agent" ? `🤖 ${actor.model}` : "👤 Human"}
            </span>
          </div>
          <span className="liveBubbleLive">live</span>
        </div>
        <p className="liveBubbleComment">{comment}</p>
      </div>
    </div>
  );

  // Portal to document.body — bypasses any ancestor CSS (transform, filter,
  // backdrop-filter, will-change) that would create a new containing block
  // and make position:fixed scroll with the page instead of sticking to viewport.
  return typeof document !== "undefined"
    ? createPortal(bubble, document.body)
    : null;
}
