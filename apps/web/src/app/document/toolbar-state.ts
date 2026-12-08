import type { Editor } from "@tiptap/core";

/** Only invalidate the toolbar when one of its displayed states changes. */
export function toolbarFingerprint(editor: Editor): string {
  const { selection, storedMarks } = editor.state;
  const ancestors = [];
  for (let depth = 0; depth <= selection.$from.depth; depth++) {
    const node = selection.$from.node(depth);
    ancestors.push([node.type.name, node.attrs]);
  }
  return JSON.stringify([
    ancestors,
    storedMarks?.map(mark => mark.toJSON()),
    ["bold", "italic", "underline", "strike", "code", "subscript", "superscript",
      "link", "highlight", "table", "bulletList", "orderedList", "taskList", "blockquote"]
      .map(name => editor.isActive(name)),
    editor.getAttributes("textStyle"),
    editor.getAttributes("highlight"),
    editor.can().undo(),
    editor.can().redo(),
  ]);
}
