import React, { useRef, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Smile, ThumbsUp, ThumbsDown, Heart, Flame, Rocket, Star, Zap, Check, X, Eye, Flag, Lightbulb, Trophy, Award, Target, MessageSquare, Plus, AlertCircle, HelpCircle } from "lucide-react";

export const LUCIDE_EMOJIS = [
  { id: "ThumbsUp", icon: ThumbsUp },
  { id: "ThumbsDown", icon: ThumbsDown },
  { id: "Heart", icon: Heart },
  { id: "Smile", icon: Smile },
  { id: "Flame", icon: Flame },
  { id: "Rocket", icon: Rocket },
  { id: "Star", icon: Star },
  { id: "Zap", icon: Zap },
  { id: "Check", icon: Check },
  { id: "X", icon: X },
  { id: "Eye", icon: Eye },
  { id: "Flag", icon: Flag },
  { id: "Lightbulb", icon: Lightbulb },
  { id: "Trophy", icon: Trophy },
  { id: "Award", icon: Award },
  { id: "Target", icon: Target },
  { id: "MessageSquare", icon: MessageSquare },
  { id: "Plus", icon: Plus },
  { id: "AlertCircle", icon: AlertCircle },
  { id: "HelpCircle", icon: HelpCircle },
];

export const LUCIDE_EMOJI_MAP = Object.fromEntries(
  LUCIDE_EMOJIS.map((e) => [e.id, e.icon])
);

export interface EmojiPickerPopoverProps {
  onEmojiSelect: (emojiId: string) => void;
  triggerButton?: React.ReactNode;
  activeReactions?: string[]; // IDs of reactions the user has already selected
}

export function EmojiPickerPopover({ onEmojiSelect, triggerButton, activeReactions = [] }: EmojiPickerPopoverProps) {
  const [open, setOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const openPicker = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!btnRef.current) return;
    const r = btnRef.current.getBoundingClientRect();
    // Position below the button for a popover-like feel, or above depending on space
    setPopoverPos({ top: r.top - 8, left: r.left + r.width / 2 });
    setOpen((v) => !v);
  };

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (
        btnRef.current &&
        !btnRef.current.contains(e.target as Node) &&
        popoverRef.current &&
        !popoverRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  const popover =
    open && popoverPos
      ? createPortal(
          <div
            ref={popoverRef}
            className="reactionPickerPopover"
            style={{
              position: "fixed",
              top: popoverPos.top,
              left: popoverPos.left,
              transform: "translate(-50%, -100%)",
              zIndex: 9999,
              background: "var(--bg-color)",
              border: "1px solid var(--border-color)",
              borderRadius: "8px",
              boxShadow: "0 4px 12px rgba(0,0,0,0.2)",
              padding: "12px",
              width: "280px"
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: "8px" }}>
              {LUCIDE_EMOJIS.map(({ id, icon: Icon }) => {
                const isActive = activeReactions.includes(id);
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      onEmojiSelect(id);
                      setOpen(false);
                    }}
                    title={id}
                    style={{
                      background: isActive ? "var(--bg-hover)" : "transparent",
                      border: "none",
                      borderRadius: "6px",
                      padding: "8px",
                      cursor: "pointer",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      color: isActive ? "var(--accent-color)" : "var(--text-secondary)",
                      transition: "all 0.1s ease"
                    }}
                    onMouseEnter={(e) => {
                      if (!isActive) e.currentTarget.style.background = "var(--bg-hover)";
                    }}
                    onMouseLeave={(e) => {
                      if (!isActive) e.currentTarget.style.background = "transparent";
                    }}
                  >
                    <Icon size={18} />
                  </button>
                );
              })}
            </div>
          </div>,
          globalThis.document?.body ?? document.body
        )
      : null;

  return (
    <div className="reactionPickerWrap" style={{ display: "inline-block" }}>
      <div
        ref={btnRef}
        onClick={openPicker}
        style={{ cursor: "pointer", display: "inline-flex", alignItems: "center" }}
      >
        {triggerButton || (
          <button
            type="button"
            className={`commentCardIconBtn reactionAddBtn${open ? " active" : ""}`}
            title="Add reaction"
          >
            <Smile size={12} />
          </button>
        )}
      </div>
      {popover}
    </div>
  );
}
