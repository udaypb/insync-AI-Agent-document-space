import type { ReactNode } from "react";
import type { Editor } from "@tiptap/core";

type ToolbarButtonProps = Readonly<{
  active?: boolean | undefined;
  disabled?: boolean | undefined;
  label: string;
  onClick: () => unknown;
  children: ReactNode;
}>;

export function ToolbarButton({ active, disabled, label, onClick, children }: ToolbarButtonProps) {
  return (
    <button
      className={active ? "editorTool active" : "editorTool"}
      disabled={disabled}
      type="button"
      aria-label={label}
      aria-pressed={active}
      data-tooltip={label}
      // Keep the editor's DOM range and stored marks while activating a tool.
      // Hovering only changes the CSS tooltip; commands run on activation.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => { if (!disabled) onClick(); }}
    >
      {children}
    </button>
  );
}

// Keep this component outside EditorToolbar: replacing its type on each render
// remounts every button during selection and formatting transactions.
export function EditorToolbarButton({ editor, disabled, ...props }: ToolbarButtonProps & { editor: Editor | null }) {
  return <ToolbarButton {...props} disabled={!editor || disabled} />;
}
