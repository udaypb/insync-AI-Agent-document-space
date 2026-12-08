import { describe, expect, it } from "vitest";
import { isOpaqueAgentLabel, safeAgentLabel } from "./agent-label.js";

describe("agent display labels", () => {
  it("hides generated client and connection identifiers", () => {
    expect(safeAgentLabel(["insync_client_Z22OF3JO29MRnKEA29LAi8fi"], "AI agent")).toBe("AI agent");
    expect(safeAgentLabel(["conn-123456abcdef", "Claude Code"], "AI agent")).toBe("Claude Code");
    expect(safeAgentLabel(["legacy-client-token", "ChatGPT"], "AI agent", "legacy-client-token")).toBe("ChatGPT");
  });

  it("keeps deliberate human-readable persona names", () => {
    expect(isOpaqueAgentLabel("Claude-Code Reviewer")).toBe(false);
    expect(safeAgentLabel(["Launch Reviewer"], "AI agent")).toBe("Launch Reviewer");
  });
});
