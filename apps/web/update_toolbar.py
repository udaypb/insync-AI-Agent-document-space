import re
import sys

with open('/Users/udaypb/Documents/InSync Doc Project/apps/web/src/app/documents/[documentId]/document-editor.tsx', 'r') as f:
    content = f.read()

# We want to replace the `function EditorToolbar({...}) { ... }` block
# It starts at `function EditorToolbar({ editor, onAddComment }: Readonly<{ editor: Editor | null, onAddComment: () => void }>) {`
# and ends right before `function LinkSharingPanel(`

start_marker = "function EditorToolbar({ editor, onAddComment }: Readonly<{ editor: Editor | null, onAddComment: () => void }>) {"
end_marker = "function LinkSharingPanel({"

start_idx = content.find(start_marker)
end_idx = content.find(end_marker)

if start_idx == -1 or end_idx == -1:
    print("Could not find EditorToolbar boundaries")
    sys.exit(1)

new_toolbar = """
function useElementWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver((entries) => {
      setWidth(entries[0].contentRect.width);
    });
    observer.observe(ref.current);
    setWidth(ref.current.getBoundingClientRect().width);
    return () => observer.disconnect();
  }, []);

  return [ref, width] as const;
}

function EditorToolbar({ editor, onAddComment }: Readonly<{ editor: Editor | null, onAddComment: () => void }>) {
  const [showTableSelector, setShowTableSelector] = useState(false);
  const tableSelectorRef = useRef<HTMLDivElement>(null);
  const [showMore, setShowMore] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);

  const [modalState, setModalState] = useState<{ isOpen: boolean; type: "link" | "image" | "color" | "highlight" | null; url: string; }>({
    isOpen: false,
    type: null,
    url: ""
  });

  const [toolbarRef, toolbarWidth] = useElementWidth<HTMLDivElement>();

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (showTableSelector && tableSelectorRef.current && !tableSelectorRef.current.contains(event.target as Node)) {
        setShowTableSelector(false);
      }
      if (showMore && moreMenuRef.current && !moreMenuRef.current.contains(event.target as Node)) {
        setShowMore(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [showTableSelector, showMore]);

  const handleModalSubmit = () => {
    if (!editor || !modalState.type) return;
    const url = modalState.url.trim();
    if (modalState.type === "link") {
      if (url === "") editor.chain().focus().extendMarkRange("link").unsetLink().run();
      else editor.chain().focus().extendMarkRange("link").setLink({ href: url }).run();
    } else if (modalState.type === "image") {
      if (url !== "") editor.chain().focus().setImage({ src: url }).run();
    } else if (modalState.type === "color") {
      if (url) editor.chain().focus().setColor(url).run();
      else editor.chain().focus().unsetColor().run();
    } else if (modalState.type === "highlight") {
      if (url) editor.chain().focus().toggleHighlight({ color: url }).run();
      else editor.chain().focus().unsetHighlight().run();
    }
    setModalState({ isOpen: false, type: null, url: "" });
  };

  const setLink = useCallback(() => {
    if (!editor) return;
    const previousUrl = editor.getAttributes("link").href as string | undefined;
    setModalState({ isOpen: true, type: "link", url: previousUrl ?? "https://" });
  }, [editor]);

  const addImage = useCallback(() => {
    if (!editor) return;
    setModalState({ isOpen: true, type: "image", url: "https://" });
  }, [editor]);

  // Define tools dynamically
  const tools = [
    { id: "h1", icon: <Heading1 size={18} />, label: "Heading 1", active: editor?.isActive("heading", { level: 1 }), onClick: () => editor?.chain().focus().toggleHeading({ level: 1 }).run() },
    { id: "h2", icon: <Heading2 size={18} />, label: "Heading 2", active: editor?.isActive("heading", { level: 2 }), onClick: () => editor?.chain().focus().toggleHeading({ level: 2 }).run() },
    { id: "h3", icon: <Heading3 size={18} />, label: "Heading 3", active: editor?.isActive("heading", { level: 3 }), onClick: () => editor?.chain().focus().toggleHeading({ level: 3 }).run() },
    { id: "h4", icon: <Heading4 size={18} />, label: "Heading 4", active: editor?.isActive("heading", { level: 4 }), onClick: () => editor?.chain().focus().toggleHeading({ level: 4 }).run() },
    { id: "div1", divider: true },
    { id: "bold", icon: <Bold size={18} />, label: "Bold", active: editor?.isActive("bold"), onClick: () => editor?.chain().focus().toggleBold().run() },
    { id: "italic", icon: <Italic size={18} />, label: "Italic", active: editor?.isActive("italic"), onClick: () => editor?.chain().focus().toggleItalic().run() },
    { id: "code", icon: <Code size={18} />, label: "Inline code", active: editor?.isActive("code"), onClick: () => {
        if (!editor) return;
        if (editor.isActive("codeBlock")) editor.chain().focus().toggleCodeBlock().toggleCode().run();
        else editor.chain().focus().toggleCode().run();
      }
    },
    { id: "codeBlock", icon: <SquareCode size={18} />, label: "Code block", active: editor?.isActive("codeBlock"), onClick: () => {
        if (!editor) return;
        if (editor.isActive("code")) editor.chain().focus().unsetMark("code").toggleCodeBlock().run();
        else editor.chain().focus().toggleCodeBlock().run();
      }
    },
    { id: "quote", icon: <Quote size={18} />, label: "Blockquote", active: editor?.isActive("blockquote"), onClick: () => editor?.chain().focus().toggleBlockquote().run() },
    { id: "div2", divider: true },
    { id: "textColor", icon: <Palette size={18} />, label: "Text Color", active: editor?.isActive("textStyle", { color: true }), onClick: () => setModalState({ isOpen: true, type: "color", url: editor?.getAttributes("textStyle").color || "#000000" }) },
    { id: "highlight", icon: <Highlighter size={18} />, label: "Highlight Color", active: editor?.isActive("highlight"), onClick: () => setModalState({ isOpen: true, type: "highlight", url: editor?.getAttributes("highlight").color || "#eab308" }) },
    { id: "link", icon: <Link2 size={18} />, label: "Link", active: editor?.isActive("link"), onClick: setLink },
    { id: "image", icon: <ImageIcon size={18} />, label: "Image", active: editor?.isActive("image"), onClick: addImage },
    { id: "div3", divider: true },
    { id: "bulletList", icon: <List size={18} />, label: "Bullet list", active: editor?.isActive("bulletList"), onClick: () => editor?.chain().focus().toggleBulletList().run() },
    { id: "orderedList", icon: <ListOrdered size={18} />, label: "Numbered list", active: editor?.isActive("orderedList"), onClick: () => editor?.chain().focus().toggleOrderedList().run() },
    { id: "taskList", icon: <CheckSquare size={18} />, label: "Checklist", active: editor?.isActive("taskList"), onClick: () => editor?.chain().focus().toggleTaskList().run() },
    { id: "table", custom: "table" },
    { id: "div4", divider: true },
    { id: "comment", icon: <MessageSquarePlus size={18} />, label: "Add Comment", onClick: onAddComment },
    { id: "div5", divider: true },
    { id: "undo", icon: <Undo2 size={18} />, label: "Undo", disabled: !editor?.can().undo(), onClick: () => editor?.chain().focus().undo().run() },
    { id: "redo", icon: <Redo2 size={18} />, label: "Redo", disabled: !editor?.can().redo(), onClick: () => editor?.chain().focus().redo().run() },
  ];

  // Calculate capacity. Total padding ~16px, More button ~40px. 
  // Estimated tool width: Button ~40px, Divider ~17px.
  // We'll calculate total required width sequentially until we run out of available width.
  let availableWidth = toolbarWidth > 0 ? toolbarWidth - 16 - 44 : 1000;
  
  let splitIndex = tools.length;
  let currentWidth = 0;

  for (let i = 0; i < tools.length; i++) {
    const itemWidth = tools[i].divider ? 17 : 40;
    if (currentWidth + itemWidth > availableWidth) {
      splitIndex = i;
      break;
    }
    currentWidth += itemWidth;
  }

  // If splitIndex ends on a divider, move splitIndex back one or ignore divider
  if (splitIndex < tools.length && tools[splitIndex].divider) {
    splitIndex += 1;
  }

  const visibleTools = tools.slice(0, splitIndex);
  const dropdownTools = tools.slice(splitIndex).filter(t => !t.divider);

  const renderTool = (tool: any) => {
    if (tool.divider) return <span key={tool.id} className="toolDivider" />;
    if (tool.custom === "table") {
      return (
        <div key="table" style={{ position: "relative" }} ref={tableSelectorRef}>
          <ToolbarButton label="Insert table" disabled={!editor || editor.isActive("table")} onClick={() => setShowTableSelector(!showTableSelector)}>
            <TableIcon size={18} />
          </ToolbarButton>
          {showTableSelector && (
            <div className="tablePopoverContainer" style={{ position: 'absolute', top: '100%', left: 0, zIndex: 100 }}>
              <TableDimensionSelector onSelect={(rows, cols) => { editor?.chain().focus().insertTable({ rows, cols, withHeaderRow: true }).run(); setShowTableSelector(false); }} />
            </div>
          )}
        </div>
      );
    }
    return (
      <ToolbarButton key={tool.id} label={tool.label} active={tool.active} disabled={!editor || tool.disabled} onClick={tool.onClick}>
        {tool.icon}
      </ToolbarButton>
    );
  };

  return (
    <div className="editorToolbar" aria-label="Editor toolbar" ref={toolbarRef} style={{ flexWrap: "nowrap", overflow: "visible" }}>
      <Modal isOpen={modalState.isOpen} onClose={() => setModalState({ isOpen: false, type: null, url: "" })} title={ modalState.type === "link" ? "Insert Link" : modalState.type === "image" ? "Insert Image" : modalState.type === "color" ? "Set Text Color" : "Set Highlight Color" }>
        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          <Input value={modalState.url} onChange={(e) => setModalState({ ...modalState, url: e.target.value })} placeholder={modalState.type === "highlight" || modalState.type === "color" ? "#000000" : "https://"} autoFocus onKeyDown={(e) => { if (e.key === "Enter") handleModalSubmit(); }} />
          { (modalState.type === "highlight" || modalState.type === "color") && (
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
               {["#ef4444", "#f97316", "#eab308", "#22c55e", "#3b82f6", "#a855f7", "#ec4899", "#000000", "#ffffff"].map(c => (
                 <button key={c} onClick={() => setModalState({...modalState, url: c})} style={{width: 24, height: 24, backgroundColor: c, border: "1px solid #ccc", borderRadius: "50%", cursor: "pointer"}} aria-label={`Select color ${c}`} />
               ))}
            </div>
          )}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
            <Button variant="ghost" onClick={() => setModalState({ isOpen: false, type: null, url: "" })}>Cancel</Button>
            <Button variant="primary" onClick={handleModalSubmit}>Save</Button>
          </div>
        </div>
      </Modal>

      {visibleTools.map(renderTool)}

      {dropdownTools.length > 0 && (
        <div ref={moreMenuRef} style={{ position: 'relative', marginLeft: 'auto' }}>
          <ToolbarButton label="More options" active={showMore} disabled={!editor} onClick={() => setShowMore(!showMore)}>
            <MoreHorizontal size={18} />
          </ToolbarButton>
          {showMore && (
            <div style={{
              position: 'absolute', top: 'calc(100% + 8px)', right: 0,
              background: 'var(--bg-glass)', backdropFilter: 'blur(12px)',
              border: '1px solid var(--border-color)', borderRadius: '8px', padding: '8px',
              display: 'flex', flexWrap: 'wrap', gap: '4px', width: 'max-content',
              maxWidth: '220px', boxShadow: 'var(--shadow-lg)', zIndex: 50
            }}>
              {dropdownTools.map(renderTool)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
"""

new_content = content[:start_idx] + new_toolbar + content[end_idx:]

with open('/Users/udaypb/Documents/InSync Doc Project/apps/web/src/app/documents/[documentId]/document-editor.tsx', 'w') as f:
    f.write(new_content)

print("Toolbar updated.")
