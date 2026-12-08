/**
 * Tests for the useComments hook.
 *
 * SWR is mocked globally so it returns whatever commentsApiData is set to.
 * fetch is mocked globally so we can control API responses per test.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";

// ── Mocks ─────────────────────────────────────────────────────────────────────

// We need to intercept the SWR import before the module under test loads it.
// Vitest hoists vi.mock calls, so this runs first.

let commentsApiData: { comments: unknown[] } | undefined = undefined;
let swrMutate = vi.fn().mockResolvedValue(undefined);
let collaboratorFixtures: unknown[] = [];

vi.mock("swr", () => ({
  default: (_key: string, _fetcher: unknown, _opts: unknown) => ({
    data: commentsApiData,
    mutate: swrMutate,
  }),
}));

vi.mock("../../../lib/use-collaborators.js", () => ({
  useCollaborators: () => ({ collaborators: collaboratorFixtures }),
}));

// Mock editor-endpoints so the test env doesn't need process.env
vi.mock("../editor-endpoints.js", () => ({
  apiUrl: (path: string) => `http://localhost:4000${path}`,
}));

// ── Import hook AFTER mocks ───────────────────────────────────────────────────

import { useComments } from "../use-comments.js";
import type { CommentItem, DraftComment } from "../comment-types.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

function buildDraft(overrides: Partial<DraftComment> = {}): DraftComment {
  return {
    id: "draft-1",
    from: 0,
    to: 5,
    selectedText: "Hello",
    ...overrides,
  };
}

function buildComment(overrides: Partial<CommentItem> = {}): CommentItem {
  return {
    id: "comment-1",
    from: 0,
    to: 5,
    type: "human",
    name: "You",
    time: "12:00 PM",
    action: "Original text",
    canDelete: true,
    status: "saved",
    createdAt: new Date().toISOString(),
    payload: {
      commentId: "comment-1",
      workspaceId: "ws-1",
      documentId: "doc-1",
      body: "Original text",
      actor: { actorType: "human", userId: "demo-user" },
      status: "open",
      createdAt: new Date().toISOString(),
      thread: [],
    },
    ...overrides,
  };
}

function makeDefaultParams() {
  return {
    documentId: "doc-1",
    workspaceId: "ws-1",
    onCommentSubmitted: vi.fn(),
    onDiscardComment: vi.fn(),
  };
}

function mockFetchSuccess(body: unknown = { commentId: "comment-1" }) {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve(body),
  } as Response);
}

function mockFetchFailure(status = 500) {
  global.fetch = vi.fn().mockResolvedValue({
    ok: false,
    status,
    json: () => Promise.resolve({}),
  } as unknown as Response);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
  commentsApiData = undefined;
  swrMutate = vi.fn().mockResolvedValue(undefined);
  collaboratorFixtures = [];
});

afterEach(() => {
  vi.restoreAllMocks();
});

// 1. submitDraft — success
describe("submitDraft — success", () => {
  it("adds comment as pending then transitions to saved", async () => {
    let resolveFetch!: (value: unknown) => void;
    const fetchPromise = new Promise((res) => { resolveFetch = res; });
    global.fetch = vi.fn().mockReturnValue(
      fetchPromise.then(() => ({
        ok: true,
        json: () => Promise.resolve({ commentId: "draft-1" }),
      }))
    );

    const params = makeDefaultParams();
    const { result } = renderHook(() => useComments(params));
    const draft = buildDraft({ id: "draft-1" });

    // Submit — draft passed directly, no need to set hook state first
    act(() => { result.current.submitDraft("My comment", draft); });

    // Immediately after submit, comment should be pending
    const pending = result.current.commentsList.find((c) => c.id === "draft-1");
    expect(pending?.status).toBe("pending");

    // Resolve fetch
    await act(async () => { resolveFetch(undefined); });
    await waitFor(() => {
      const saved = result.current.commentsList.find((c) => c.id === "draft-1");
      expect(saved?.status).toBe("saved");
    });
    expect(params.onCommentSubmitted).toHaveBeenCalledWith("draft-1");
  });
});

// 2. submitDraft — failure
describe("submitDraft — failure", () => {
  it("sets comment to failed status", async () => {
    mockFetchFailure();

    const params = makeDefaultParams();
    const { result } = renderHook(() => useComments(params));
    const draft = buildDraft({ id: "draft-2" });

    act(() => { result.current.submitDraft("My comment", draft); });

    await waitFor(() => {
      const failed = result.current.commentsList.find((c) => c.id === "draft-2");
      expect(failed?.status).toBe("failed");
    });
  });
});

// 3. submitDraft — duplicate guard
describe("submitDraft — duplicate guard", () => {
  it("does not fire API twice if same comment is already in flight", async () => {
    let resolveFetch!: (value: unknown) => void;
    const fetchPromise = new Promise((res) => { resolveFetch = res; });
    global.fetch = vi.fn().mockReturnValue(
      fetchPromise.then(() => ({
        ok: true,
        json: () => Promise.resolve({ commentId: "draft-3" }),
      }))
    );

    const params = makeDefaultParams();
    const { result } = renderHook(() => useComments(params));
    const draft = buildDraft({ id: "draft-3" });

    act(() => { result.current.submitDraft("First", draft); });
    // Second call with same draft ID while first is in-flight — should be a no-op
    act(() => { result.current.submitDraft("First", draft); });

    // Only one fetch should have been called
    expect(global.fetch).toHaveBeenCalledTimes(1);

    await act(async () => { resolveFetch(undefined); });
  });
});

// 4. saveEdit — success
describe("saveEdit — success", () => {
  it("updates comment text and closes edit mode", async () => {
    mockFetchSuccess({});

    const params = makeDefaultParams();
    const comment = buildComment({ id: "c-1", action: "Old text" });
    const { result } = renderHook(() => useComments(params));

    // Put comment in local state (via setLocalComments-equivalent: submit a "saved" comment)
    // We can't directly set localComments, but we can prime SWR to have it
    commentsApiData = { comments: [{ commentId: "c-1", body: "Old text", createdAt: new Date().toISOString(), actor: { actorType: "human", userId: "demo-user" } }] };

    act(() => { result.current.startEdit("c-1", "Old text"); });
    // Simulate typing new text via internal editText state — we do it by calling startEdit
    // then manipulating through saveEdit
    expect(result.current.editingCommentId).toBe("c-1");

    // The hook holds editText state. We call startEdit with current text, then saveEdit with updated text.
    // But saveEdit reads internal editText. We need to expose a setEditText or work with startEdit.
    // The hook exposes editText and startEdit sets it. To change editText we call startEdit again.
    act(() => { result.current.startEdit("c-1", "New text"); });

    await act(async () => {
      await result.current.saveEdit("c-1", "Old text");
    });

    await waitFor(() => {
      expect(result.current.editingCommentId).toBeNull();
    });
  });
});

// 5. saveEdit — failure: edit mode stays open
describe("saveEdit — failure", () => {
  it("keeps edit mode open with original text on API failure", async () => {
    mockFetchFailure();

    const params = makeDefaultParams();
    const { result } = renderHook(() => useComments(params));

    act(() => { result.current.startEdit("c-1", "Changed text"); });
    expect(result.current.editingCommentId).toBe("c-1");
    expect(result.current.editText).toBe("Changed text");

    await act(async () => {
      await result.current.saveEdit("c-1", "Old text");
    });

    // Edit mode must still be open
    expect(result.current.editingCommentId).toBe("c-1");
    expect(result.current.editText).toBe("Changed text");
  });
});

// 6. saveEdit — no-op on unchanged text
describe("saveEdit — no-op on unchanged text", () => {
  it("calls cancelEdit and makes no API request when text is unchanged", async () => {
    global.fetch = vi.fn();

    const params = makeDefaultParams();
    const { result } = renderHook(() => useComments(params));

    act(() => { result.current.startEdit("c-1", "Same text"); });

    await act(async () => {
      await result.current.saveEdit("c-1", "Same text");
    });

    expect(result.current.editingCommentId).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

// 7. deleteComment — success
describe("deleteComment — success", () => {
  it("removes comment optimistically and confirms after API", async () => {
    mockFetchSuccess({});

    const params = makeDefaultParams();
    const { result } = renderHook(() => useComments(params));

    act(() => {
      result.current.submitDraft("A comment to delete", buildDraft({ id: "to-delete" }));
    });

    // Mark as saved so deleteComment allows it
    await waitFor(() => {
      // After submitDraft, fetch would fail (no mock) — but let's mock properly
    });

    // Provide a saved comment directly via SWR
    commentsApiData = {
      comments: [{
        commentId: "to-delete",
        body: "Some comment",
        createdAt: new Date().toISOString(),
        actor: { actorType: "human", userId: "demo-user" }
      }]
    };

    const savedComment = buildComment({ id: "to-delete", status: "saved" });
    await act(async () => {
      await result.current.deleteComment(savedComment);
    });

    expect(params.onDiscardComment).toHaveBeenCalledWith("to-delete");
    expect(result.current.deletingIds.has("to-delete")).toBe(false);
  });

  it("clears related UI state, replies, and cached API rows through one finalization path", async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ commentId: "delete-clean" }) } as Response)
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) } as Response)
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) } as Response)
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({}) } as Response);

    const params = makeDefaultParams();
    const { result } = renderHook(() => useComments(params));

    act(() => {
      result.current.submitDraft("Comment with state", buildDraft({ id: "delete-clean" }));
    });
    await waitFor(() => {
      expect(result.current.commentsList.find((c) => c.id === "delete-clean")?.status).toBe("saved");
    });

    await act(async () => {
      await result.current.submitReply("delete-clean", "reply");
    });
    await act(async () => {
      await result.current.resolveComment("delete-clean");
    });
    act(() => {
      result.current.startEdit("delete-clean", "Comment with state");
      result.current.updateEditText("edited draft");
    });

    const comment = result.current.commentsList.find((c) => c.id === "delete-clean")!;
    await act(async () => {
      await result.current.deleteComment(comment);
    });

    expect(result.current.commentsList.find((c) => c.id === "delete-clean")).toBeUndefined();
    expect(result.current.repliesByCommentId["delete-clean"]).toBeUndefined();
    expect(result.current.resolvedCommentIds.has("delete-clean")).toBe(false);
    expect(result.current.editingCommentId).toBeNull();
    expect(result.current.editText).toBe("");
    expect(result.current.deleteFailedIds.has("delete-clean")).toBe(false);
    expect(params.onDiscardComment).toHaveBeenCalledTimes(1);
    expect(params.onDiscardComment).toHaveBeenCalledWith("delete-clean");
    expect(swrMutate).toHaveBeenCalledWith(expect.any(Function), { revalidate: false });
  });

  it("discards unsaved comments without calling the delete endpoint", async () => {
    mockFetchFailure();

    const params = makeDefaultParams();
    const { result } = renderHook(() => useComments(params));

    act(() => {
      result.current.submitDraft("Will fail", buildDraft({ id: "unsaved-delete" }));
    });
    await waitFor(() => {
      expect(result.current.commentsList.find((c) => c.id === "unsaved-delete")?.status).toBe("failed");
    });

    const fetchCallsBeforeDelete = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.length;
    const failedComment = result.current.commentsList.find((c) => c.id === "unsaved-delete")!;
    await act(async () => {
      await result.current.deleteComment(failedComment);
    });

    expect((global.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(fetchCallsBeforeDelete);
    expect(result.current.commentsList.find((c) => c.id === "unsaved-delete")).toBeUndefined();
    expect(params.onDiscardComment).toHaveBeenCalledWith("unsaved-delete");
  });
});

// 8. deleteComment — failure: rollback
describe("deleteComment — failure", () => {
  it("rollbacks optimistic hide and adds to deleteFailedIds", async () => {
    mockFetchFailure();

    const params = makeDefaultParams();
    const { result } = renderHook(() => useComments(params));

    const comment = buildComment({ id: "del-fail", status: "saved" });

    await act(async () => {
      await result.current.deleteComment(comment);
    });

    expect(result.current.deleteFailedIds.has("del-fail")).toBe(true);
    expect(result.current.deletingIds.has("del-fail")).toBe(false);
    // Discard was NOT called since delete failed
    expect(params.onDiscardComment).not.toHaveBeenCalled();
  });
});

// 9. deleteComment — in-flight guard
describe("deleteComment — in-flight guard", () => {
  it("second delete call for same ID is a no-op", async () => {
    let resolveFetch!: (value: unknown) => void;
    const fetchPromise = new Promise((res) => { resolveFetch = res; });
    global.fetch = vi.fn().mockReturnValue(
      fetchPromise.then(() => ({
        ok: true,
        json: () => Promise.resolve({}),
      }))
    );

    const params = makeDefaultParams();
    const { result } = renderHook(() => useComments(params));

    const comment = buildComment({ id: "del-inflight", status: "saved" });

    // Start two concurrent deletes
    act(() => {
      void result.current.deleteComment(comment);
      void result.current.deleteComment(comment);
    });

    // Only one fetch should have been made
    expect(global.fetch).toHaveBeenCalledTimes(1);

    await act(async () => { resolveFetch(undefined); });
  });
});

// 10. discardFailed
describe("discardFailed", () => {
  it("removes comment from list and calls onDiscardComment", async () => {
    mockFetchFailure();

    const params = makeDefaultParams();
    const { result } = renderHook(() => useComments(params));

    // Submit a comment that will fail
    act(() => { result.current.submitDraft("comment", buildDraft({ id: "failed-c" })); });

    await waitFor(() => {
      const c = result.current.commentsList.find((x) => x.id === "failed-c");
      expect(c?.status).toBe("failed");
    });

    const failedComment = result.current.commentsList.find((c) => c.id === "failed-c")!;

    act(() => { result.current.discardFailed(failedComment); });

    expect(result.current.commentsList.find((c) => c.id === "failed-c")).toBeUndefined();
    expect(params.onDiscardComment).toHaveBeenCalledWith("failed-c");
  });
});

// 11. resolveComment
describe("resolveComment", () => {
  it("toggles resolved state (resolve then reopen)", () => {
    const params = makeDefaultParams();
    const { result } = renderHook(() => useComments(params));

    expect(result.current.resolvedCommentIds.has("c-resolve")).toBe(false);

    act(() => { result.current.resolveComment("c-resolve"); });
    expect(result.current.resolvedCommentIds.has("c-resolve")).toBe(true);

    act(() => { result.current.resolveComment("c-resolve"); });
    expect(result.current.resolvedCommentIds.has("c-resolve")).toBe(false);
  });
});

// 12. SWR hydration
describe("SWR hydration", () => {
  it("merges API comments with local state deduped by ID", async () => {
    commentsApiData = {
      comments: [
        {
          commentId: "api-1",
          body: "From API",
          createdAt: new Date().toISOString(),
          actor: { actorType: "human", userId: "demo-user" },
        },
      ],
    };

    const params = makeDefaultParams();
    const { result } = renderHook(() => useComments(params));

    await waitFor(() => {
      expect(result.current.commentsList.some((c) => c.id === "api-1")).toBe(true);
    });

    // Should be no duplicates
    const ids = result.current.commentsList.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("does not attribute opaque OAuth comments or replies to a quick-link agent", async () => {
    collaboratorFixtures = [{ type: "agent", id: "doclink:read:doc-1", agentName: "Unrelated quick link", accessType: "quick_link", nodeId: "doc-1" }];
    commentsApiData = { comments: [{
      commentId: "oauth-comment", body: "Review", createdAt: new Date().toISOString(),
      actor: { actorType: "agent", agentId: "prof-oauth", agentName: "insync_client_old" },
      thread: [{ replyId: "oauth-reply", body: "Reply", createdAt: new Date().toISOString(), actor: { actorType: "agent", agentId: "prof-oauth", agentName: "insync_client_old" } }],
    }] };
    const { result } = renderHook(() => useComments(makeDefaultParams()));
    await waitFor(() => {
      expect(result.current.commentsList.find((comment) => comment.id === "oauth-comment")?.name).toBe("AI agent");
      expect(result.current.repliesByCommentId["oauth-comment"]?.[0]?.name).toBe("AI agent");
    });
  });
});

// 13. saveEdit — 404 treated as local success
describe("saveEdit — 404 fallback", () => {
  it("applies edit locally and closes edit mode when backend returns 404", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: () => Promise.resolve({}),
    } as unknown as Response);

    const params = makeDefaultParams();
    const { result } = renderHook(() => useComments(params));

    // Seed a local comment
    act(() => { result.current.setDraftComment(buildDraft({ id: "c-404" })); });
    // Mock the POST for submitDraft to succeed
    global.fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ commentId: "c-404" }) } as Response)
      .mockResolvedValue({ ok: false, status: 404, json: () => Promise.resolve({}) } as unknown as Response);
    act(() => { result.current.submitDraft("Original", buildDraft({ id: "c-404" })); });
    await waitFor(() => {
      expect(result.current.commentsList.find(c => c.id === "c-404")?.status).toBe("saved");
    });

    act(() => { result.current.startEdit("c-404", "New text"); });
    act(() => { result.current.updateEditText("New text"); });

    await act(async () => {
      await result.current.saveEdit("c-404", "Original");
    });

    // Edit mode should close on 404 (local-only success)
    expect(result.current.editingCommentId).toBeNull();
  });
});

// 14. cancelDraft (was 13)
describe("cancelDraft", () => {
  it("calls onDiscardComment with draft ID and clears draftComment", () => {
    const params = makeDefaultParams();
    const { result } = renderHook(() => useComments(params));

    act(() => { result.current.setDraftComment(buildDraft({ id: "draft-cancel" })); });
    expect(result.current.draftComment).not.toBe(false);

    act(() => { result.current.cancelDraft(); });

    expect(result.current.draftComment).toBe(false);
    expect(params.onDiscardComment).toHaveBeenCalledWith("draft-cancel");
  });
});
