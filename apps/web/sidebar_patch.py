import re

path = '/Users/udaypb/Documents/InSync Doc Project/apps/web/src/app/documents/[documentId]/document-editor.tsx'
with open(path, 'r') as f:
    content = f.read()

# 1. Update Breadcrumb to accept docTitle and render it
content = content.replace(
    'function DocBreadcrumb({ workspaceId }: { workspaceId: string }) {',
    'function DocBreadcrumb({ workspaceId, docTitle }: { workspaceId: string; docTitle?: string }) {'
)
content = content.replace(
    '<span className="docBreadcrumbCurrent">This document</span>',
    '<span className="docBreadcrumbCurrent">{docTitle || "This document"}</span>'
)

# 2. Update Breadcrumb instantiation
content = content.replace(
    '<DocBreadcrumb workspaceId={document.workspaceId} />',
    '<DocBreadcrumb workspaceId={document.workspaceId} docTitle={docTitle} />'
)

# 3. Update Timestamp Header formatting
content = content.replace(
    '<span className="docTimestampHeader">Created {document.createdAt} · Updated {document.updatedAt}</span>',
    '<div className="docTimestampHeader" style={{ display: "flex", flexDirection: "column", gap: "2px", lineHeight: "1.3" }}><span>Created {new Date(document.createdAt).toLocaleString()}</span><span>Updated {new Date(document.updatedAt).toLocaleString()}</span></div>'
)

# 4. Update DocumentCollaborationSidebar Tabs and State
content = content.replace(
    'const [activeTab, setActiveTab] = useState<"history" | "proposals">("history");',
    'const [activeTab, setActiveTab] = useState<"comments" | "history" | "proposals">("comments");'
)

content = content.replace(
    'setActiveTab("history");',
    'setActiveTab("comments");'
)

# Add "Comments" tab to collabTabs
old_tabs = """        <div className="collabTabs">
          <button 
            type="button" 
            className={`collabTab ${activeTab === "history" ? "active" : ""}`}
            onClick={() => setActiveTab("history")}
          >
            History
          </button>
          <button 
            type="button" 
            className={`collabTab ${activeTab === "proposals" ? "active" : ""}`}
            onClick={() => setActiveTab("proposals")}
          >
            Proposed Edits
          </button>
        </div>"""

new_tabs = """        <div className="collabTabs">
          <button 
            type="button" 
            className={`collabTab ${activeTab === "comments" ? "active" : ""}`}
            onClick={() => setActiveTab("comments")}
          >
            Comments
          </button>
          <button 
            type="button" 
            className={`collabTab ${activeTab === "history" ? "active" : ""}`}
            onClick={() => setActiveTab("history")}
          >
            History
          </button>
          <button 
            type="button" 
            className={`collabTab ${activeTab === "proposals" ? "active" : ""}`}
            onClick={() => setActiveTab("proposals")}
          >
            Proposed Edits
          </button>
        </div>"""

content = content.replace(old_tabs, new_tabs)

# Extract combinedHistory into commentsList and historyList
content = content.replace(
    'const combinedHistory = [...uniqueLocalComments, ...realComments, ...historyEvents].sort((a, b) => b.id.localeCompare(a.id));',
    '''const commentsList = [...uniqueLocalComments, ...realComments].sort((a, b) => b.id.localeCompare(a.id));
  const historyList = [...historyEvents].sort((a, b) => b.id.localeCompare(a.id));'''
)

# Update the rendering of activeTab === "history" to activeTab === "comments" for the draft comment section
# and split the mapping
old_history_tab = """      {activeTab === "history" && (
        <div className="historyEventList" ref={listRef}>
          {draftComment && (
            <div className="commentInputCard">
              <textarea 
                className="commentTextarea" 
                placeholder="Add a comment to this document..." 
                rows={3}
                autoFocus
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    if (draftComment) onCancelDraft(draftComment);
                    setDraftComment(false);
                    setCommentText("");
                  }
                }}
              />
              <div className="commentInputActions">
                <button type="button" className="commentCancelBtn" onClick={() => { if (draftComment) onCancelDraft(draftComment); setDraftComment(false); setCommentText(""); }}>Cancel</button>
                <button type="button" className="commentSubmitBtn" disabled={!commentText.trim()} onClick={() => {
                  if (draftComment) {
                    const commentId = draftComment.id;
                    const body = commentText.trim();
                    const now = new Date();

                    // Add to local state immediately for instant UI feedback
                    setLocalComments(prev => [{
                      id: commentId,
                      type: "human",
                      name: "You",
                      time: now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
                      action: body,
                    }, ...prev]);

                    // Notify parent so the mark gets activated (yellow highlight + gutter)
                    onCommentSubmitted(commentId);

                    // Persist to backend (fire-and-forget — local state is source of truth)
                    fetch(`http://127.0.0.1:4000/api/documents/${documentId}/comments`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        commentId,
                        workspaceId,
                        documentId,
                        body,
                        actor: { actorType: "human", userId: "demo-user" },
                        createdAt: now.toISOString(),
                      })
                    }).catch(err => console.error("Failed to post comment", err));

                    setDraftComment(false);
                    setCommentText("");
                  }
                }}>Submit</button>
              </div>
            </div>
          )}

          {combinedHistory.length === 0 && !draftComment && (
            <div className="emptyState">No comments or activity yet.</div>
          )}

          {combinedHistory.map(evt => ("""

new_comments_tab = """      {activeTab === "comments" && (
        <div className="historyEventList" ref={listRef}>
          {draftComment && (
            <div className="commentInputCard">
              <textarea 
                className="commentTextarea" 
                placeholder="Add a comment to this document..." 
                rows={3}
                autoFocus
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    if (draftComment) onCancelDraft(draftComment);
                    setDraftComment(false);
                    setCommentText("");
                  }
                }}
              />
              <div className="commentInputActions">
                <button type="button" className="commentCancelBtn" onClick={() => { if (draftComment) onCancelDraft(draftComment); setDraftComment(false); setCommentText(""); }}>Cancel</button>
                <button type="button" className="commentSubmitBtn" disabled={!commentText.trim()} onClick={() => {
                  if (draftComment) {
                    const commentId = draftComment.id;
                    const body = commentText.trim();
                    const now = new Date();

                    // Add to local state immediately for instant UI feedback
                    setLocalComments(prev => [{
                      id: commentId,
                      type: "human",
                      name: "You",
                      time: now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
                      action: body,
                    }, ...prev]);

                    // Notify parent so the mark gets activated (yellow highlight + gutter)
                    onCommentSubmitted(commentId);

                    // Persist to backend (fire-and-forget — local state is source of truth)
                    fetch(`http://127.0.0.1:4000/api/documents/${documentId}/comments`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        commentId,
                        workspaceId,
                        documentId,
                        body,
                        actor: { actorType: "human", userId: "demo-user" },
                        createdAt: now.toISOString(),
                      })
                    }).catch(err => console.error("Failed to post comment", err));

                    setDraftComment(false);
                    setCommentText("");
                  }
                }}>Submit</button>
              </div>
            </div>
          )}

          {commentsList.length === 0 && !draftComment && (
            <div className="emptyState">No comments yet.</div>
          )}

          {commentsList.map(evt => ("""

content = content.replace(old_history_tab, new_comments_tab)

# Then we need to add the History tab rendering
history_tab_code = """      {activeTab === "history" && (
        <div className="historyEventList">
          {historyList.length === 0 && (
            <div className="emptyState">No activity yet.</div>
          )}
          {historyList.map(evt => (
            <div key={evt.id} className="historyEventCard" data-event-id={evt.id}>
              <div className="historyEventHeader">
                <span className={`actorBadge ${evt.type}`}>{evt.type === "agent" ? <Bot size={12}/> : <User size={12}/>}</span>
                <span className="actorName">{evt.name}</span>
                <span className="eventTime">{evt.time}</span>
              </div>
              <p className="eventAction">{evt.action}</p>
            </div>
          ))}
        </div>
      )}"""

# Insert history_tab_code before the proposals tab rendering
proposals_tab_start = '{activeTab === "proposals" && ('
content = content.replace(proposals_tab_start, history_tab_code + '\n\n      ' + proposals_tab_start)

with open(path, 'w') as f:
    f.write(content)

print("Updated sidebar tabs and breadcrumbs!")
