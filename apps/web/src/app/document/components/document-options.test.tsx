import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentOptions } from "./document-options.js";

afterEach(cleanup);

function setup() {
  const props = {
    pageWidth: "M" as const, onPageWidth: vi.fn(),
    showCommentMarks: true, onToggleCommentMarks: vi.fn(),
    historyOpen: false, unreadCommentCount: 12, onToggleHistory: vi.fn(),
    onExportMarkdown: vi.fn(), onExportPdf: vi.fn(), onLogout: vi.fn(), saving: false,
  };
  render(<DocumentOptions {...props} />);
  const trigger = screen.getByRole("button", { name: "Document options, 12 unread comments" });
  fireEvent.click(trigger);
  return { props, trigger };
}

describe("Document options", () => {
  it("exposes page width, highlight state, unread comments, and local save status", () => {
    const { props } = setup();
    expect(screen.getByRole("button", { name: "Medium" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Wide" }));
    expect(props.onPageWidth).toHaveBeenCalledWith("W");
    const highlights = screen.getByRole("button", { name: "Comment highlights" });
    expect(highlights.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(highlights);
    expect(props.onToggleCommentMarks).toHaveBeenCalledOnce();
    expect(screen.getByRole("status").textContent).toBe("Local draft saved");
    expect(screen.getByLabelText("12 unread comments")).toBeTruthy();
  });

  it.each([
    ["Export Markdown", "onExportMarkdown"],
    ["Export PDF", "onExportPdf"],
    ["Log out", "onLogout"],
    ["Open collaboration panel", "onToggleHistory"],
  ] as const)("preserves %s and closes the dropdown", (label, callback) => {
    const { props } = setup();
    fireEvent.click(screen.getByRole("button", { name: new RegExp(label) }));
    expect(props[callback]).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("dismisses with Escape and restores focus to its trigger", async () => {
    const { trigger } = setup();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
