import re

path = '/Users/udaypb/Documents/InSync Doc Project/apps/web/src/app/documents/[documentId]/document-editor.tsx'
with open(path, 'r') as f:
    content = f.read()

# 1. Update Cancel / Save in Modal to focus editor
content = content.replace(
    '<Button variant="ghost" onClick={() => setModalState({ isOpen: false, type: null, url: "" })}>Cancel</Button>',
    '<Button variant="ghost" onClick={() => { setModalState({ isOpen: false, type: null, url: "" }); editor?.commands.focus(); }}>Cancel</Button>'
)

# 2. Update EditorBubbleMenu Back button to focus editor
content = content.replace(
    '<ToolbarButton label="Back" onClick={() => setOpenPicker(null)}>',
    '<ToolbarButton label="Back" onClick={() => { setOpenPicker(null); editor.commands.focus(); }}>'
)

# 3. Update TableDimensionSelector onSelect in EditorToolbar
content = content.replace(
    '<TableDimensionSelector onSelect={(rows, cols) => { editor?.chain().focus().insertTable({ rows, cols, withHeaderRow: true }).run(); setShowTableSelector(false); }} />',
    '<TableDimensionSelector onSelect={(rows, cols) => { editor?.chain().focus().insertTable({ rows, cols, withHeaderRow: true }).run(); setShowTableSelector(false); editor?.commands.focus(); }} />'
)

# 4. Modify Modal rendering to support image upload tab
# First, let's find the current Modal content
old_modal_content = """        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          <Input value={modalState.url} onChange={(e) => setModalState({ ...modalState, url: e.target.value })} placeholder={modalState.type === "highlight" || modalState.type === "color" ? "#000000" : "https://"} autoFocus onKeyDown={(e) => { if (e.key === "Enter") handleModalSubmit(); }} />
          { (modalState.type === "highlight" || modalState.type === "color") && (
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
               {["#ef4444", "#f97316", "#eab308", "#22c55e", "#3b82f6", "#a855f7", "#ec4899", "#000000", "#ffffff"].map(c => (
                 <button key={c} onClick={() => setModalState({...modalState, url: c})} style={{width: 24, height: 24, backgroundColor: c, border: "1px solid #ccc", borderRadius: "50%", cursor: "pointer"}} aria-label={`Select color ${c}`} />
               ))}
            </div>
          )}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
            <Button variant="ghost" onClick={() => { setModalState({ isOpen: false, type: null, url: "" }); editor?.commands.focus(); }}>Cancel</Button>
            <Button variant="primary" onClick={handleModalSubmit}>Save</Button>
          </div>
        </div>"""

new_modal_content = """        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          {modalState.type === "image" ? (
            <>
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                <span style={{ fontSize: "12px", fontWeight: "bold" }}>Link</span>
                <Input value={modalState.url} onChange={(e) => setModalState({ ...modalState, url: e.target.value })} placeholder="https://" autoFocus onKeyDown={(e) => { if (e.key === "Enter") handleModalSubmit(); }} />
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                <span style={{ fontSize: "12px", fontWeight: "bold" }}>Or Upload</span>
                <input type="file" accept="image/*" onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const reader = new FileReader();
                  reader.onload = (event) => {
                    const dataUrl = event.target?.result as string;
                    if (editor) {
                       editor.chain().focus().setImage({ src: dataUrl }).run();
                       setModalState({ isOpen: false, type: null, url: "" });
                       editor.commands.focus();
                    }
                  };
                  reader.readAsDataURL(file);
                }} />
              </div>
            </>
          ) : (
            <Input value={modalState.url} onChange={(e) => setModalState({ ...modalState, url: e.target.value })} placeholder={modalState.type === "highlight" || modalState.type === "color" ? "#000000" : "https://"} autoFocus onKeyDown={(e) => { if (e.key === "Enter") handleModalSubmit(); }} />
          )}
          
          { (modalState.type === "highlight" || modalState.type === "color") && (
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
               {["#ef4444", "#f97316", "#eab308", "#22c55e", "#3b82f6", "#a855f7", "#ec4899", "#000000", "#ffffff"].map(c => (
                 <button key={c} onClick={() => setModalState({...modalState, url: c})} style={{width: 24, height: 24, backgroundColor: c, border: "1px solid #ccc", borderRadius: "50%", cursor: "pointer"}} aria-label={`Select color ${c}`} />
               ))}
            </div>
          )}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
            <Button variant="ghost" onClick={() => { setModalState({ isOpen: false, type: null, url: "" }); editor?.commands.focus(); }}>Cancel</Button>
            <Button variant="primary" onClick={handleModalSubmit}>Save</Button>
          </div>
        </div>"""

if old_modal_content in content:
    content = content.replace(old_modal_content, new_modal_content)
else:
    print("WARNING: Modal content not found for replacement!")

with open(path, 'w') as f:
    f.write(content)

print("Updated document-editor.tsx")
