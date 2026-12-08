"use client";

import React, { useEffect, useRef, useState } from "react";

// ── Data ───────────────────────────────────────────────────────────────────

const ACTORS = [
  {
    id: "human",
    name: "Ashwin",
    type: "human" as const,
    color: "#6366f1",
    avatar: "A",
    text: "The API should support batch operations to cut round-trips.",
  },
  {
    id: "claude",
    name: "claude-opus",
    type: "agent" as const,
    color: "#a855f7",
    avatar: "C",
    text: "Agreed. Cursor-based pagination scales much better here.",
  },
  {
    id: "gpt4o",
    name: "gpt-4o",
    type: "agent" as const,
    color: "#f59e0b",
    avatar: "G",
    text: "Batch size limits should also be configurable per tenant.",
  },
  {
    id: "gemini",
    name: "gemini-pro",
    type: "agent" as const,
    color: "#10b981",
    avatar: "Gm",
    text: "We should document the retry contract in the OpenAPI spec too.",
  },
];

// ── Timing ─────────────────────────────────────────────────────────────────

const CHAR_MS_HUMAN = 44;
const CHAR_MS_AGENT = 30;
// Human + claude-opus start together at t=0
// gpt-4o joins after claude-opus finishes
// gemini joins after gpt-4o finishes
const HOLD_AFTER    = 2400; // ms to hold after all done
const FADE_MS       = 650;  // css fade duration

// ── Types ──────────────────────────────────────────────────────────────────

type Phase = "idle" | "typing" | "done";
interface LineSt { chars: number; phase: Phase; }

const INIT = (): LineSt[] => ACTORS.map(() => ({ chars: 0, phase: "idle" as Phase }));

// ── Stable caret bubble — memoised so bubblePop doesn't re-fire on every char ──

const CaretBubble = React.memo(function CaretBubble({
  name, type, color,
}: { name: string; type: "human" | "agent"; color: string }) {
  return (
    <span className="mcpCaretBubble" style={{ background: color }}>
      {type === "agent" ? "🤖 " : "👤 "}
      {name}
    </span>
  );
});

// ── Component ──────────────────────────────────────────────────────────────

export function MCPTypingDemo() {
  const [lines, setLines]   = useState<LineSt[]>(INIT());
  const [fading, setFading] = useState(false);
  const tids    = useRef<ReturnType<typeof setTimeout>[]>([]);
  const loopRef = useRef<() => void>(() => {});

  function T(fn: () => void, ms: number) {
    const id = setTimeout(fn, ms);
    tids.current.push(id);
  }

  function clearAll() {
    tids.current.forEach(clearTimeout);
    tids.current = [];
  }

  function typeActor(idx: number, msPerChar: number, onDone: () => void) {
    const total = ACTORS[idx]!.text.length;
    // Mark as typing, reset chars
    setLines(prev => prev.map((l, i) => i === idx ? { chars: 0, phase: "typing" } : l));
    let i = 0;
    function step() {
      i++;
      setLines(prev => prev.map((l, li) => li === idx ? { ...l, chars: i } : l));
      if (i < total) {
        T(step, msPerChar);
      } else {
        setLines(prev => prev.map((l, li) => li === idx ? { ...l, phase: "done" } : l));
        onDone();
      }
    }
    T(step, msPerChar);
  }

  function loop() {
    clearAll();
    setFading(false);
    setLines(INIT());

    // Human (0) and claude-opus (1) start together
    typeActor(0, CHAR_MS_HUMAN, () => {});
    typeActor(1, CHAR_MS_AGENT, () => {
      // gpt-4o (2) joins after claude-opus finishes
      T(() => typeActor(2, CHAR_MS_AGENT, () => {
        // gemini (3) joins after gpt-4o finishes
        T(() => typeActor(3, CHAR_MS_AGENT + 4, () => {
          T(() => setFading(true), HOLD_AFTER);
          T(() => loopRef.current(), HOLD_AFTER + FADE_MS);
        }), 300);
      }), 280);
    });
  }

  loopRef.current = loop;

  useEffect(() => {
    const id = setTimeout(() => loopRef.current(), 700);
    return () => {
      clearTimeout(id);
      clearAll();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className={`mcpDemo${fading ? " mcpFading" : ""}`}>
      {/* ── Mini editor chrome ── */}
      <div className="mcpHeader">
        <div className="mcpTrafficLights">
          <span className="mcpTL" style={{ background: "#ff5f57" }} />
          <span className="mcpTL" style={{ background: "#febc2e" }} />
          <span className="mcpTL" style={{ background: "#28c840" }} />
        </div>
        <span className="mcpFilename">api-design.md</span>
        <div className="mcpPresenceRow">
          {ACTORS.map((a, i) =>
            lines[i]?.phase !== "idle" ? (
              <span
                key={a.id}
                className="mcpPresenceAvatar"
                title={a.name}
                style={{
                  background: a.type === "agent" ? `${a.color}28` : a.color,
                  color: a.type === "agent" ? a.color : "#fff",
                  border: a.type === "agent" ? `1.5px dashed ${a.color}` : "none",
                }}
              >
                {a.avatar}
              </span>
            ) : null
          )}
        </div>
      </div>

      {/* ── Join notifications ── */}
      <div className="mcpJoinBar">
        {ACTORS.map((a, i) =>
          lines[i]?.phase !== "idle" ? (
            <span key={a.id} className="mcpJoinPill" style={{ color: a.color, borderColor: `${a.color}44`, background: `${a.color}12` }}>
              {a.type === "agent" ? "🤖" : "👤"} {a.name} joined
            </span>
          ) : null
        )}
      </div>

      {/* ── Document body ── */}
      <div className="mcpBody">
        {ACTORS.map((actor, i) => {
          const line = lines[i]!;
          if (line.phase === "idle") return null;
          const isTyping = line.phase === "typing";
          return (
            <div
              key={actor.id}
              className={`mcpLine${isTyping ? " mcpLineActive" : ""}`}
              style={{ "--lc": actor.color } as React.CSSProperties}
            >
              <span
                className="mcpActorTag"
                style={{ color: actor.color, borderColor: `${actor.color}33`, background: `${actor.color}12` }}
              >
                {actor.type === "agent" ? "🤖" : "👤"} {actor.name}
              </span>
              <span className="mcpLineText">
                {actor.text.slice(0, line.chars)}
                {isTyping && (
                  <span className="mcpCaret" style={{ "--caret-color": actor.color } as React.CSSProperties}>
                    <CaretBubble name={actor.name} type={actor.type} color={actor.color} />
                  </span>
                )}
              </span>
            </div>
          );
        })}
      </div>

      {/* ── Footer status bar ── */}
      <div className="mcpFooter">
        <span className="mcpFooterDot" />
        <span>{lines.filter(l => l.phase !== "idle").length} participant{lines.filter(l => l.phase !== "idle").length !== 1 ? "s" : ""} · live via MCP</span>
      </div>
    </div>
  );
}
