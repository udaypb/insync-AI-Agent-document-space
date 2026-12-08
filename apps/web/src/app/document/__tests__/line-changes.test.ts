import { describe, expect, it } from "vitest";
import {
  lineChangesFromDiff,
  normalizeBackendLineChanges,
  groupLineChanges,
  type DiffChunk,
} from "../line-changes.js";
import type { HistoryItem } from "../history-model.js";

function historyItem(overrides: Partial<HistoryItem>): HistoryItem {
  return {
    id: "evt-1",
    type: "human",
    name: "Uday Patel",
    time: "2m ago",
    exactTime: "Jul 1, 2026, 5:00:00 PM",
    isoTime: "2026-07-01T17:00:00Z",
    action: "Edited the document.",
    actionLabel: "Edited document",
    eventKindLabel: "Document",
    timestamp: Date.parse("2026-07-01T17:00:00Z"),
    changeSize: 10,
    createdAt: "2026-07-01T17:00:00Z",
    ...overrides,
  };
}

describe("lineChangesFromDiff", () => {
  it("splits multi-line insert/delete chunks into one entry per line", () => {
    const diff: DiffChunk[] = [
      { operation: "equal", value: "unchanged" },
      { operation: "insert", value: "line one\nline two" },
      { operation: "delete", value: "removed line" },
    ];
    const lines = lineChangesFromDiff(diff, historyItem({}));
    expect(lines.map((l) => [l.operation, l.text])).toEqual([
      ["insert", "line one"],
      ["insert", "line two"],
      ["delete", "removed line"],
    ]);
  });

  it("attributes every derived line to the triggering event's actor", () => {
    const diff: DiffChunk[] = [{ operation: "insert", value: "hello" }];
    const evt = historyItem({
      name: "Claude Code",
      type: "agent",
      actor: { actorType: "agent", agentId: "agent-1", agentType: "claude-code", modelName: "sonnet", displayName: "Claude Code", cap: "read_write", sessionId: null, humanOwner: null },
    });
    const lines = lineChangesFromDiff(diff, evt);
    expect(lines[0]!.actorId).toBe("agent-1");
    expect(lines[0]!.actorDisplayName).toBe("Claude Code");
  });

  it("falls back to a generated timestamp and 'Unknown' actor when no event is available", () => {
    const diff: DiffChunk[] = [{ operation: "insert", value: "orphan text" }];
    const lines = lineChangesFromDiff(diff, undefined);
    expect(lines[0]!.actor?.displayName).toBe("Unknown");
    expect(lines[0]!.changedAt).toBeTruthy();
  });
});

describe("normalizeBackendLineChanges — reliability against legacy/malformed backend shapes", () => {
  it("passes through well-formed entries unchanged", () => {
    const raw = [
      {
        lineChangeId: "evt-1:0:0",
        operation: "insert",
        text: "hello world",
        changedAt: "2026-07-01T17:00:00Z",
        actor: { actorType: "human", displayName: "Uday" },
        actorId: "user-1",
      },
    ];
    const result = normalizeBackendLineChanges(raw);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ operation: "insert", text: "hello world", actorId: "user-1" });
  });

  it("returns an empty array (never throws) when the value isn't an array at all", () => {
    expect(normalizeBackendLineChanges(undefined)).toEqual([]);
    expect(normalizeBackendLineChanges(null)).toEqual([]);
    expect(normalizeBackendLineChanges("not an array")).toEqual([]);
    expect(normalizeBackendLineChanges({ legacy: "shape" })).toEqual([]);
    expect(normalizeBackendLineChanges(42)).toEqual([]);
  });

  it("drops individual entries missing required fields instead of crashing", () => {
    const raw = [
      { operation: "insert", text: "kept" },
      { operation: "insert" }, // missing text
      { text: "missing operation" },
      { operation: "format", text: "invalid operation value" },
      null,
      "not an object",
      42,
    ];
    const result = normalizeBackendLineChanges(raw);
    expect(result).toHaveLength(1);
    expect(result[0]!.text).toBe("kept");
  });

  it("generates a stable fallback lineChangeId when the backend omits one", () => {
    const raw = [{ operation: "delete", text: "no id here" }];
    const result = normalizeBackendLineChanges(raw);
    expect(result[0]!.lineChangeId).toBe("legacy:0");
  });

  it("defaults changedAt to an empty string rather than undefined so grouping never renders 'undefined'", () => {
    const raw = [{ operation: "insert", text: "no timestamp" }];
    const result = normalizeBackendLineChanges(raw);
    expect(result[0]!.changedAt).toBe("");
  });
});

describe("groupLineChanges", () => {
  it("groups consecutive lines from the same actor/operation/time into one card", () => {
    const lines = lineChangesFromDiff(
      [{ operation: "insert", value: "line one\nline two\nline three" }],
      historyItem({}),
    );
    const groups = groupLineChanges(lines);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.lines).toHaveLength(3);
  });

  it("starts a new group when the actor changes between lines", () => {
    const humanLines = lineChangesFromDiff(
      [{ operation: "insert", value: "human line" }],
      historyItem({ name: "Uday" }),
    );
    const agentLines = lineChangesFromDiff(
      [{ operation: "insert", value: "agent line" }],
      historyItem({
        name: "Claude Code",
        type: "agent",
        actor: { actorType: "agent", agentId: "agent-1", agentType: "claude-code", modelName: null, displayName: "Claude Code", cap: "read_write", sessionId: null, humanOwner: null },
      }),
    );
    const groups = groupLineChanges([...humanLines, ...agentLines]);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.actorType).toBe("human");
    expect(groups[1]!.actorType).toBe("agent");
  });

  it("handles an empty input without error", () => {
    expect(groupLineChanges([])).toEqual([]);
  });
});
