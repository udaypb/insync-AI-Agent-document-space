import re
import sys

with open('/Users/udaypb/Documents/InSync Doc Project/apps/web/src/app/documents/[documentId]/document-editor.tsx', 'r') as f:
    content = f.read()

# We want to add the EditorBubbleMenu component before `export function DocumentEditor`

bubble_menu_code = """
function EditorBubbleMenu({ editor, setHistoryOpen, setDraftingComment }: any) {
  const [openPicker, setOpenPicker] = useState<'text' | 'highlight' | null>(null);
  const colors = ["#ef4444", "#f97316", "#eab308", "#22c55e", "#3b82f6", "#a855f7", "#ec4899", "#000000", "#ffffff"];

  if (openPicker) {
    return (
      <BubbleMenu editor={editor}>
        <div style={{ display: "flex", flexDirection: "column", gap: "8px", padding: "8px", borderRadius: "8px", border: "1px solid var(--border-color)", background: "var(--bg-glass)", backdropFilter: "blur(12px)", boxShadow: "var(--shadow-md)" }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: "4px" }}>
            {colors.map(c => (
              <button 
                key={c} 
                onClick={() => {
                  if (openPicker === 'text') editor.chain().focus().setColor(c).run();
                  else editor.chain().focus().toggleHighlight({ color: c }).run();
                  setOpenPicker(null);
                }} 
                style={{ width: 24, height: 24, backgroundColor: c, border: "1px solid #ccc", borderRadius: "4px", cursor: "pointer" }} 
              />
            ))}
          </div>
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <ToolbarButton label="Clear" onClick={() => {
               if (openPicker === 'text') editor.chain().focus().unsetColor().run();
               else editor.chain().focus().unsetHighlight().run();
               setOpenPicker(null);
            }}>
              <span style={{ fontSize: 12 }}>Clear</span>
            </ToolbarButton>
            <ToolbarButton label="Back" onClick={() => setOpenPicker(null)}>
              <span style={{ fontSize: 12 }}>Back</span>
            </ToolbarButton>
          </div>
        </div>
      </BubbleMenu>
    );
  }

  return (
    <BubbleMenu editor={editor}>
      <div style={{ display: "flex", gap: "4px", alignItems: "center", padding: "4px", borderRadius: "8px", border: "1px solid var(--border-color)", background: "var(--bg-glass)", backdropFilter: "blur(12px)", boxShadow: "var(--shadow-md)" }}>
        <ToolbarButton label="Bold" active={editor.isActive("bold")} onClick={() => editor.chain().focus().toggleBold().run()}>
          <Bold size={16} />
        </ToolbarButton>
        <ToolbarButton label="Italic" active={editor.isActive("italic")} onClick={() => editor.chain().focus().toggleItalic().run()}>
          <Italic size={16} />
        </ToolbarButton>
        <ToolbarButton label="Underline" active={editor.isActive("underline")} onClick={() => editor.chain().focus().toggleUnderline().run()}>
          <UnderlineIcon size={16} />
        </ToolbarButton>
        <span className="toolDivider" />
        <ToolbarButton label="Text Color" onClick={() => setOpenPicker('text')}>
          <Palette size={16} />
        </ToolbarButton>
        <ToolbarButton label="Highlight Color" onClick={() => setOpenPicker('highlight')}>
          <Highlighter size={16} />
        </ToolbarButton>
        <ToolbarButton label="Clear Formatting" onClick={() => editor.chain().focus().unsetAllMarks().run()}>
          <span style={{ fontSize: 14, fontWeight: "bold" }}>Tx</span>
        </ToolbarButton>
        <span className="toolDivider" />
        <ToolbarButton label="Add Comment" onClick={() => {
          if (!editor) return;
          let { from, to } = editor.state.selection;
          if (from === to) {
            const $pos = editor.state.selection.$anchor;
            const node = $pos.parent;
            const start = $pos.start();
            from = start;
            to = start + node.nodeSize - 2;
            if (from < to) {
              editor.chain().setTextSelection({ from, to }).run();
            }
          }
          const commentId = `c-${Date.now()}`;
          editor.chain().focus().setMark("commentMark", { commentId }).run();
          setHistoryOpen(true);
          setDraftingComment({ id: commentId, from, to });
        }}>
          <MessageSquarePlus size={16} />
        </ToolbarButton>
      </div>
    </BubbleMenu>
  );
}
"""

# Insert EditorBubbleMenu
insert_idx = content.find("export function DocumentEditor(")
content = content[:insert_idx] + bubble_menu_code + "\n" + content[insert_idx:]

# Replace BubbleMenu inline block in DocumentEditor
start_tag = "{editor && (\n                  <BubbleMenu editor={editor}>"
end_tag = "                  </BubbleMenu>\n                )}"

start_idx = content.find(start_tag)
if start_idx != -1:
    end_idx = content.find(end_tag, start_idx) + len(end_tag)
    new_bubble = "{editor && <EditorBubbleMenu editor={editor} setHistoryOpen={setHistoryOpen} setDraftingComment={setDraftingComment} />}"
    content = content[:start_idx] + new_bubble + content[end_idx:]

with open('/Users/udaypb/Documents/InSync Doc Project/apps/web/src/app/documents/[documentId]/document-editor.tsx', 'w') as f:
    f.write(content)

print("Updated BubbleMenu")
