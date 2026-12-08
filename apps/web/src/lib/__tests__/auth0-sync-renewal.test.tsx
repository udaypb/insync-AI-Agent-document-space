import React, { useEffect } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InsyncAuthProvider, useInsyncAuth } from "../auth-client.js";
import { authFetch, getAccessToken, setAccessTokenProvider } from "../api.js";
import { createSyncAuthenticator } from "../sync-auth.js";

// Only the external SDK boundary is controlled. The application bridge, API
// credential provider and socket authenticator are the production modules.
const sdk = vi.hoisted(() => ({ getAccessTokenSilently: vi.fn() }));
vi.mock("@auth0/auth0-react", () => ({
  Auth0Provider: ({ children }: { children: React.ReactNode }) => children,
  useAuth0: () => ({
    isLoading: false, isAuthenticated: true,
    getAccessTokenSilently: sdk.getAccessTokenSilently,
    loginWithRedirect: vi.fn(), logout: vi.fn(),
  }),
}));

const human = { userId: "verified-human", displayName: "Human Owner", provider: "auth0", email: "human@example.test" };
const pageId = "mounted-editor-audit-session";
function socket() {
  return { readyState: WebSocket.OPEN as WebSocket["readyState"], send: vi.fn(), close: vi.fn() };
}
type Provider = { ws: ReturnType<typeof socket> };
type Authenticator = ReturnType<typeof createSyncAuthenticator>;
function MountedEditor({ provider, onMount }: { provider: Provider; onMount: (auth: Authenticator) => void }) {
  const auth = useInsyncAuth();
  useEffect(() => {
    if (!auth.isRealAuthenticated) return;
    // This matches document-editor's production credential wiring and retains
    // one authenticator/page session while provider.ws changes on reconnect.
    const authentication = createSyncAuthenticator(provider, getAccessToken, pageId);
    onMount(authentication);
    return () => authentication.dispose();
  }, [auth.isRealAuthenticated, provider, onMount]);
  return <output data-testid="identity">{JSON.stringify({ user: auth.user, authenticated: auth.isRealAuthenticated, error: auth.error })}</output>;
}
async function mountEditor() {
  const provider = { ws: socket() };
  const onMount = vi.fn<(auth: Authenticator) => void>();
  render(<InsyncAuthProvider><MountedEditor provider={provider} onMount={onMount} /></InsyncAuthProvider>);
  await waitFor(() => expect(onMount).toHaveBeenCalledTimes(1));
  return { provider, authentication: onMount.mock.calls[0]![0], onMount, identity: screen.getByTestId("identity").textContent };
}
async function connect(authentication: Authenticator) {
  await act(async () => { authentication.onStatus({ status: "connected" }); });
}
function expectFrame(ws: ReturnType<typeof socket>, token: string) {
  expect(ws.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: "auth", token, editorInstanceId: pageId }));
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.stubEnv("NEXT_PUBLIC_AUTH0_DOMAIN", "example.auth0.com");
  vi.stubEnv("NEXT_PUBLIC_AUTH0_CLIENT_ID", "renewal-client");
  vi.stubEnv("NEXT_PUBLIC_AUTH0_AUDIENCE", "https://api.example.test");
  sdk.getAccessTokenSilently.mockReset().mockResolvedValue("initial-access");
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ user: human }), {
    status: 200, headers: { "content-type": "application/json" },
  })));
});
afterEach(() => {
  cleanup();
  // api.ts intentionally has a global provider; never leak this fixture's SDK.
  setAccessTokenProvider(async () => "");
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
  sessionStorage.clear();
});

describe("mounted Auth0 bridge and sync credential renewal", () => {
  it("requests the current SDK credential for each reconnect and API call without remounting the human session", async () => {
    const { provider, authentication, onMount, identity } = await mountEditor();
    expect(sessionStorage.getItem("insync_auth0_api_token_ready")).toBe("true");
    expect(JSON.parse(identity!).user).toEqual(human);
    await connect(authentication);
    expectFrame(provider.ws, "initial-access");

    const old = provider.ws;
    authentication.onStatus({ status: "disconnected" });
    provider.ws = socket();
    sdk.getAccessTokenSilently.mockResolvedValue("renewed-access");
    const before = sdk.getAccessTokenSilently.mock.calls.length;
    await connect(authentication);
    expect(sdk.getAccessTokenSilently).toHaveBeenCalledTimes(before + 1);
    expectFrame(provider.ws, "renewed-access");
    expectFrame(old, "initial-access");
    await authFetch("/api/documents");
    const request = vi.mocked(fetch).mock.calls.at(-1)!;
    expect(new Headers(request[1]?.headers).get("authorization")).toBe("Bearer renewed-access");
    expect(sdk.getAccessTokenSilently).toHaveBeenLastCalledWith({
      authorizationParams: { audience: "https://api.example.test", scope: "openid profile email" },
    });
    expect(onMount).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("identity").textContent).toBe(identity);
    expect(localStorage.getItem("insync_auth_mode")).toBeNull();
  });

  it("contains a renewal rejection without sending stale or stored demo credentials and retries on the same page session", async () => {
    const { provider, authentication, onMount, identity } = await mountEditor();
    await connect(authentication);
    const original = provider.ws;
    // A leftover demo token must never become the fallback for a failed Auth0
    // lookup once the real provider has been installed.
    localStorage.setItem("insync_demo_session_token", "insync_demo_stale");
    authentication.onStatus({ status: "disconnected" });
    provider.ws = socket();
    const denied = provider.ws;
    sdk.getAccessTokenSilently.mockRejectedValue(new Error("login_required"));
    await connect(authentication);
    expect(denied.close).toHaveBeenCalledOnce();
    expect(denied.send).not.toHaveBeenCalled();
    expect(original.close).not.toHaveBeenCalled();
    const before = vi.mocked(fetch).mock.calls.length;
    await expect(authFetch("/api/documents")).rejects.toThrow("login_required");
    expect(fetch).toHaveBeenCalledTimes(before);
    expect(onMount).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("identity").textContent).toBe(identity);
    expect(localStorage.getItem("insync_auth_mode")).toBeNull();

    authentication.onStatus({ status: "disconnected" });
    provider.ws = socket();
    sdk.getAccessTokenSilently.mockResolvedValue("retry-access");
    await connect(authentication);
    expectFrame(provider.ws, "retry-access");
    expect(provider.ws.close).not.toHaveBeenCalled();
    expectFrame(original, "initial-access");
    expect(onMount).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("identity").textContent).toBe(identity);
  });

  it("discards a pending SDK result after editor unmount", async () => {
    const { provider, authentication } = await mountEditor();
    let resolve!: (token: string) => void;
    sdk.getAccessTokenSilently.mockReturnValue(new Promise<string>(yes => { resolve = yes; }));
    await connect(authentication);
    cleanup();
    await act(async () => { resolve("too-late-access"); });
    expect(provider.ws.send).not.toHaveBeenCalled();
    expect(provider.ws.close).not.toHaveBeenCalled();
  });
});
