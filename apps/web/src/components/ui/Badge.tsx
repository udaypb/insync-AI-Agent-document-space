import React from "react";
import "./Badge.css";

export type BadgeTone = "live" | "review" | "quiet" | "agent" | "success" | "warning";

export interface BadgeProps {
  tone: BadgeTone;
  children?: React.ReactNode;
  className?: string;
}

export function Badge({ tone, children, className = "" }: Readonly<BadgeProps>) {
  return (
    <span className={["uiBadge", `uiBadge--${tone}`, className].filter(Boolean).join(" ")}>
      <span className="uiBadge__dot" aria-hidden="true" />
      {children}
    </span>
  );
}
