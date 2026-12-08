import React from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AccessControlWorkflow, AgentAccessWorkflow, WorkflowSteps } from "./index.js";

afterEach(cleanup);

describe("WorkflowSteps", () => {
  it("renders an ordered, text-labelled status sequence without interactive controls", () => {
    render(
      <WorkflowSteps
        title="Review flow"
        steps={[
          { id: "one", title: "First", description: "Start here", status: "complete" },
          { id: "two", title: "Second", description: "Continue here", status: "current" },
          { id: "three", title: "Third", description: "Cannot continue", status: "blocked" },
        ]}
      />,
    );
    const workflow = screen.getByRole("region", { name: "Review flow" });
    const items = within(workflow).getAllByRole("listitem");
    expect(items.map((item) => within(item).getByRole("heading").textContent)).toEqual(["First", "Second", "Third"]);
    expect(within(items[0]!).getByText("Complete")).toBeTruthy();
    expect(within(items[1]!).getByText("Current")).toBeTruthy();
    expect(within(items[2]!).getByText("Blocked")).toBeTruthy();
    expect(within(workflow).queryByRole("button")).toBeNull();
  });
});

describe("access workflows", () => {
  it("keeps human roles distinct from agent capabilities", () => {
    render(<AccessControlWorkflow resourceType="folder" resourceLabel="Product plans" />);
    const workflow = screen.getByRole("region", { name: "How access works" });
    expect(screen.getByText(/editor, commenter, or viewer/)).toBeTruthy();
    expect(screen.getByText(/Ownership is managed separately/)).toBeTruthy();
    expect(screen.getByText("Product plans")).toBeTruthy();
    expect(screen.queryByText(/propose-edit access/)).toBeNull();
    expect(within(workflow).queryByText("Upcoming")).toBeNull();
    expect(within(workflow).getAllByRole("listitem")).toHaveLength(3);
  });

  it("makes proposal review the default and explains direct-write gating", () => {
    render(<AgentAccessWorkflow agentName="Security reviewer" resourceLabel="Launch plan" />);
    expect(screen.getByText(/Security reviewer completes authorization/)).toBeTruthy();
    expect(screen.getByText(/read, comment, or propose-edit access/)).toBeTruthy();
    expect(screen.getByText("Propose edits is the recommended review path")).toBeTruthy();
    const directWrite = screen.getByRole("heading", { name: "Edit directly" }).closest("li");
    expect(directWrite).not.toBeNull();
    expect(within(directWrite!).getByText("Not granted by default")).toBeTruthy();
  });

  it("shows direct write only when explicitly enabled", () => {
    render(<AgentAccessWorkflow verifiedDirectWriteGrant />);
    const directWrite = screen.getByRole("heading", { name: "Edit directly" }).closest("li");
    expect(within(directWrite!).getByText("Verified write grant")).toBeTruthy();
  });

  it("does not imply pairing or grant completion by default", () => {
    render(<AgentAccessWorkflow />);
    expect(screen.queryByText("Current")).toBeNull();
    expect(screen.queryByText("Complete")).toBeNull();
    expect(screen.queryByText("Upcoming")).toBeNull();
  });
});

