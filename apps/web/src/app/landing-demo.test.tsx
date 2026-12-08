import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import LandingPage from "./page.js";

const state = vi.hoisted(() => ({
  startDemo: vi.fn(),
  login: vi.fn(),
  push: vi.fn(),
  isAuthenticated: false,
  user: null as { provider: string } | null,
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: state.push }) }));
vi.mock("../lib/auth-client.js", () => ({
  useInsyncAuth: () => ({
    isAuthenticated: state.isAuthenticated,
    user: state.user,
    login: state.login,
    startDemo: state.startDemo,
  }),
}));
vi.mock("../components/ui/index.js", () => ({
  Button: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) =>
    <button type="button" onClick={onClick}>{children}</button>,
}));
vi.mock("./about/AccessControlDemo.js", () => ({ AccessControlDemo: () => null }));
vi.mock("./about/MCPTypingDemo.js", () => ({ MCPTypingDemo: () => null }));
vi.mock("./about/DocTypingDemo.js", () => ({ DocTypingDemo: () => null }));
vi.mock("./about/LiveAnnotations.js", () => ({ LiveAnnotations: () => null }));

beforeEach(() => {
  state.startDemo.mockReset().mockResolvedValue(undefined);
  state.login.mockReset().mockResolvedValue(undefined);
  state.push.mockReset();
  state.isAuthenticated = false;
  state.user = null;
});
afterEach(cleanup);

describe("landing demo entry", () => {
  it("starts real sign-in rather than opening the demo dashboard for an authenticated demo user", async () => {
    state.isAuthenticated = true;
    state.user = { provider: "demo" };
    render(<LandingPage />);

    fireEvent.click(screen.getByRole("button", { name: "Create Account or Login" }));

    await waitFor(() => expect(state.login).toHaveBeenCalledWith("/dashboard"));
    expect(state.push).not.toHaveBeenCalled();
    expect(state.startDemo).not.toHaveBeenCalled();
  });

  it("starts real sign-in when there is no authenticated account", async () => {
    render(<LandingPage />);

    fireEvent.click(screen.getByRole("button", { name: "Create Account or Login" }));

    await waitFor(() => expect(state.login).toHaveBeenCalledWith("/dashboard"));
    expect(state.push).not.toHaveBeenCalled();
    expect(state.startDemo).not.toHaveBeenCalled();
  });

  it("only opens the dashboard directly for an authenticated Auth0 account", () => {
    state.isAuthenticated = true;
    state.user = { provider: "auth0" };
    render(<LandingPage />);

    fireEvent.click(screen.getByRole("button", { name: "Create Account or Login" }));

    expect(state.push).toHaveBeenCalledWith("/dashboard");
    expect(state.login).not.toHaveBeenCalled();
    expect(state.startDemo).not.toHaveBeenCalled();
  });

  it("shows a sign-in error without starting demo or navigating when real auth is unavailable", async () => {
    state.login.mockRejectedValue(new Error("Real sign-in is not configured"));
    render(<LandingPage />);

    fireEvent.click(screen.getByRole("button", { name: "Create Account or Login" }));

    expect((await screen.findByRole("alert")).textContent).toContain("Real sign-in is not configured");
    expect(state.push).not.toHaveBeenCalled();
    expect(state.startDemo).not.toHaveBeenCalled();
  });

  it("bootstraps a demo session from both workspace buttons", async () => {
    render(<LandingPage />);
    const buttons = screen.getAllByRole("button", { name: /Open demo workspace/i });
    expect(buttons).toHaveLength(2);

    fireEvent.click(buttons[0]!);
    fireEvent.click(buttons[1]!);

    await waitFor(() => expect(state.startDemo).toHaveBeenCalledTimes(2));
    expect(state.push).not.toHaveBeenCalled();
  });
});
