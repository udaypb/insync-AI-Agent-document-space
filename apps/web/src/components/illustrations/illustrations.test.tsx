import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AccessControlIllustration, AgentAccessIllustration } from "./index.js";

afterEach(cleanup);

describe("workflow illustrations", () => {
  it("is decorative when no accessible title is provided", () => {
    const { container } = render(<AccessControlIllustration className="example" />);
    const svg = container.querySelector("svg");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
    expect(svg?.getAttribute("role")).toBeNull();
    expect(svg?.classList.contains("example")).toBe(true);
    expect(svg?.getAttribute("focusable")).toBe("false");
  });

  it("exposes a title and description when the illustration is meaningful", () => {
    render(
      <AgentAccessIllustration
        title="Agent access path"
        description="An identified agent receives a scoped grant before proposing a document edit."
      />,
    );
    const image = screen.getByRole("img", { name: /Agent access path/ });
    expect(image.getAttribute("aria-hidden")).toBeNull();
    expect(image.querySelector("desc")?.textContent).toContain("scoped grant");
  });

  it("creates unique SVG definition identifiers for repeated instances", () => {
    const { container } = render(
      <>
        <AgentAccessIllustration />
        <AgentAccessIllustration />
      </>,
    );
    const markerIds = Array.from(container.querySelectorAll("marker")).map((marker) => marker.id);
    expect(markerIds).toHaveLength(2);
    expect(new Set(markerIds).size).toBe(2);
  });
});

