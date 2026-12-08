import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AuditDiffView } from "../audit-diff-view.js";
import type { HistoryItem } from "../history-model.js";

afterEach(cleanup);

const edit: HistoryItem = {
  id: "edit-1", type: "agent", name: "Research Agent", actorId: "agent-1",
  actor: { actorType: "agent", agentId: "agent-1", agentType: "mcp", modelName: null, displayName: "Research Agent", cap: "write", sessionId: null, humanOwner: null },
  time: "1m ago", exactTime: "Dec 6, 2026, 10:42 AM", isoTime: "2026-12-06T18:42:00Z",
  action: "Agent wrote directly.", actionLabel: "Agent wrote directly", eventKindLabel: "Agent",
  timestamp: Date.parse("2026-12-06T18:42:00Z"), createdAt: "2026-12-06T18:42:00Z", changeSize: 8,
  eventType: "mcp.direct_write",
  diff: [
    { operation: "delete", value: "old text\n", oldIndex: 0 },
    { operation: "insert", value: "new text\n", newIndex: 0 },
  ],
};

describe("AuditDiffView", () => {
  it("shows event changes without a time tag and switches layouts from one source", () => {
    render(<AuditDiffView selection={{ kind: "event", id: "edit-1" }} events={[edit]} sourceFor={(event) => event} onClose={() => {}} />);
    expect(screen.getByLabelText("Inline document diff").textContent).toContain("new text");
    expect(screen.queryByText(edit.exactTime)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Side by side" }));
    const split = screen.getByLabelText("Before and after document diff");
    expect(split.textContent).toContain("old text");
    expect(split.textContent).toContain("new text");
  });

  it("shows each agent operation time and never fabricates a legacy diff", () => {
    const legacy: HistoryItem = { ...edit, id: "old" };
    delete legacy.diff;
    render(<AuditDiffView selection={{ kind: "agent", id: "agent:agent-1", name: "Research Agent" }} events={[edit, legacy]} sourceFor={(event) => event} onClose={() => {}} />);
    expect(screen.getAllByText(edit.exactTime)).toHaveLength(2);
    expect(screen.getByText("Precise text changes were not recorded for this operation.")).toBeTruthy();
  });

  it("explains when a recorded operation exceeds the diff size cap", () => {
    const large: HistoryItem = { ...edit, diffDetail: "size_limit" };
    delete large.diff;
    render(<AuditDiffView selection={{ kind: "event", id: "edit-1" }} events={[large]} sourceFor={(event) => event} onClose={() => {}} />);
    expect(screen.getByText("This operation was too large to store a precise text diff.")).toBeTruthy();
  });

  it("distinguishes a verified no-op from missing history detail", () => {
    render(<AuditDiffView selection={{ kind: "event", id: "edit-1" }} events={[{ ...edit, diff: [], diffDetail: "complete" }]} sourceFor={(event) => event} onClose={() => {}} />);
    expect(screen.getByText("No text changed in this operation.")).toBeTruthy();
  });
});
