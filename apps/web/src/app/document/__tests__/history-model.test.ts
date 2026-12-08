import { describe, expect, it } from "vitest";
import { buildHistoryList, type AuditHistoryEvent } from "../history-model.js";

function event(overrides: Partial<AuditHistoryEvent>): AuditHistoryEvent {
  return {
    id: "event-1",
    actorType: "human",
    actorId: "user-1",
    name: "user-1",
    action: "Edited the document.",
    createdAt: "2026-07-01T17:00:00Z",
    status: "done",
    ...overrides,
  };
}

describe("buildHistoryList", () => {
  it("keeps an accepted agent proposal's applied diff as its own human decision operation", () => {
    const rows = buildHistoryList([
      event({
        id: "accepted", eventType: "block.proposal.accepted", actorType: "human",
        createdAt: "2026-07-01T17:01:00Z",
        payload: { proposalId: "proposal-1", proposerActor: { actorType: "agent", agentId: "agent-1", displayName: "Research Agent" } },
        diff: [{ operation: "insert", value: "Security Review\n", newIndex: 3 }],
      }),
      event({ id: "proposed", eventType: "block.proposed", actorType: "agent", createdAt: "2026-07-01T17:00:00Z", payload: { proposalId: "proposal-1" } }),
    ], []);
    expect(rows.find((row) => row.id === "accepted")?.diff?.[0]?.value).toBe("Security Review\n");
    expect(rows.find((row) => row.id === "accepted")?.agentProvenanceRole).toBe("proposer");
    expect(rows.find((row) => row.id === "accepted")?.relatedAgentId).toBe("agent-1");
  });

  it("hides pending and cancelled rows but retains completed and legacy rows", () => {
    const legacy = event({ id: "legacy" });
    delete legacy.status;
    const rows = buildHistoryList([
      event({ id: "live", status: "live" }),
      event({ id: "cancelled", status: "cancelled" }),
      event({ id: "done", status: "done" }),
      legacy,
    ], []);
    expect(rows.map((row) => row.id).sort()).toEqual(["done", "legacy"]);
  });

  it("sorts and displays a bucket by its latest edit time", () => {
    const rows = buildHistoryList([
      event({ id: "updated", lastEditedAt: "2026-07-01T17:05:00Z" }),
      event({ id: "newer-created", createdAt: "2026-07-01T17:02:00Z" }),
    ], []);
    expect(rows[0]!.id).toBe("updated");
    expect(rows[0]!.timestamp).toBe(Date.parse("2026-07-01T17:05:00Z"));
  });

  it("uses the local friendly name only for the authenticated current actor", () => {
    const rows = buildHistoryList(
      [event({ actorId: "user-1", name: "user-1" })],
      [],
      "user-1",
      "Uday",
    );
    expect(rows[0]!.name).toBe("You");
    expect(buildHistoryList([event({})], [], "user-1", null)[0]!.name).toBe("You");
    const legacySessionEvent = event({ name: "sess-abc…" });
    delete legacySessionEvent.actorId;
    expect(
      buildHistoryList(
        [legacySessionEvent],
        [],
        "user-1",
        null,
        "sess-abcdef",
      )[0]!.name,
    ).toBe("You");
  });

  it("uses canonical actor identity to show current human events as You", () => {
    const canonicalOnlyEvent = event({
      name: "Demo User 126D",
      actor: { actorType: "human", userId: "user-1", displayName: "Demo User 126D" },
    });
    delete canonicalOnlyEvent.actorId;
    const rows = buildHistoryList(
      [canonicalOnlyEvent],
      [],
      "user-1",
      "Demo User 126D",
    );
    expect(rows[0]!.name).toBe("You");
  });

  it("excludes access-control audit rows from editor content history", () => {
    const rows = buildHistoryList([
      event({ id: "share", eventType: "document.shared", action: "Shared the document." }),
      event({ id: "token-created", eventType: "mcp.token.created", action: "Created MCP token." }),
      event({ id: "token-revoked", eventType: "mcp.token.revoked", action: "Revoked MCP token." }),
      event({ id: "permission", eventType: "permission.changed", action: "Changed permissions." }),
      event({ id: "grant", eventType: "grant.created", action: "Granted access." }),
      event({ id: "edit", eventType: "document.edit", action: "Edited the document." }),
    ], []);
    expect(rows.map(row => row.id)).toEqual(["edit"]);
  });

  it("prefers canonical actor display names over raw stored event names", () => {
    const rows = buildHistoryList([
      event({
        id: "comment",
        eventType: "comment.created",
        actorId: "user-random",
        name: "user-random",
        actor: { actorType: "human", userId: "user-random", displayName: "Uday Patel" },
      }),
      event({
        id: "agent-comment",
        actorType: "agent",
        actorId: "doclink:comment:doc-1",
        name: "doclink:comment:doc-1",
        actor: {
          actorType: "agent",
          agentId: "doclink:comment:doc-1",
          agentType: "codex",
          modelName: "gpt-5.6",
          displayName: "Codex Agent",
          cap: "comment",
          sessionId: null,
          humanOwner: null,
        },
      }),
    ], []);
    expect(rows.find(row => row.id === "comment")!.name).toBe("Uday Patel");
    expect(rows.find(row => row.id === "agent-comment")!.name).toBe("Codex Agent");
  });

  it("keeps the agent persona and integration recorded at event time", () => {
    const rows = buildHistoryList([
      event({
        actorType: "agent",
        actorId: "prof-old",
        name: "Old name",
        actor: {
          actorType: "agent", agentId: "prof-old", agentType: "mcp", modelName: null,
          displayName: "Research persona", cap: "comment", sessionId: null, humanOwner: null,
          connectionId: "conn-123", agentProfileId: "prof-old", personaName: "Research persona", integrationType: "connector",
          connectionCreatedAt: "2026-06-01T00:00:00Z",
        },
      }),
    ], [{ type: "agent", id: "prof-old", agentName: "Renamed persona" }]);

    expect(rows[0]!.name).toBe("Research persona");
    expect(rows[0]!.connectionId).toBe("conn-123");
    expect(rows[0]!.connectionCreatedAt).toBe("2026-06-01T00:00:00Z");
    expect(rows[0]!.agentProfileId).toBe("prof-old");
    expect(rows[0]!.personaName).toBe("Research persona");
    expect(rows[0]!.integrationType).toBe("connector");
  });

  it("does not show a legacy client ID as the agent's name", () => {
    const rows = buildHistoryList([event({
      actorType: "agent", actorId: "prof-old", name: "insync_client_old",
      actor: {
        actorType: "agent", agentId: "prof-old", agentType: "mcp", modelName: null,
        displayName: "insync_client_old", cap: "comment", sessionId: null, humanOwner: null,
        connectionId: "conn-old", agentProfileId: "prof-old", personaName: "insync_client_old",
      },
    })], []);
    expect(rows[0]!.name).toBe("AI agent");
    expect(rows[0]!.connectionId).toBe("conn-old");
  });

  it("marks historical agent provenance unavailable without inventing an integration", () => {
    const rows = buildHistoryList([event({ actorType: "agent", actorId: "legacy", name: "Legacy Agent" })], []);
    expect(rows[0]!.connectionId).toBeNull();
    expect(rows[0]!.agentProfileId).toBeNull();
    expect(rows[0]!.integrationType).toBe("legacy");
  });

  it("keeps the original agent persona on a human proposal decision", () => {
    const rows = buildHistoryList([event({
      eventType: "block.proposal.accepted",
      payload: { proposerActor: {
        actorType: "agent", agentId: "prof-1", displayName: "Research persona",
        connectionId: "conn-1", connectionCreatedAt: "2026-06-01T00:00:00Z",
        agentProfileId: "prof-1", personaName: "Research persona", integrationType: "connector",
      } },
    })], []);
    expect(rows[0]!.type).toBe("human");
    expect(rows[0]!.agentProvenanceRole).toBe("proposer");
    expect(rows[0]!.agentProfileId).toBe("prof-1");
    expect(rows[0]!.connectionId).toBe("conn-1");
  });

  it("does not leak generated demo user ids for human content edits", () => {
    const rows = buildHistoryList([
      event({
        id: "content-edit",
        actorId: "user-tfqrv4lv",
        name: "user-tfqrv4lv",
        action: 'Added: "This is the same sentence"',
        diff: [{ operation: "insert", value: "This is the same sentence" }],
      }),
    ], [], "user-current", null);
    expect(rows[0]!.name).toBe("You");
  });

  it("normalizes legacy event names into consistent labels", () => {
    const rows = buildHistoryList([
      event({ id: "comment", eventType: "comment.created", action: "comment created" }),
      event({ id: "proposal", eventType: "block.proposed", action: "block proposed" }),
      event({ id: "accepted", eventType: "proposed_edit.accepted", action: "accepted" }),
      event({ id: "format", eventType: "document.format.changed", action: "format" }),
      event({ id: "direct-write", eventType: "mcp.direct_write", action: "edit" }),
    ], []);
    const labels = Object.fromEntries(rows.map(row => [row.id, row.actionLabel]));
    expect(labels.comment).toBe("Added a comment");
    expect(labels.proposal).toBe("Proposed an edit");
    expect(labels.accepted).toBe("Accepted proposal");
    expect(labels.format).toBe("Changed formatting");
    expect(labels["direct-write"]).toBe("Agent wrote directly");
  });

  it("surfaces comment audit payloads as readable history previews", () => {
    const rows = buildHistoryList([
      event({
        id: "comment-preview",
        eventType: "comment.created",
        action: "Added a comment.",
        payload: {
          commentId: "comment-1",
          bodyExcerpt: "Add a security review checklist before launch.",
          quotedText: "Connect MCP agent",
        },
      }),
    ], []);

    expect(rows[0]!.eventKindLabel).toBe("Comment");
    expect(rows[0]!.previewLabel).toBe("Comment");
    expect(rows[0]!.preview).toBe("Add a security review checklist before launch.");
  });

  it("surfaces comment audit payloads as readable history previews", () => {
    const rows = buildHistoryList([
      event({
        id: "comment-preview",
        eventType: "comment.created",
        action: "Added a comment.",
        payload: {
          commentId: "comment-1",
          bodyExcerpt: "Add a security review checklist before launch.",
          quotedText: "Connect MCP agent",
        },
      }),
    ], []);

    expect(rows[0]!.eventKindLabel).toBe("Comment");
    expect(rows[0]!.previewLabel).toBe("Comment");
    expect(rows[0]!.preview).toBe("Add a security review checklist before launch.");
  });

  it("computes changed character count from non-context diff chunks", () => {
    const rows = buildHistoryList([
      event({
        id: "big",
        diff: [
          { operation: "equal", value: "unchanged" },
          { operation: "insert", value: "12345" },
          { operation: "delete", value: "123" },
        ],
      }),
      event({ id: "metadata-only" }),
    ], []);
    expect(rows.find(row => row.id === "big")!.changeSize).toBe(8);
    expect(rows.find(row => row.id === "metadata-only")!.changeSize).toBe(0);
  });

  it("uses the current edit action for snippets instead of stale diff chunks", () => {
    const rows = buildHistoryList([
      event({
        id: "stale-diff",
        action: 'Added: "new line with different content"',
        diff: [
          { operation: "insert", value: "old history content" },
          { operation: "insert", value: "new line with different content" },
        ],
      }),
    ], []);

    expect(rows[0]!.snippet).toBe("new line with different content");
    expect(rows[0]!.preview).toBe("new line with different content");
  });

  it("falls back to the latest inserted diff hunk when no action snippet exists", () => {
    const rows = buildHistoryList([
      event({
        id: "diff-only",
        action: "Edited the document.",
        diff: [
          { operation: "insert", value: "old history content" },
          { operation: "equal", value: "middle" },
          { operation: "insert", value: "new line with different content" },
        ],
      }),
    ], []);

    expect(rows[0]!.snippet).toBe("new line with different content");
    expect(rows[0]!.preview).toBe("new line with different content");
  });
});
