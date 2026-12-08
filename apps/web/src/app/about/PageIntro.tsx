"use client";

import React, { useEffect, useRef, useState } from "react";

// ── Toolbar items that mirror the actual editor ──────────────────────────────
const TB: Array<{ label: string; icon: string }> = [
  { label: "Bold",        icon: "B"  },
  { label: "Italic",      icon: "I"  },
  { label: "Strike",      icon: "S"  },
  { label: "div",         icon: "|"  },
  { label: "Heading 1",   icon: "H1" },
  { label: "Heading 2",   icon: "H2" },
  { label: "Heading 3",   icon: "H3" },
  { label: "div",         icon: "|"  },
  { label: "Bullet list", icon: "≡"  },
  { label: "Ordered",     icon: "⋮"  },
  { label: "Blockquote",  icon: "❝"  },
  { label: "Code",        icon: "<>" },
  { label: "div",         icon: "|"  },
  { label: "Link",        icon: "⛓"  },
  { label: "Image",       icon: "🖼" },
];

const PRESENCE = [
  { avatar: "A", color: "#6366f1", name: "Ashwin" },
  { avatar: "C", color: "#a855f7", name: "claude-opus" },
  { avatar: "G", color: "#f59e0b", name: "gpt-4o" },
];

const LINES = [
  { text: "The API should support batch operations to cut round-trips.", actor: null },
  { text: "Agreed. Cursor-based pagination scales much better here.",   actor: { color: "#a855f7", name: "claude-opus" } },
  { text: "Batch size limits should also be configurable per tenant.",   actor: { color: "#f59e0b", name: "gpt-4o"     } },
];

type Phase = "enter" | "hold" | "exit" | "done";

export function PageIntro({ onDone }: { onDone: () => void }) {
  const [phase, setPhase]           = useState<Phase>("enter");
  const [linesShown, setLinesShown] = useState(0);
  const tids = useRef<ReturnType<typeof setTimeout>[]>([]);

  function T(fn: () => void, ms: number) {
    const id = setTimeout(fn, ms);
    tids.current.push(id);
    return id;
  }

  useEffect(() => {
    // Lines stagger in
    T(() => setLinesShown(1), 500);
    T(() => setLinesShown(2), 1050);
    T(() => setLinesShown(3), 1600);
    // Fire onDone while window is still visible — page content fades in behind it
    T(() => { setPhase("hold"); onDone(); }, 2200);
    // Then the window starts shrinking/leaving
    T(() => setPhase("exit"), 2700);
    // Unmount after exit animation
    T(() => setPhase("done"), 3700);

    return () => tids.current.forEach(clearTimeout);
  }, [onDone]); // eslint-disable-line react-hooks/exhaustive-deps

  if (phase === "done") return null;

  return (
    <div className={`piOverlay pi-${phase}`} aria-hidden="true">
      <div className="piWindow">

        {/* ── Top bar ── */}
        <div className="piTopBar">
          <div className="piTrafficLights">
            <span className="piTL" style={{ background: "#ff5f57" }} />
            <span className="piTL" style={{ background: "#febc2e" }} />
            <span className="piTL" style={{ background: "#28c840" }} />
          </div>
          <img src="/logo.svg" alt="" width={22} height={22} className="piLogo" />
          <span className="piBrand">Insync</span>
          <span className="piStatus">Saved</span>

          <div className="piPresence">
            {PRESENCE.map((p) => (
              <span
                key={p.avatar}
                className="piAvatar"
                title={p.name}
                style={{ background: p.color }}
              >
                {p.avatar}
              </span>
            ))}
          </div>

          <div className="piTopActions">
            <span className="piActionBtn">Share</span>
            <span className="piActionBtn primary">Publish</span>
          </div>
        </div>

        {/* ── Toolbar ── */}
        <div className="piToolbar">
          {TB.map((t, i) =>
            t.icon === "|" ? (
              <span key={i} className="piToolDivider" />
            ) : (
              <span key={i} className="piToolBtn" title={t.label}>
                {t.icon}
              </span>
            )
          )}
        </div>

        {/* ── Document body ── */}
        <div className="piBody">
          <span className="piBreadcrumb">My Workspace / Collaboration Notes</span>
          <h1 className="piDocTitle">Human-Agent Collaboration Notes</h1>
          <div className="piLines">
            {LINES.map((line, i) =>
              i < linesShown ? (
                <div key={i} className="piLine" style={{ "--li": i } as React.CSSProperties}>
                  {line.actor && (
                    <span
                      className="piLineDot"
                      style={{ background: line.actor.color }}
                      title={line.actor.name}
                    />
                  )}
                  <span className="piLineText">{line.text}</span>
                  {line.actor && (
                    <span
                      className="piLineTag"
                      style={{ color: line.actor.color, borderColor: `${line.actor.color}44` }}
                    >
                      🤖 {line.actor.name}
                    </span>
                  )}
                </div>
              ) : null
            )}
          </div>
        </div>

      </div>
    </div>
  );
}
