import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AuthCallbackPage from "./page.js";

const state = vi.hoisted(() => ({
  replace: vi.fn(),
  takeAuth0ReturnTo: vi.fn(),
  auth: {
    isLoading: true,
    isAuthenticated: true,
    user: { provider: "demo" },
    error: null as string | null,
    isRealAuthenticated: false,
    realAuthError: null as string | null,
    login: vi.fn(),
    startDemo: vi.fn(),
  },
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: state.replace }) }));
vi.mock("../../../lib/auth-client.js", () => ({
  useInsyncAuth: () => state.auth,
  takeAuth0ReturnTo: state.takeAuth0ReturnTo,
}));
vi.mock("../../../components/ui/index.js", () => ({
  Button: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>{children}</button>
  ),
}));

beforeEach(() => {
  state.replace.mockReset();
  state.takeAuth0ReturnTo.mockReset().mockReturnValue("/document/doc-1");
  state.auth.isLoading = true;
  state.auth.isAuthenticated = true;
  state.auth.user = { provider: "demo" };
  state.auth.error = null;
  state.auth.isRealAuthenticated = false;
  state.auth.realAuthError = null;
});
afterEach(cleanup);

describe("Auth0 callback", () => {
  it("does not accept demo authentication while Auth0 is pending or after it fails", () => {
    const { rerender } = render(<AuthCallbackPage />);
    expect(screen.getByText("Completing sign in...")).toBeTruthy();
    expect(state.replace).not.toHaveBeenCalled();

    state.auth.isLoading = false;
    rerender(<AuthCallbackPage />);
    expect(screen.getByText("Completing sign in...")).toBeTruthy();
    expect(state.replace).not.toHaveBeenCalled();

    state.auth.error = "Auth0 unavailable";
    state.auth.realAuthError = "Auth0 unavailable";
    rerender(<AuthCallbackPage />);

    expect(screen.getByText("Sign in could not be completed")).toBeTruthy();
    expect(screen.getByText("Auth0 unavailable")).toBeTruthy();
    expect(state.replace).not.toHaveBeenCalled();
  });

  it("navigates to the requested page only after a real Auth0 identity is verified", () => {
    state.auth.isLoading = false;
    state.auth.isRealAuthenticated = true;
    state.auth.user = { provider: "auth0" };
    render(<AuthCallbackPage />);

    expect(state.takeAuth0ReturnTo).toHaveBeenCalledTimes(1);
    expect(state.replace).toHaveBeenCalledWith("/document/doc-1");
  });
});
