import React from "react";
import "./Button.css";

export type ButtonVariant = "primary" | "ghost" | "icon" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

export interface ButtonProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
  active?: boolean;
  disabled?: boolean;
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
  children?: React.ReactNode;
  "aria-label"?: string;
  className?: string;
  style?: React.CSSProperties;
  type?: "button" | "submit" | "reset";
}

export function Button({
  variant = "ghost",
  size = "md",
  active = false,
  disabled = false,
  onClick,
  children,
  "aria-label": ariaLabel,
  className = "",
  style,
  type = "button"
}: Readonly<ButtonProps>) {
  const classes = [
    "uiButton",
    `uiButton--${variant}`,
    `uiButton--${size}`,
    active ? "uiButton--active" : "",
    className
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <button
      type={type}
      className={classes}
      disabled={disabled}
      onClick={onClick}
      style={style}
      aria-label={ariaLabel}
      aria-pressed={active ? true : undefined}
    >
      {children}
    </button>
  );
}
