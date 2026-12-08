import { describe, expect, it } from "vitest";
import { buildOutlineHeadings, getDocumentOutlineLeft } from "../document-outline.js";

describe("buildOutlineHeadings", () => {
  it("keeps an unparented heading at the root regardless of its HTML level", () => {
    const headings = buildOutlineHeadings([
      { level: 2, text: "Overview" },
      { level: 2, text: "Delivery" },
    ]);

    expect(headings.map((heading) => heading.depth)).toEqual([1, 1]);
  });

  it("indents headings only beneath a preceding parent", () => {
    const headings = buildOutlineHeadings([
      { level: 2, text: "Overview" },
      { level: 3, text: "Details" },
      { level: 4, text: "Constraints" },
      { level: 2, text: "Delivery" },
      { level: 4, text: "Timing" },
    ]);

    expect(headings.map((heading) => heading.depth)).toEqual([1, 2, 3, 1, 2]);
  });

  it("resets hierarchy when a higher-level heading appears", () => {
    const headings = buildOutlineHeadings([
      { level: 3, text: "Initial" },
      { level: 4, text: "Child" },
      { level: 1, text: "New root" },
      { level: 2, text: "New child" },
    ]);

    expect(headings.map((heading) => heading.depth)).toEqual([1, 2, 1, 2]);
  });
});

describe("getDocumentOutlineLeft", () => {
  it("anchors the collapsed outline rail beside the editor canvas", () => {
    const left = getDocumentOutlineLeft({ canvasLeft: 360, viewportWidth: 1440 });
    expect(left).toBe(252);
    expect(360 - (left! + 36)).toBe(72);
  });

  it("hides the rail when its reading gutter cannot fit", () => {
    expect(getDocumentOutlineLeft({ canvasLeft: 70, viewportWidth: 1440 })).toBeNull();
  });

  it.each([
    { canvasLeft: 56, viewportWidth: 1440 },
    { canvasLeft: 52, viewportWidth: 1024 },
    { canvasLeft: 20, viewportWidth: 901 },
  ])("hides the track instead of crowding the canvas at $viewportWidth px", ({ canvasLeft, viewportWidth }) => {
    const left = getDocumentOutlineLeft({ canvasLeft, viewportWidth });

    expect(left).toBeNull();
  });

  it("shows the rail only when the full gap fits", () => {
    expect(getDocumentOutlineLeft({ canvasLeft: 107, viewportWidth: 1440 })).toBeNull();
    expect(getDocumentOutlineLeft({ canvasLeft: 108, viewportWidth: 1440 })).toBe(0);
  });

  it("follows canvas movement without a viewport resize", () => {
    const positions = [294, 204, 56].map((canvasLeft) =>
      getDocumentOutlineLeft({ canvasLeft, viewportWidth: 1440 }),
    );

    expect(positions).toEqual([186, 96, null]);
  });

  it("keeps the expanded panel inside the right viewport edge", () => {
    expect(
      getDocumentOutlineLeft({
        canvasLeft: 3000,
        viewportWidth: 500,
        viewportGap: 32,
      }),
    ).toBe(240);
  });
});
