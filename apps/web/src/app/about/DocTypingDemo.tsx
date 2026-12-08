"use client";

import React, { useEffect, useRef, useState } from "react";
import { Bot, Pencil, Bold, Italic, Underline, Strikethrough, Link2, AlignLeft, AlignCenter, List, ListOrdered, Quote, Code2, Table2, ImagePlus, Undo2, Redo2, ChevronDown } from "lucide-react";

// Table rows gemini types — stored as plain text, rendered as table cells
const TABLE_ROWS = [
  "| Feature | Priority | Effort | Ship date |",
  "| Auth redesign | P0 | 3 weeks | Jun 30 |",
  "| Notification overhaul | P1 | 2 weeks | Jul 14 |",
  "| API rate limiting | P1 | 1 week | Jul 7 |",
  "| Mobile offline mode | P2 | 5 weeks | Aug 18 |",
];
const TABLE_TEXT = TABLE_ROWS.join("\n");

// char index at which row 1 (first data row) is fully typed
const ROW1_DONE = TABLE_ROWS[0]!.length + 1 + TABLE_ROWS[1]!.length;

const ACTORS = [
  {
    id: "human",
    name: "Ashwin",
    type: "human" as const,
    kind: "heading" as const,
    color: "#6366f1",
    avatar: "A",
    text: "Q3 Engineering Priorities: Scope & Trade-offs",
  },
  {
    id: "claude",
    name: "claude-opus",
    type: "agent" as const,
    kind: "paragraph" as const,
    color: "#a855f7",
    avatar: "C",
    text: "The auth redesign should be P0. Three of our top five support tickets this quarter trace back to session handling bugs. Fixing it unblocks the enterprise rollout and removes a whole class of incidents before they compound.",
  },
  {
    id: "gpt4o",
    name: "gpt-4o",
    type: "agent" as const,
    kind: "bullets" as const,
    color: "#f59e0b",
    avatar: "G",
    text: "• Freeze scope on auth to login + token refresh only, defer SSO to Q4\n• Run notification overhaul in parallel with a separate pod\n• Rate limiting can ship as a feature flag with no customer-facing change needed",
  },
  {
    id: "gemini",
    name: "gemini-pro",
    type: "agent" as const,
    kind: "table" as const,
    color: "#10b981",
    avatar: "Gm",
    text: TABLE_TEXT,
  },
];

const CHAR_MS_HUMAN = 42;
const CHAR_MS_AGENT = 18;
const HOLD_AFTER    = 2600;
const FADE_MS       = 700;
const GPT_COMMENT   = "Agreed. P0 given the enterprise blocker.";

type Phase = "idle" | "typing" | "done";
interface LineSt { chars: number; phase: Phase; }
const INIT = (): LineSt[] => ACTORS.map(() => ({ chars: 0, phase: "idle" as Phase }));

const CaretBubble = React.memo(function CaretBubble({ name, color }: { name: string; color: string }) {
  return <span className="docCaretBubble" style={{ background: color }}>{name}</span>;
});

function BulletLines({ text, color, isTyping, name }: { text: string; color: string; isTyping: boolean; name: string }) {
  const lines = text.split("\n");
  return (
    <ul className="docBulletList">
      {lines.map((line, i) => {
        const bullet = line.replace(/^•\s*/, "");
        if (!bullet && !line) return null;
        const isLast = i === lines.length - 1;
        return (
          <li key={i} className="docBulletItem">
            {bullet}
            {isTyping && isLast && (
              <span className="docCaret" style={{ "--caret-color": color } as React.CSSProperties}>
                <CaretBubble name={name} color={color} />
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function TableRenderer({
  text, color, isTyping, name, commentVisible,
}: {
  text: string; color: string; isTyping: boolean; name: string; commentVisible: boolean;
}) {
  const lines = text.split("\n").filter(l => l.trim().length > 0);
  if (lines.length === 0) return null;

  const parseRow = (line: string) =>
    line.split("|").map(c => c.trim()).filter((_, i, arr) => i > 0 && i < arr.length - 1);

  const headerRow = parseRow(lines[0] ?? "");
  const bodyRows  = lines.slice(1);
  const isLastRow = (ri: number) => isTyping && ri === bodyRows.length - 1;
  const gptColor  = "#f59e0b";

  return (
    <div className="docTableWrap" style={{ borderLeftColor: color }}>
      <table className="docTable">
        <thead>
          <tr>
            {headerRow.map((cell, ci) => (
              <th key={ci} className="docTh" style={{ color }}>
                {cell}
                {isTyping && lines.length === 1 && ci === headerRow.length - 1 && (
                  <span className="docCaret" style={{ "--caret-color": color } as React.CSSProperties}>
                    <CaretBubble name={name} color={color} />
                  </span>
                )}
              </th>
            ))}
          </tr>
        </thead>
        {bodyRows.length > 0 && (
          <tbody>
            {bodyRows.map((row, ri) => {
              const cells = parseRow(row);
              const lastRow = isLastRow(ri);
              const isFirstDataRow = ri === 0 && cells.length === headerRow.length;

              const rowEl = (
                <tr
                  key={ri}
                  className={lastRow ? "docTrActive" : ""}
                  style={lastRow ? { "--tr-color": color } as React.CSSProperties : {}}
                >
                  {cells.map((cell, ci) => {
                    const isLastCell = ci === cells.length - 1;
                    const isCommentTarget = isFirstDataRow && ci === 1;
                    return (
                      <td
                        key={ci}
                        className={`docTd${isCommentTarget && commentVisible ? " docTdHighlight" : ""}`}
                      >
                        <span className="docTdContent">
                          {cell}
                          {lastRow && isLastCell && (
                            <span className="docCaret" style={{ "--caret-color": color } as React.CSSProperties}>
                              <CaretBubble name={name} color={color} />
                            </span>
                          )}
                        </span>
                        {isCommentTarget && commentVisible && (
                          <span className="docCellCommentWrap">
                            <span className="docCellCommentDot" style={{ background: gptColor }} />
                            <span className="docCellCommentPopover" style={{ "--comment-color": gptColor } as React.CSSProperties}>
                              <span className="docInlineCommentAuthor" style={{ color: gptColor }}>gpt-4o</span>
                              <span className="docInlineCommentText">{GPT_COMMENT}</span>
                            </span>
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );

              return rowEl;
            })}
          </tbody>
        )}
      </table>
    </div>
  );
}

export function DocTypingDemo() {
  const [lines, setLines]        = useState<LineSt[]>(INIT());
  const [fading, setFading]      = useState(false);
  const [commentVisible, setCommentVisible] = useState(false);
  const tids    = useRef<ReturnType<typeof setTimeout>[]>([]);
  const loopRef = useRef<() => void>(() => {});
  const bodyRef = useRef<HTMLDivElement>(null);
  const commentTriggered = useRef(false);

  function T(fn: () => void, ms: number) {
    const id = setTimeout(fn, ms);
    tids.current.push(id);
  }
  function clearAll() { tids.current.forEach(clearTimeout); tids.current = []; }

  function scrollToBottom() {
    const el = bodyRef.current;
    if (!el) return;
    requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
  }

  function typeActor(idx: number, msPerChar: number, onDone: () => void) {
    const total = ACTORS[idx]!.text.length;
    setLines(prev => prev.map((l, i) => i === idx ? { chars: 0, phase: "typing" } : l));
    scrollToBottom();
    let i = 0;
    function step() {
      i++;
      setLines(prev => prev.map((l, li) => li === idx ? { ...l, chars: i } : l));
      scrollToBottom();

      // Trigger gpt-4o comment shortly after gemini finishes row 1
      if (idx === 3 && i >= ROW1_DONE && !commentTriggered.current) {
        commentTriggered.current = true;
        T(() => setCommentVisible(true), 320);
      }

      if (i < total) T(step, msPerChar);
      else {
        setLines(prev => prev.map((l, li) => li === idx ? { ...l, phase: "done" } : l));
        onDone();
      }
    }
    T(step, msPerChar);
  }

  function loop() {
    clearAll();
    setFading(false);
    setCommentVisible(false);
    commentTriggered.current = false;
    setLines(INIT());

    // Ashwin (heading) + claude-opus (paragraph) start simultaneously
    typeActor(0, CHAR_MS_HUMAN, () => {});
    typeActor(1, CHAR_MS_AGENT, () => {
      T(() => typeActor(2, CHAR_MS_AGENT, () => {
        T(() => typeActor(3, CHAR_MS_AGENT - 4, () => {
          T(() => setFading(true), HOLD_AFTER);
          T(() => loopRef.current(), HOLD_AFTER + FADE_MS);
        }), 300);
      }), 280);
    });
  }

  loopRef.current = loop;

  useEffect(() => {
    const id = setTimeout(() => loopRef.current(), 500);
    return () => { clearTimeout(id); clearAll(); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const activeCount = lines.filter(l => l.phase !== "idle").length;

  return (
    <div className={`docDemo${fading ? " docDemoFading" : ""}`}>

      {/* ── Toolbar ── */}
      <div className="docToolbar">
        <div className="docToolbarLeft">
          {/* History */}
          <span className="docToolbarBtn docToolbarBtnIcon" title="Undo"><Undo2 size={12} /></span>
          <span className="docToolbarBtn docToolbarBtnIcon" title="Redo"><Redo2 size={12} /></span>
          <span className="docToolbarDivider docToolbarOptional" />
          {/* Block type */}
          <span className="docToolbarBtn docToolbarBtnText" title="Block type">Paragraph <ChevronDown size={9} /></span>
          <span className="docToolbarDivider docToolbarOptional" />
          {/* Text format */}
          <span className="docToolbarBtn docToolbarBtnIcon docToolbarBtnActive" title="Bold"><Bold size={12} /></span>
          <span className="docToolbarBtn docToolbarBtnIcon" title="Italic"><Italic size={12} /></span>
          <span className="docToolbarBtn docToolbarBtnIcon" title="Underline"><Underline size={12} /></span>
          <span className="docToolbarBtn docToolbarBtnIcon docToolbarOptional" title="Strikethrough"><Strikethrough size={12} /></span>
          <span className="docToolbarBtn docToolbarBtnIcon docToolbarOptional" title="Link"><Link2 size={12} /></span>
          <span className="docToolbarBtn docToolbarBtnIcon docToolbarOptional" title="Inline code"><Code2 size={12} /></span>
          <span className="docToolbarDivider docToolbarOptional" />
          {/* Alignment */}
          <span className="docToolbarBtn docToolbarBtnIcon docToolbarBtnActive docToolbarOptional" title="Align left"><AlignLeft size={12} /></span>
          <span className="docToolbarBtn docToolbarBtnIcon docToolbarOptional" title="Align center"><AlignCenter size={12} /></span>
          <span className="docToolbarDivider docToolbarOptional" />
          {/* Lists & blocks */}
          <span className="docToolbarBtn docToolbarBtnIcon" title="Bullet list"><List size={12} /></span>
          <span className="docToolbarBtn docToolbarBtnIcon" title="Ordered list"><ListOrdered size={12} /></span>
          <span className="docToolbarBtn docToolbarBtnIcon docToolbarOptional" title="Quote"><Quote size={12} /></span>
          <span className="docToolbarDivider docToolbarOptional" />
          {/* Insert */}
          <span className="docToolbarBtn docToolbarBtnIcon docToolbarOptional" title="Insert table"><Table2 size={12} /></span>
          <span className="docToolbarBtn docToolbarBtnIcon docToolbarOptional" title="Insert image"><ImagePlus size={12} /></span>
        </div>
        <div className="docPresenceRow">
          {ACTORS.map((a, i) =>
            lines[i]?.phase !== "idle" ? (
              <span
                key={a.id}
                className="docPresenceAvatar"
                title={a.name}
                style={{
                  background: a.type === "agent" ? `${a.color}22` : a.color,
                  color: a.type === "agent" ? a.color : "#fff",
                  border: a.type === "agent" ? `1.5px dashed ${a.color}` : "none",
                }}
              >
                {a.avatar}
              </span>
            ) : null
          )}
          {activeCount > 0 && (
            <span className="docPresenceCount">{activeCount} editing</span>
          )}
        </div>
      </div>

      {/* ── Document ── */}
      <div className="docBodyWrap">
        <div className="docBody" ref={bodyRef}>
          <div className="docPage">
            <h1 className="docTitle">Engineering Planning — Q3 2025</h1>
            <p className="docMeta">
              Last edited just now ·{" "}
              {ACTORS.filter((_, i) => lines[i]?.phase !== "idle").map(a => a.name).join(", ") || "—"}
            </p>

            <div className="docContent">
              {ACTORS.map((actor, i) => {
                const line = lines[i]!;
                if (line.phase === "idle") return null;
                const isTyping = line.phase === "typing";
                const visibleText = actor.text.slice(0, line.chars);

                return (
                  <div
                    key={actor.id}
                    className={`docParagraph${isTyping ? " docParagraphActive" : ""}`}
                    style={{ "--para-color": actor.color } as React.CSSProperties}
                  >
                    <span
                      className="docAuthorTag"
                      style={{ color: actor.color, background: `${actor.color}14`, borderColor: `${actor.color}30` }}
                    >
                      {actor.type === "agent"
                        ? <Bot size={11} style={{ display: "inline", verticalAlign: "middle", marginRight: 3 }} />
                        : <Pencil size={11} style={{ display: "inline", verticalAlign: "middle", marginRight: 3 }} />}
                      {actor.name}
                    </span>

                    {actor.kind === "heading" && (
                      <h2 className="docH2">
                        {visibleText}
                        {isTyping && (
                          <span className="docCaret" style={{ "--caret-color": actor.color } as React.CSSProperties}>
                            <CaretBubble name={actor.name} color={actor.color} />
                          </span>
                        )}
                      </h2>
                    )}

                    {actor.kind === "paragraph" && (
                      <span className="docParaText">
                        {visibleText}
                        {isTyping && (
                          <span className="docCaret" style={{ "--caret-color": actor.color } as React.CSSProperties}>
                            <CaretBubble name={actor.name} color={actor.color} />
                          </span>
                        )}
                      </span>
                    )}

                    {actor.kind === "bullets" && (
                      <BulletLines
                        text={visibleText}
                        color={actor.color}
                        isTyping={isTyping}
                        name={actor.name}
                      />
                    )}

                    {actor.kind === "table" && (
                      <TableRenderer
                        text={visibleText}
                        color={actor.color}
                        isTyping={isTyping}
                        name={actor.name}
                        commentVisible={commentVisible}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* ── Status bar ── */}
      <div className="docStatusBar">
        <span className="docStatusDot" />
        <span>Synced · {activeCount} active · via MCP</span>
        <span className="docStatusRight">Rich Text</span>
      </div>
    </div>
  );
}
