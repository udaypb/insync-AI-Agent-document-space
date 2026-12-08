"use client";

import { useState, useCallback, useRef, useEffect, type Dispatch, type SetStateAction } from "react";
import useSWR from "swr";
import { apiUrl } from "./editor-endpoints.js";
import type { CommentItem, CommentPayload, CommentStatus, DraftComment, ReplyItem } from "./comment-types.js";
import { authFetch } from "../../lib/api.js";
import { useCollaborators } from "../../lib/use-collaborators.js";
import { isOpaqueAgentLabel, safeAgentLabel } from "../../lib/agent-label.js";

// ── Internal SWR response shape ──────────────────────────────────────────────

type ApiComment = {
  commentId: string;
  body: string;
  createdAt: string;
  status?: string;
  actor?: { actorType?: string; userId?: string; agentId?: string; agentName?: string; displayName?: string };
  thread?: Array<{ replyId: string; body: string; createdAt: string; actor?: { actorType?: string; userId?: string; agentId?: string; agentName?: string; displayName?: string } }>;
  reactions?: Record<string, string[]>;
  selectedText?: string;
  anchor?: Record<string, unknown>;
  target?: any;
};

// Time-only for today's comments; date + time once a comment is more than a
// day old, so a timestamp never reads as "today" when it isn't.
function formatCommentTimestamp(date: Date): string {
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const isToday = date.toDateString() === new Date().toDateString();
  if (isToday) return time;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

function currentHumanActor(): { actorType: "human"; userId: string; displayName?: string } {
  const userId = typeof window !== "undefined"
    ? localStorage.getItem("insync_user_id") || "demo-user"
    : "demo-user";
  const displayName = typeof window !== "undefined"
    ? localStorage.getItem("insync_display_name") || undefined
    : undefined;
  return displayName
    ? { actorType: "human", userId, displayName }
    : { actorType: "human", userId };
}

type ApiCommentsResponse = {
  comments: ApiComment[];
};

// ── Fetcher ───────────────────────────────────────────────────────────────────

async function fetcher(url: string): Promise<ApiCommentsResponse> {
  const res = await authFetch(url);
  if (!res.ok) {
    throw new Error(`Request failed with ${res.status}`);
  }
  return res.json() as Promise<ApiCommentsResponse>;
}

// ── Return type ───────────────────────────────────────────────────────────────

export type UseCommentsReturn = {
  // State
  commentsList: CommentItem[];
  commentsLoading: boolean;
  commentsFetchError: Error | undefined;
  draftComment: DraftComment | false;
  editingCommentId: string | null;
  editText: string;
  updateEditText: (text: string) => void;
  resolvedCommentIds: Set<string>;
  retryingIds: Set<string>;
  deletingIds: Set<string>;
  deleteFailedIds: Set<string>;

  // Reply state
  repliesByCommentId: Record<string, ReplyItem[]>;

  // Actions
  submitReply: (commentId: string, text: string) => Promise<void>;
  submitDraft: (text: string, draft: DraftComment) => void;
  cancelDraft: () => void;
  startEdit: (commentId: string, currentText: string) => void;
  saveEdit: (commentId: string, currentText: string) => Promise<void>;
  cancelEdit: () => void;
  deleteComment: (comment: CommentItem) => Promise<void>;
  retryComment: (comment: CommentItem) => Promise<void>;
  discardFailed: (comment: CommentItem) => void;
  resolveComment: (commentId: string) => Promise<void>;
  toggleReaction: (commentId: string, emoji: string) => Promise<void>;
  setDraftComment: Dispatch<SetStateAction<DraftComment | false>>;

  // Hydration callback so the editor can activate marks for API-returned comments
  onCommentHydrated: (commentId: string) => void;
};

// ── Hook params ───────────────────────────────────────────────────────────────

export type UseCommentsParams = {
  documentId: string;
  workspaceId: string;
  onCommentSubmitted: (id: string) => void;
  onDiscardComment: (id: string) => void;
};

// ── Hook ──────────────────────────────────────────────────────────────────────

export function useComments({
  documentId,
  workspaceId,
  onCommentSubmitted,
  onDiscardComment,
}: UseCommentsParams): UseCommentsReturn {
  const { collaborators } = useCollaborators(documentId);
  // ── Local comment list (optimistic) ────────────────────────────────────────
  const [localComments, setLocalComments] = useState<CommentItem[]>([]);

  // ── Draft / edit state ─────────────────────────────────────────────────────
  const [draftComment, setDraftComment] = useState<DraftComment | false>(false);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");

  // ── UI flags (rendered) ────────────────────────────────────────────────────
  const [resolvedCommentIds, setResolvedCommentIds] = useState<Set<string>>(new Set());
  const [retryingIds, setRetryingIds] = useState<Set<string>>(new Set());
  const [deletingIds, setDeletingIds] = useState<Set<string>>(new Set());
  const [deleteFailedIds, setDeleteFailedIds] = useState<Set<string>>(new Set());

  // ── Reply state ────────────────────────────────────────────────────────────
  const [repliesByCommentId, setRepliesByCommentId] = useState<Record<string, ReplyItem[]>>({});

  // ── In-flight guards (refs — no re-render) ─────────────────────────────────
  const inFlightCommentIds = useRef<Set<string>>(new Set());
  const inFlightDeleteIds = useRef<Set<string>>(new Set());
  // IDs we've optimistically hidden during a delete attempt
  const deletedCommentIds = useRef<Set<string>>(new Set());

  // ── SWR data fetching ──────────────────────────────────────────────────────
  const { data: commentsData, mutate: mutateComments, error: commentsFetchError } = useSWR<ApiCommentsResponse>(
    apiUrl(`/api/documents/${documentId}/comments`),
    fetcher,
    { refreshInterval: 5000 }
  );
  if (commentsFetchError) {
    console.error("[useComments] fetch failed:", commentsFetchError);
  }

  // ── Merge API + local comments ─────────────────────────────────────────────
  const apiComments: CommentItem[] = (commentsData?.comments ?? [])
    .filter((c) => !deletedCommentIds.current.has(c.commentId))
    .map((c) => {
      let name = "Unknown";
      const userId = typeof window !== "undefined" ? localStorage.getItem("insync_user_id") || "demo-user" : "demo-user";
      if (c.actor?.userId === userId) {
        name = "You";
      } else if (c.actor?.actorType === "agent") {
        // Stored agentName is canonical — it records who wrote the comment at that time.
        // Only fall back to the live collaborators list if agentName is absent or a
        // generic placeholder left by doclink tokens before we stored real names.
        const storedName = c.actor?.agentName;
        const isGeneric = isOpaqueAgentLabel(storedName, c.actor?.agentId) || !!storedName?.startsWith("Doc-link Agent");
        if (!isGeneric) {
          name = storedName || "AI agent";
        } else {
          // For doclink actors the agentId is "doclink:{cap}:{docId}".
          // The collaborators list stores quick_link sessions with nodeId = docId.
          // Extract the docId and match against quick_link sessions for this document.
          const agentId = c.actor?.agentId ?? "";
          const docIdFromToken = agentId.startsWith("doclink:")
            ? agentId.split(":")[2] ?? ""
            : "";
          const quickLinkCollabs = docIdFromToken ? collaborators.filter(
            (x) => x.type === "agent" && (x as import("../../types/collaborators.js").AgentCollaborator).accessType === "quick_link"
              && (x as import("../../types/collaborators.js").AgentCollaborator).nodeId === docIdFromToken
          ) : [];
          // If exactly one quick_link session exists for this doc, it's unambiguous
          const resolved = quickLinkCollabs.length === 1
            ? (quickLinkCollabs[0] as import("../../types/collaborators.js").AgentCollaborator).agentName
            : null;
          name = safeAgentLabel([resolved, storedName], "AI agent", agentId);
        }
      } else if (c.actor?.actorType === "human" && c.actor?.userId) {
        name = c.actor?.displayName ?? c.actor?.userId ?? "Unknown";
      } else {
        name = safeAgentLabel([c.actor?.agentName, c.actor?.displayName], "AI agent", c.actor?.agentId);
      }

      return {
      id: c.commentId,
      from: 0,
      to: 0,
      type: (c.actor?.actorType === "agent" ? "agent" : "human") as "human" | "agent",
      name,
      time: formatCommentTimestamp(new Date(c.createdAt)),
      action: c.body,
      canDelete: c.actor?.actorType === "human" && c.actor?.userId === (typeof window !== "undefined" ? localStorage.getItem("insync_user_id") || "demo-user" : "demo-user"),
      createdAt: c.createdAt,
      reactions: c.reactions ?? {},
      ...(c.selectedText ? { selectedText: c.selectedText } : {}),
      ...((c.target || c.anchor) ? { target: c.target || c.anchor } : {}),
    };
  });

  const apiCommentIds = new Set(apiComments.map((c) => c.id));
  const uniqueLocalComments = localComments.filter(
    (c) => !apiCommentIds.has(c.id) && !deletedCommentIds.current.has(c.id)
  );
  const commentsList: CommentItem[] = [...uniqueLocalComments, ...apiComments]
    .sort((a, b) => (b.createdAt ?? b.id).localeCompare(a.createdAt ?? a.id))
    .map(c => ({ ...c, replies: repliesByCommentId[c.id] ?? [] }));

  // ── Hydration: mark API-returned comment IDs as submitted ─────────────────
  const onCommentHydrated = useCallback(
    (commentId: string) => {
      onCommentSubmitted(commentId);
    },
    [onCommentSubmitted]
  );

  const finalizeDeletedComment = useCallback((commentId: string) => {
    deletedCommentIds.current.add(commentId);
    inFlightCommentIds.current.delete(commentId);
    setLocalComments((prev) => prev.filter((item) => item.id !== commentId));
    setRepliesByCommentId((prev) => {
      if (!(commentId in prev)) return prev;
      const next = { ...prev };
      delete next[commentId];
      return next;
    });
    setResolvedCommentIds((prev) => {
      if (!prev.has(commentId)) return prev;
      const next = new Set(prev);
      next.delete(commentId);
      return next;
    });
    setRetryingIds((prev) => {
      if (!prev.has(commentId)) return prev;
      const next = new Set(prev);
      next.delete(commentId);
      return next;
    });
    setDeletingIds((prev) => {
      if (!prev.has(commentId)) return prev;
      const next = new Set(prev);
      next.delete(commentId);
      return next;
    });
    setDeleteFailedIds((prev) => {
      if (!prev.has(commentId)) return prev;
      const next = new Set(prev);
      next.delete(commentId);
      return next;
    });
    setEditingCommentId((current) => current === commentId ? null : current);
    setEditText((current) => editingCommentId === commentId ? "" : current);
    setDraftComment((current) => current && current.id === commentId ? false : current);
    onDiscardComment(commentId);

    void mutateComments(
      (current) => current
        ? { comments: current.comments.filter((c) => c.commentId !== commentId) }
        : undefined,
      { revalidate: false }
    ).catch(() => {});
  }, [editingCommentId, mutateComments, onDiscardComment]);

  // Stable key for the API comment IDs so the effect doesn't fire on every render
  const apiCommentIdKey = apiComments
    .map((c) => c.id)
    .sort()
    .join("|");

  useEffect(() => {
    apiComments.forEach((c) => {
      if (c.id) onCommentHydrated(c.id);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onCommentHydrated, apiCommentIdKey]);

  // ── Hydrate replies from API thread arrays ────────────────────────────────
  // Whenever SWR refreshes comments, merge persisted replies into local state.
  // Optimistic replies (status="pending"/"failed") are preserved; saved API
  // replies replace any matching optimistic entry by replyId.
  useEffect(() => {
    if (!commentsData?.comments) return;
    const userId = typeof window !== "undefined" ? localStorage.getItem("insync_user_id") || "demo-user" : "demo-user";
    setRepliesByCommentId(prev => {
      const next = { ...prev };
      for (const c of commentsData.comments) {
        if (!c.thread?.length) continue;
        const apiReplies: ReplyItem[] = c.thread.map(r => {
          let rName = "Unknown";
          if (r.actor?.userId === userId) {
            rName = "You";
          } else if (r.actor?.actorType === "agent") {
            const rStored = r.actor?.agentName;
            const rGeneric = isOpaqueAgentLabel(rStored, r.actor?.agentId) || !!rStored?.startsWith("Doc-link Agent");
            if (!rGeneric) {
              rName = rStored || "AI agent";
            } else {
              const rAgentId = r.actor?.agentId ?? "";
              const rDocId = rAgentId.startsWith("doclink:") ? rAgentId.split(":")[2] ?? "" : "";
              const rQuickLinks = rDocId ? collaborators.filter(
                x => x.type === "agent" && (x as import("../../types/collaborators.js").AgentCollaborator).accessType === "quick_link"
                  && (x as import("../../types/collaborators.js").AgentCollaborator).nodeId === rDocId
              ) : [];
              const rResolved = rQuickLinks.length === 1
                ? (rQuickLinks[0] as import("../../types/collaborators.js").AgentCollaborator).agentName
                : null;
              rName = safeAgentLabel([rResolved, rStored], "AI agent", rAgentId);
            }
          } else if (r.actor?.actorType === "human" && r.actor?.userId) {
            rName = r.actor?.displayName ?? r.actor?.userId ?? "Unknown";
          } else {
            rName = safeAgentLabel([r.actor?.agentName, r.actor?.displayName], "AI agent", r.actor?.agentId);
          }

          return {
          id: r.replyId,
          parentCommentId: c.commentId,
          name: rName,
          time: formatCommentTimestamp(new Date(r.createdAt)),
          body: r.body,
          type: (r.actor?.actorType === "agent" ? "agent" : "human") as "human" | "agent",
          status: "saved" as const,
        }});
        const existing = prev[c.commentId] ?? [];
        // Keep pending/failed optimistic replies that aren't in the API response yet
        const pendingReplies = existing.filter(
          r => (r.status === "pending" || r.status === "failed") && !apiReplies.find(ar => ar.id === r.id)
        );
        next[c.commentId] = [...apiReplies, ...pendingReplies];
      }
      return next;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commentsData]);

  // ── Hydrate resolved state from API ──────────────────────────────────────
  useEffect(() => {
    if (!commentsData?.comments) return;
    const resolvedIds = commentsData.comments
      .filter(c => c.status === "resolved")
      .map(c => c.commentId);
    if (resolvedIds.length === 0) return;
    setResolvedCommentIds(prev => {
      const next = new Set(prev);
      resolvedIds.forEach(id => next.add(id));
      return next;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commentsData]);

  // ── persistLocalComment (POST) ─────────────────────────────────────────────
  const persistLocalComment = useCallback(
    async (comment: CommentItem) => {
      if (inFlightCommentIds.current.has(comment.id)) return;
      if (!comment.payload) return;

      inFlightCommentIds.current.add(comment.id);
      setRetryingIds((prev) => new Set(prev).add(comment.id));
      setLocalComments((prev) =>
        prev.map((item): CommentItem => {
          if (item.id !== comment.id) return item;
          const { error: _omit, ...rest } = item;
          return { ...rest, status: "pending" };
        })
      );

      try {
        const response = await authFetch(apiUrl(`/api/documents/${documentId}/comments`), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(comment.payload),
        });

        if (!response.ok) {
          throw new Error(`Comment save failed with ${response.status}`);
        }

        const savedComment = await response.json().catch(() => null) as { commentId?: string; comment?: { commentId?: string } } | null;
        const savedCommentId = savedComment?.commentId ?? savedComment?.comment?.commentId;
        if (savedCommentId !== comment.payload.commentId) {
          throw new Error("Comment save response did not confirm the comment ID");
        }

        setLocalComments((prev) =>
          prev.map((item): CommentItem => {
            if (item.id !== comment.id) return item;
            const { error: _omit, ...rest } = item;
            return { ...rest, status: "saved" };
          })
        );
        onCommentSubmitted(comment.id);
        void mutateComments().catch(() => {
          // POST already succeeded; next SWR poll reconciles.
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Comment save failed";
        setLocalComments((prev) =>
          prev.map((item) =>
            item.id === comment.id ? { ...item, status: "failed" as CommentStatus, error: message } : item
          )
        );
      } finally {
        setRetryingIds((prev) => {
          const next = new Set(prev);
          next.delete(comment.id);
          return next;
        });
        inFlightCommentIds.current.delete(comment.id);
      }
    },
    [documentId, mutateComments, onCommentSubmitted]
  );

  // ── submitDraft ────────────────────────────────────────────────────────────
  const submitDraft = useCallback(
    (text: string, draft: DraftComment) => {
      if (!text.trim()) return;
      if (inFlightCommentIds.current.has(draft.id)) return;

      const commentId = draft.id;
      const body = text.trim();
      const now = new Date();

      const payload: CommentPayload = {
        commentId,
        workspaceId,
        documentId,
        body,
        actor: currentHumanActor(),
        status: "open",
        createdAt: now.toISOString(),
        thread: [],
        selectedText: draft.selectedText,
        ...(draft.selectedText ? {
          anchor: {
            quotedText: draft.selectedText,
            occurrenceIndex: draft.anchorOccurrenceIndex ?? 0,
          },
        } : {}),
        ...(draft.target ? { target: draft.target } : {}),
      };

      const optimistic: CommentItem = {
        id: commentId,
        from: draft.from,
        to: draft.to,
        type: "human",
        name: "You",
        time: formatCommentTimestamp(now),
        action: body,
        canDelete: true,
        status: "pending",
        createdAt: now.toISOString(),
        payload,
        selectedText: draft.selectedText,
        ...(draft.target !== undefined ? { target: draft.target } : {}),
        reactions: {},
      };

      // Persist selectedText in localStorage so it survives reload and SWR revalidation
      if (draft.selectedText && typeof window !== "undefined") {
        try {
          const stored = JSON.parse(localStorage.getItem("insync_comment_snippets") || "{}") as Record<string, string>;
          stored[commentId] = draft.selectedText;
          localStorage.setItem("insync_comment_snippets", JSON.stringify(stored));
        } catch { /* ignore */ }
      }

      setLocalComments((prev) => [optimistic, ...prev.filter((item) => item.id !== commentId)]);
      void persistLocalComment(optimistic);
    },
    [documentId, workspaceId, persistLocalComment]
  );

  // ── cancelDraft ────────────────────────────────────────────────────────────
  const cancelDraft = useCallback(() => {
    if (draftComment) {
      onDiscardComment(draftComment.id);
    }
    setDraftComment(false);
  }, [draftComment, onDiscardComment]);

  // ── startEdit ──────────────────────────────────────────────────────────────
  const startEdit = useCallback((commentId: string, currentText: string) => {
    setEditingCommentId(commentId);
    setEditText(currentText);
  }, []);

  // ── updateEditText ─────────────────────────────────────────────────────────
  const updateEditText = useCallback((text: string) => {
    setEditText(text);
  }, []);

  // ── cancelEdit ─────────────────────────────────────────────────────────────
  const cancelEdit = useCallback(() => {
    setEditingCommentId(null);
    setEditText("");
  }, []);

  // ── saveEdit ───────────────────────────────────────────────────────────────
  const saveEdit = useCallback(
    async (commentId: string, currentText: string) => {
      const trimmed = editText.trim();
      if (!trimmed) return;
      // No change — just close
      if (trimmed === currentText) {
        cancelEdit();
        return;
      }

      let succeeded = false;
      try {
        const response = await authFetch(apiUrl(`/api/documents/${documentId}/comments/${commentId}`), {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ body: trimmed }),
        });

        if (response.status === 404 || response.status === 501) {
          // Not implemented — apply edit locally
          setLocalComments((prev) =>
            prev.map((c) => (c.id === commentId ? { ...c, action: trimmed } : c))
          );
          succeeded = true;
        } else if (!response.ok) {
          throw new Error(`Edit failed with ${response.status}`);
        } else {
          // Update local state immediately so UI reflects the edit
          setLocalComments((prev) =>
            prev.map((c) => (c.id === commentId ? { ...c, action: trimmed } : c))
          );
          // Also patch the SWR cache optimistically so the 5s re-poll doesn't resurrect the old text
          void mutateComments(
            (current) => current
              ? {
                  comments: current.comments.map((c) =>
                    c.commentId === commentId ? { ...c, body: trimmed } : c
                  ),
                }
              : undefined,
            { revalidate: false } // false = don't revalidate immediately; next poll will confirm
          ).catch(() => {});
          succeeded = true;
        }
      } catch {
        // Keep edit mode open with the user's text intact so they can retry
      }

      // Only close on success — NEVER in finally
      if (succeeded) {
        setEditingCommentId(null);
        setEditText("");
      }
    },
    [documentId, editText, mutateComments, cancelEdit]
  );

  // ── deleteComment ──────────────────────────────────────────────────────────
  const deleteComment = useCallback(
    async (comment: CommentItem) => {
      if (!comment.canDelete) return;
      if (inFlightDeleteIds.current.has(comment.id)) return;

      if (comment.status === "pending" || comment.status === "failed") {
        finalizeDeletedComment(comment.id);
        return;
      }

      inFlightDeleteIds.current.add(comment.id);
      setDeletingIds((prev) => new Set(prev).add(comment.id));
      setDeleteFailedIds((prev) => {
        const next = new Set(prev);
        next.delete(comment.id);
        return next;
      });
      // Optimistic hide
      deletedCommentIds.current.add(comment.id);

      try {
        const response = await authFetch(apiUrl(`/api/documents/${documentId}/comments/${comment.id}`), {
          method: "DELETE",
        });

        // 404 is idempotent from the user's perspective: the comment is gone.
        if (!response.ok && response.status !== 404) {
          throw new Error(`Comment delete failed with ${response.status}`);
        }

        finalizeDeletedComment(comment.id);
      } catch {
        // Rollback the optimistic hide
        deletedCommentIds.current.delete(comment.id);
        setDeleteFailedIds((prev) => new Set(prev).add(comment.id));
      } finally {
        setDeletingIds((prev) => {
          const next = new Set(prev);
          next.delete(comment.id);
          return next;
        });
        inFlightDeleteIds.current.delete(comment.id);
      }
    },
    [documentId, finalizeDeletedComment]
  );

  // ── retryComment ───────────────────────────────────────────────────────────
  const retryComment = useCallback(
    async (comment: CommentItem) => {
      await persistLocalComment(comment);
    },
    [persistLocalComment]
  );

  // ── discardFailed ──────────────────────────────────────────────────────────
  const discardFailed = useCallback(
    (comment: CommentItem) => {
      finalizeDeletedComment(comment.id);
    },
    [finalizeDeletedComment]
  );

  // ── submitReply ────────────────────────────────────────────────────────────
  const submitReply = useCallback(async (commentId: string, text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    const id = `reply-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const now = new Date();
    const userId = typeof window !== "undefined" ? localStorage.getItem("insync_user_id") || "demo-user" : "demo-user";
    const optimistic: ReplyItem = {
      id, parentCommentId: commentId,
      name: "You", time: formatCommentTimestamp(now),
      body: trimmed, type: "human", status: "pending",
    };
    setRepliesByCommentId(prev => ({ ...prev, [commentId]: [...(prev[commentId] ?? []), optimistic] }));
    try {
      const res = await authFetch(apiUrl(`/api/documents/${documentId}/comments/${commentId}/replies`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ replyId: id, body: trimmed, actor: { actorType: "human", userId }, createdAt: now.toISOString() }),
      });
      const finalStatus: ReplyItem["status"] = res.ok ? "saved" : "failed";
      setRepliesByCommentId(prev => ({
        ...prev,
        [commentId]: (prev[commentId] ?? []).map(r => r.id === id ? { ...r, status: finalStatus } : r),
      }));
    } catch {
      setRepliesByCommentId(prev => ({
        ...prev,
        [commentId]: (prev[commentId] ?? []).map(r => r.id === id ? { ...r, status: "failed" } : r),
      }));
    }
  }, [documentId]);

  // ── resolveComment ─────────────────────────────────────────────────────────
  const resolveComment = useCallback(async (commentId: string) => {
    const isCurrentlyResolved = resolvedCommentIds.has(commentId);
    const newStatus = isCurrentlyResolved ? "open" : "resolved";

    // Optimistic update
    setResolvedCommentIds((prev) => {
      const next = new Set(prev);
      if (next.has(commentId)) next.delete(commentId);
      else next.add(commentId);
      return next;
    });

    // Persist to backend — /resolve toggles between resolved and open
    try {
      await authFetch(apiUrl(`/api/documents/${documentId}/comments/${commentId}/resolve`), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
      });
    } catch { /* non-fatal */ }
  }, [documentId, resolvedCommentIds]);

  // ── toggleReaction ─────────────────────────────────────────────────────────
  const toggleReaction = useCallback(async (commentId: string, emoji: string) => {
    const userId = typeof window !== "undefined" ? localStorage.getItem("insync_user_id") || "demo-user" : "demo-user";
    
    // Optimistic update for SWR cache
    void mutateComments(
      (current) => {
        if (!current) return current;
        return {
          comments: current.comments.map((c) => {
            if (c.commentId !== commentId) return c;
            const newReactions = { ...(c.reactions || {}) };
            if (!newReactions[emoji]) newReactions[emoji] = [];
            
            const userIdx = newReactions[emoji].indexOf(userId);
            if (userIdx > -1) {
              newReactions[emoji] = newReactions[emoji].filter(id => id !== userId);
              if (newReactions[emoji].length === 0) delete newReactions[emoji];
            } else {
              newReactions[emoji] = [...newReactions[emoji], userId];
            }
            return { ...c, reactions: newReactions };
          }),
        };
      },
      { revalidate: false }
    );

    try {
      await authFetch(apiUrl(`/api/documents/${documentId}/comments/${commentId}`), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ toggleReaction: { emoji, userId } }),
      });
    } catch { 
      // Revert optimism on failure
      void mutateComments();
    }
  }, [documentId, mutateComments]);

  return {
    commentsList,
    commentsLoading: !commentsData && !commentsFetchError,
    commentsFetchError,
    repliesByCommentId,
    draftComment,
    editingCommentId,
    editText,
    resolvedCommentIds,
    retryingIds,
    deletingIds,
    deleteFailedIds,
    submitReply,
    submitDraft,
    cancelDraft,
    startEdit,
    updateEditText,
    saveEdit,
    cancelEdit,
    deleteComment,
    retryComment,
    discardFailed,
    resolveComment,
    toggleReaction,
    setDraftComment,
    onCommentHydrated,
  };
}
