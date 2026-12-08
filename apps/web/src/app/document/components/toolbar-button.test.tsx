import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { ToolbarButton } from "./toolbar-button.js";
import { toolbarFingerprint } from "../toolbar-state.js";

afterEach(cleanup);

describe("formatting toolbar", () => {
  it("preserves a DOM text range on hover and pointer down, and activates once", () => {
    const content = document.createElement("div");
    content.contentEditable = "true";
    content.textContent = "Selected text";
    document.body.append(content);
    const range = document.createRange();
    range.selectNodeContents(content);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const onClick = vi.fn();
    const { getByRole } = render(<ToolbarButton label="Underline" onClick={onClick}>U</ToolbarButton>);
    const button = getByRole("button");
    fireEvent.mouseEnter(button);
    fireEvent.mouseMove(button);
    expect(selection.toString()).toBe("Selected text");
    expect(onClick).not.toHaveBeenCalled();
    expect(fireEvent.mouseDown(button)).toBe(false);
    expect(selection.toString()).toBe("Selected text");
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    content.remove();
  });

  it("supports keyboard activation and ignores disabled controls", () => {
    const onClick = vi.fn();
    const { getByRole, rerender } = render(<ToolbarButton label="Bold" onClick={onClick}>B</ToolbarButton>);
    fireEvent.click(getByRole("button"), { detail: 0 });
    expect(onClick).toHaveBeenCalledTimes(1);
    rerender(<ToolbarButton label="Bold" disabled onClick={onClick}>B</ToolbarButton>);
    fireEvent.click(getByRole("button"));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("tracks a cursor-only underline toggle and applies it to subsequent typing", () => {
    const editor = new Editor({ extensions: [StarterKit], content: "<p>Before</p>" });
    editor.commands.setTextSelection(7);
    const before = toolbarFingerprint(editor);
    const { getByRole } = render(<ToolbarButton label="Underline" onClick={() => editor.chain().focus().toggleUnderline().run()}>U</ToolbarButton>);
    fireEvent.mouseDown(getByRole("button"));
    fireEvent.click(getByRole("button"));
    expect(editor.state.selection.empty).toBe(true);
    expect(editor.isActive("underline")).toBe(true);
    expect(toolbarFingerprint(editor)).not.toBe(before);
    editor.commands.insertContent("after");
    expect(editor.getHTML()).toBe("<p>Before<u>after</u></p>");
    fireEvent.click(getByRole("button"));
    expect(editor.isActive("underline")).toBe(false);
    editor.commands.insertContent(" plain");
    expect(editor.getHTML()).toBe("<p>Before<u>after</u> plain</p>");
    editor.destroy();
  });

  it("enables inline code at the caret without reformatting the current word", () => {
    const editor = new Editor({ extensions: [StarterKit], content: "<p>word</p>" });
    editor.commands.setTextSelection(3);
    const { getByRole } = render(<ToolbarButton label="Inline Code" onClick={() => editor.chain().focus().toggleCode().run()}>Code</ToolbarButton>);
    fireEvent.click(getByRole("button"));
    expect(editor.getHTML()).toBe("<p>word</p>");
    expect(editor.state.selection.empty).toBe(true);
    editor.commands.insertContent("x");
    expect(editor.getHTML()).toBe("<p>wo<code>x</code>rd</p>");
    editor.destroy();
  });

  it("formats selected text without changing surrounding content", () => {
    const editor = new Editor({ extensions: [StarterKit], content: "<p>one two three</p>" });
    editor.commands.setTextSelection({ from: 5, to: 8 });
    const { getByRole } = render(<ToolbarButton label="Underline" onClick={() => editor.chain().focus().toggleUnderline().run()}>U</ToolbarButton>);
    fireEvent.mouseEnter(getByRole("button"));
    expect(editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to)).toBe("two");
    fireEvent.mouseDown(getByRole("button"));
    fireEvent.click(getByRole("button"));
    expect(editor.getHTML()).toBe("<p>one <u>two</u> three</p>");
    expect(editor.state.selection.from).toBe(5);
    expect(editor.state.selection.to).toBe(8);
    editor.destroy();
  });
});
