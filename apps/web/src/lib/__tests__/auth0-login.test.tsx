import React, { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InsyncAuthProvider, useInsyncAuth } from "../auth-client.js";

const auth0 = vi.hoisted(() => ({
  isAuthenticated: false,
  loginWithRedirect: vi.fn(),
  getAccessTokenSilently: vi.fn(),
  logout: vi.fn(),
  onRedirectCallback: null as null | ((appState?: { returnTo?: string }) => void),
}));
const api = vi.hoisted(() => ({
  authFetch: vi.fn(),
  setAccessTokenProvider: vi.fn(),
  activeProvider: null as null | (() => Promise<string>),
  tokens: [] as string[],
}));

vi.mock("@auth0/auth0-react", () => ({
  Auth0Provider: ({ children, onRedirectCallback }: {
    children: React.ReactNode;
    onRedirectCallback: (appState?: { returnTo?: string }) => void;
  }) => {
    auth0.onRedirectCallback = onRedirectCallback;
    return children;
  },
  useAuth0: () => ({
    isLoading: false,
    isAuthenticated: auth0.isAuthenticated,
    loginWithRedirect: auth0.loginWithRedirect,
    getAccessTokenSilently: auth0.getAccessTokenSilently,
    logout: auth0.logout,
  }),
}));

vi.mock("../api.js", () => ({
  authFetch: api.authFetch,
  setAccessTokenProvider: api.setAccessTokenProvider,
}));

function LoginControl() {
  const auth = useInsyncAuth();
  const [error, setError] = useState("");
  return (
    <>
      <button type="button" onClick={() => void auth.login("/dashboard").catch((cause: Error) => setError(cause.message))}>
        Sign in
      </button>
      <span data-testid="provider">{auth.user?.provider ?? "none"}</span>
      <span data-testid="authenticated">{String(auth.isAuthenticated)}</span>
      <span data-testid="real-authenticated">{String(auth.isRealAuthenticated)}</span>
      <span data-testid="auth-error">{auth.error ?? "none"}</span>
      {error && <p role="alert">{error}</p>}
    </>
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("insync_auth_mode", "demo");
  localStorage.setItem("insync_demo_session_token", "insync_demo_existing-secret");
  vi.stubEnv("NEXT_PUBLIC_AUTH0_DOMAIN", "example.auth0.com");
  vi.stubEnv("NEXT_PUBLIC_AUTH0_CLIENT_ID", "test-client");
  auth0.loginWithRedirect.mockReset();
  auth0.isAuthenticated = false;
  auth0.getAccessTokenSilently.mockReset();
  auth0.getAccessTokenSilently.mockResolvedValue("auth0-access");
  auth0.logout.mockReset();
  auth0.onRedirectCallback = null;
  api.tokens = [];
  api.activeProvider = null;
  api.authFetch.mockReset().mockImplementation(async () => {
    const token = await api.activeProvider?.() ?? "";
    api.tokens.push(token);
    return {
      ok: true,
      json: async () => ({ user: { userId: "demo-user", displayName: "Demo User", provider: "demo" } }),
    };
  });
  api.setAccessTokenProvider.mockReset().mockImplementation((provider: () => Promise<string>) => {
    api.activeProvider = provider;
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("Auth0 sign-in from demo", () => {
  it("preserves the demo session and reports a redirect failure without navigating to demo", async () => {
    auth0.loginWithRedirect.mockRejectedValue(new Error("Auth0 unavailable"));
    render(<InsyncAuthProvider><LoginControl /></InsyncAuthProvider>);

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Auth0 unavailable");
    expect(auth0.loginWithRedirect).toHaveBeenCalledWith(expect.objectContaining({ appState: { returnTo: "/dashboard" } }));
    expect(localStorage.getItem("insync_auth_mode")).toBe("demo");
    expect(localStorage.getItem("insync_demo_session_token")).toBe("insync_demo_existing-secret");
    expect(screen.getByTestId("provider").textContent).toBe("demo");
  });

  it("preserves the demo session after an Auth0 callback when the API rejects the Auth0 token", async () => {
    auth0.loginWithRedirect.mockResolvedValue(undefined);
    api.authFetch.mockImplementation(async () => {
      const token = await api.activeProvider?.() ?? "";
      api.tokens.push(token);
      if (token === "auth0-access") {
        return { ok: false, status: 401, json: async () => ({ error: "invalid_auth_token" }) };
      }
      return {
        ok: true,
        json: async () => ({ user: { userId: "demo-user", displayName: "Demo User", provider: "demo" } }),
      };
    });
    render(<InsyncAuthProvider><LoginControl /></InsyncAuthProvider>);

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(auth0.loginWithRedirect).toHaveBeenCalledTimes(1));
    expect(localStorage.getItem("insync_demo_session_token")).toBe("insync_demo_existing-secret");

    auth0.isAuthenticated = true;
    act(() => auth0.onRedirectCallback?.({ returnTo: "/dashboard" }));

    await waitFor(() => expect(screen.getByTestId("auth-error").textContent).toContain("invalid_auth_token"));
    expect(api.tokens.at(-1)).toBe("auth0-access");
    expect(localStorage.getItem("insync_auth_mode")).toBe("demo");
    expect(localStorage.getItem("insync_demo_session_token")).toBe("insync_demo_existing-secret");
    expect(screen.getByTestId("provider").textContent).toBe("none");
    expect(screen.getByTestId("authenticated").textContent).toBe("false");
    expect(screen.getByTestId("real-authenticated").textContent).toBe("false");
  });

  it("clears the demo session only after the API verifies an Auth0 identity", async () => {
    auth0.loginWithRedirect.mockResolvedValue(undefined);
    api.authFetch.mockImplementation(async () => {
      const token = await api.activeProvider?.() ?? "";
      api.tokens.push(token);
      return {
        ok: true,
        json: async () => ({ user: token === "auth0-access"
          ? { userId: "real-user", displayName: "Real User", provider: "auth0" }
          : { userId: "demo-user", displayName: "Demo User", provider: "demo" } }),
      };
    });
    render(<InsyncAuthProvider><LoginControl /></InsyncAuthProvider>);

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => expect(auth0.loginWithRedirect).toHaveBeenCalledTimes(1));
    expect(localStorage.getItem("insync_demo_session_token")).toBe("insync_demo_existing-secret");

    auth0.isAuthenticated = true;
    act(() => auth0.onRedirectCallback?.({ returnTo: "/dashboard" }));

    await waitFor(() => expect(screen.getByTestId("real-authenticated").textContent).toBe("true"));
    expect(api.tokens.at(-1)).toBe("auth0-access");
    expect(localStorage.getItem("insync_auth_mode")).toBeNull();
    expect(localStorage.getItem("insync_demo_session_token")).toBeNull();
    expect(screen.getByTestId("provider").textContent).toBe("auth0");
  });

  it("retains the demo token if real sign-in is not configured", async () => {
    vi.stubEnv("NEXT_PUBLIC_AUTH0_DOMAIN", "");
    vi.stubEnv("NEXT_PUBLIC_AUTH0_CLIENT_ID", "");
    render(<InsyncAuthProvider><LoginControl /></InsyncAuthProvider>);

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect((await screen.findByRole("alert")).textContent).toContain("Real sign-in is not configured");
    expect(localStorage.getItem("insync_auth_mode")).toBe("demo");
    expect(localStorage.getItem("insync_demo_session_token")).toBe("insync_demo_existing-secret");
    expect(auth0.loginWithRedirect).not.toHaveBeenCalled();
  });
});
