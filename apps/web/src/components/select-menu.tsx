"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown } from "lucide-react";

export interface SelectMenuOption<V extends string> {
  value: V;
  label: string;
  description?: string;
  color?: string;
}

/** Stylish dropdown used in place of native <select> across the access control page. */
export function SelectMenu<V extends string>({
  value,
  options,
  onChange,
  placeholder = "Select…",
  ariaLabel,
  disabled,
}: {
  value: V | "";
  options: SelectMenuOption<V>[];
  onChange: (value: V) => void;
  placeholder?: string;
  ariaLabel: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; minWidth: number; maxHeight: number } | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Positioned via a portal into document.body (fixed coordinates) so the
  // dropdown is never clipped by a scrollable ancestor (e.g. a table wrapper
  // with overflow-x: auto, which also clips overflow-y per the CSS spec).
  useLayoutEffect(() => {
    if (!open) return;
    function place() {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (!rect) return;
      const margin = 12;
      const gap = 4;
      const menuHeight = menuRef.current?.scrollHeight ?? Math.min(options.length * 58, 320);
      const availableBelow = window.innerHeight - rect.bottom - margin - gap;
      const availableAbove = rect.top - margin - gap;
      const placeAbove = availableBelow < Math.min(menuHeight, 240) && availableAbove > availableBelow;
      const maxHeight = Math.max(80, placeAbove ? availableAbove : availableBelow);
      // Start with the widest possible menu; refine against its rendered width
      // below so long option labels cannot escape a narrow viewport.
      const width = Math.min(320, window.innerWidth - margin * 2);
      const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
      const top = placeAbove ? Math.max(margin, rect.top - gap - Math.min(menuHeight, maxHeight)) : rect.bottom + gap;
      setMenuPos({ top, left, minWidth: Math.min(rect.width, width), maxHeight });
    }
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, options.length]);

  useLayoutEffect(() => {
    if (!open || !menuPos || !anchorRef.current || !menuRef.current) return;
    const margin = 12;
    const gap = 4;
    const anchor = anchorRef.current.getBoundingClientRect();
    const menu = menuRef.current.getBoundingClientRect();
    if (!menu.width) return;
    const menuHeight = menuRef.current.scrollHeight;
    const availableBelow = window.innerHeight - anchor.bottom - margin - gap;
    const availableAbove = anchor.top - margin - gap;
    const placeAbove = availableBelow < Math.min(menuHeight, 240) && availableAbove > availableBelow;
    const maxHeight = Math.max(80, placeAbove ? availableAbove : availableBelow);
    const left = Math.max(margin, Math.min(anchor.left, window.innerWidth - menu.width - margin));
    const top = placeAbove ? Math.max(margin, anchor.top - gap - Math.min(menuHeight, maxHeight)) : anchor.bottom + gap;
    if (Math.abs(left - menuPos.left) > 1 || Math.abs(top - menuPos.top) > 1 || Math.abs(maxHeight - menuPos.maxHeight) > 1) {
      setMenuPos({ ...menuPos, left, top, maxHeight });
    }
  }, [open, menuPos]);

  useEffect(() => {
    if (!open) return;
    function handler(e: MouseEvent) {
      const target = e.target as Node;
      if (anchorRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
    }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const selected = options.find((o) => o.value === value);

  return (
    <div ref={anchorRef} className="accessMenuAnchor selectMenu">
      <button
        type="button"
        className="accessBtn selectMenuTrigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="selectMenuValue">
          {selected?.color && <span className="accessMenuDot" style={{ color: selected.color }} />}
          {selected?.label ?? placeholder}
        </span>
        <ChevronDown size={12} style={{ opacity: 0.7, transform: open ? "rotate(180deg)" : "none", transition: "transform 0.15s", flexShrink: 0 }} />
      </button>
      {open && menuPos && typeof document !== "undefined" && createPortal(
        <div
          ref={menuRef}
          className="accessMenu accessMenu--portal"
          role="listbox"
          style={{ position: "fixed", top: menuPos.top, left: menuPos.left, minWidth: menuPos.minWidth, maxWidth: "calc(100vw - 24px)", maxHeight: menuPos.maxHeight, overflowY: "auto" }}
        >
          {options.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="option"
              aria-selected={opt.value === value}
              className={`accessMenuItem${opt.value === value ? " active" : ""}`}
              onClick={() => { onChange(opt.value); setOpen(false); }}
            >
              <span className="selectMenuOption">
                {opt.color && <span className="accessMenuDot" style={{ color: opt.color }} />}
                <span>
                  {opt.label}
                  {opt.description && <span className="accessMenuItemDesc">{opt.description}</span>}
                </span>
              </span>
              {opt.value === value && <span aria-hidden="true">✓</span>}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
