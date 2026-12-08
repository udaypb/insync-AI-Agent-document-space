import { describe, expect, it } from "vitest";
import { auditDiffEvents, buildAuditDiff, historyTypeForEvent } from "../audit-diff.js";
import type { HistoryItem } from "../history-model.js";

function event(id: string, actorId: string, diff: HistoryItem["diff"]): HistoryItem {
  return {
    id, type: "agent", name: "Research Agent", actorId,
    actor: { actorType: "agent", agentId: actorId, agentType: "mcp", modelName: null, displayName: "Research Agent", cap: "write", sessionId: null, humanOwner: null },
    time: "1m ago", exactTime: "Dec 6, 2026, 10:42 AM", isoTime: "2026-12-06T18:42:00Z",
    action: "Agent wrote directly.", actionLabel: "Agent wrote directly", eventKindLabel: "Agent",
    timestamp: Date.parse("2026-12-06T18:42:00Z"), createdAt: "2026-12-06T18:42:00Z",
    changeSize: 10, eventType: "mcp.direct_write", ...(diff ? { diff } : {}),
  };
}

describe("audit diff model", () => {
  it("uses stable agent identity instead of a shared display name", () => {
    const first = event("one", "agent-a", [{ operation: "insert", value: "alpha\n", newIndex: 0 }]);
    const second = event("two", "agent-b", [{ operation: "insert", value: "beta\n", newIndex: 0 }]);
    expect(auditDiffEvents([first, second], { kind: "agent", id: "agent:agent-a", name: "Research Agent" }).map((item) => item.id)).toEqual(["one"]);
    expect(auditDiffEvents([first, second], { kind: "event", id: "two" }).map((item) => item.id)).toEqual(["two"]);
    const accepted: HistoryItem = {
      ...first, id: "accepted", type: "human", actorId: "human-1",
      actor: { actorType: "human", userId: "human-1", displayName: "Maya" },
      relatedAgentId: "agent-a",
      eventType: "block.proposal.accepted", payload: { proposerActor: { actorType: "agent", agentId: "agent-a", displayName: "Research Agent" } },
    };
    expect(auditDiffEvents([accepted, second], { kind: "agent", id: "agent:agent-a", name: "Research Agent" }).map((item) => item.id)).toEqual(["accepted"]);
  });

  it("keeps document context and marks only changed words in a replacement", () => {
    const edit = event("edit", "agent-a", [
      { operation: "equal", value: "# Launch Plan\n", oldIndex: 0, newIndex: 0 },
      { operation: "delete", value: "Create onboarding flow\n", oldIndex: 1 },
      { operation: "insert", value: "Create guided onboarding flow\n", newIndex: 1 },
      { operation: "equal", value: "Connect MCP agent\n", oldIndex: 2, newIndex: 2 },
    ]);
    const rows = buildAuditDiff(edit);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.next?.segments).toEqual([{ text: "# Launch Plan", changed: false }]);
    expect(rows[1]?.old?.segments).toEqual([{ text: "Create onboarding flow", changed: false }]);
    expect(rows[1]?.next?.segments).toContainEqual({ text: "guided ", changed: true });
    expect(rows[2]?.next?.segments).toEqual([{ text: "Connect MCP agent", changed: false }]);
  });

  it("keeps additions and removals at separate document positions", () => {
    const edit = event("edit", "agent-a", [
      { operation: "insert", value: "## Security Review\n", newIndex: 0 },
      { operation: "equal", value: "middle\n", oldIndex: 0, newIndex: 1 },
      { operation: "delete", value: "obsolete\n", oldIndex: 1 },
    ]);
    const rows = buildAuditDiff(edit);
    expect(rows[0]?.old).toBeUndefined();
    expect(rows[0]?.next?.segments[0]?.text).toBe("## Security Review");
    expect(rows[2]?.next).toBeUndefined();
    expect(rows[2]?.old?.segments[0]?.text).toBe("obsolete");
  });

  it("does not invent a text diff for metadata-only legacy writes", () => {
    expect(buildAuditDiff(event("legacy", "agent-a", undefined))).toEqual([]);
  });

  it("keeps every recorded content operation visible when precise detail is missing", () => {
    const base = event("edit", "agent-a", undefined);
    const cases: HistoryItem[] = [
      { ...base, eventType: "older", snapshotKey: "snapshots/doc/one" },
      { ...base, eventType: "older", lineChanges: [{ operation: "insert", text: " ", changedAt: base.isoTime }] },
      { ...base, diff: [{ operation: "insert", value: " ", newIndex: 0 }] },
      { ...base, eventType: "block.proposal.accepted", diffDetail: "size_limit" },
      { ...base, eventType: "proposed_edit.accepted" },
    ];
    expect(cases.map(historyTypeForEvent)).toEqual(["content", "content", "content", "content", "content"]);
    expect(historyTypeForEvent({ ...base, eventType: "block.proposal.rejected" })).toBe("metadata");
  });
});
