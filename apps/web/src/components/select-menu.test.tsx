import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SelectMenu } from "./select-menu.js";

const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalScrollHeight) Object.defineProperty(HTMLElement.prototype, "scrollHeight", originalScrollHeight);
  else delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
});

describe("SelectMenu placement", () => {
  it("keeps a long portaled menu inside a narrow viewport and flips above the bottom edge", async () => {
    vi.stubGlobal("innerWidth", 320);
    vi.stubGlobal("innerHeight", 640);
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 300 });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("selectMenu")) return { left: 42, right: 256, top: 500, bottom: 532, width: 214, height: 32 } as DOMRect;
      if (this.classList.contains("accessMenu--portal")) return { left: 12, right: 300, top: 196, bottom: 496, width: 288, height: 300 } as DOMRect;
      return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 } as DOMRect;
    });

    render(<SelectMenu value="all" options={[{ value: "all", label: "All personas" }, { value: "long", label: "A very long persona name that needs the full menu width" }]} onChange={() => {}} ariaLabel="Filter by persona" />);
    fireEvent.click(screen.getByRole("button", { name: "Filter by persona" }));
    const menu = await screen.findByRole("listbox");
    await waitFor(() => {
      expect(menu.style.left).toBe("20px");
      expect(menu.style.top).toBe("196px");
    });
    expect(Number.parseInt(menu.style.left, 10) + 288).toBeLessThanOrEqual(320 - 12);
  });
});
