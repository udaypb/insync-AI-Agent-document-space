"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Auth0Provider, useAuth0 } from "@auth0/auth0-react";
import { authFetch, setAccessTokenProvider } from "./api.js";

export type CurrentUser = {
  userId: string;
  email: string;
  displayName: string;
  avatarUrl?: string;
  provider: string;
  onboardingCompleted?: boolean;
  preferences?: UserPreferences;
};

export type UserPreferences = {
  defaultDocumentView?: "rich_text" | "markdown";
  agentSuggestionMode?: "review_first" | "comments_only";
  emailDigest?: "none" | "daily" | "weekly";
};

type AuthState = {
  isLoading: boolean;
  isAuthenticated: boolean;
  isRealAuthenticated: boolean;
  realAuthError: string | null;
  user: CurrentUser | null;
  error: string | null;
  login: (returnTo?: string) => Promise<void>;
  startDemo: () => Promise<void>;
  logout: () => Promise<void>;
  getAccessToken: () => Promise<string>;
  updateProfile: (profile: { displayName: string; preferences: UserPreferences }) => Promise<CurrentUser>;
};

const AuthContext = createContext<AuthState | null>(null);

const provider = process.env.NEXT_PUBLIC_AUTH_PROVIDER ?? "dev";
const demoModeKey = "insync_auth_mode";
const demoTokenKey = "insync_demo_session_token";
const legacyDemoTokenKey = "insync_dev_auth_token";
const demoTokenPrefix = "insync_demo_";
const auth0ApiTokenCacheKey = "insync_auth0_api_token_ready";
const auth0SignInCompletedEvent = "insync:auth0-sign-in-completed";
const auth0CallbackPendingKey = "insync_auth0_callback_pending";
const auth0ReturnToKey = "insync_auth0_return_to";
const DEV_AUTH_UNAVAILABLE_MESSAGE =
  "Real sign-in is not configured for this environment. Configure Auth0 to enable Login/Create Account, or choose Open demo workspace.";
const LEGACY_DEMO_MESSAGE =
  "This older demo session cannot be verified. Open a new demo workspace; existing demo documents need a separate recovery step.";

function hasLegacyDemoSession() {
  return typeof window !== "undefined"
    && window.localStorage.getItem(demoModeKey) === "demo"
    && Boolean(window.localStorage.getItem(legacyDemoTokenKey))
    && !getDemoToken();
}

export function clearDemoSession() {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(demoModeKey);
  window.localStorage.removeItem(demoTokenKey);
}

function safeAuth0ReturnTo(target: string | undefined) {
  return target?.startsWith("/") && !target.startsWith("//") && !target.includes("\\") ? target : "/dashboard";
}

export function takeAuth0ReturnTo() {
  if (typeof window === "undefined") return "/dashboard";
  const target = window.sessionStorage.getItem(auth0ReturnToKey) ?? undefined;
  window.sessionStorage.removeItem(auth0ReturnToKey);
  return safeAuth0ReturnTo(target);
}

async function authErrorFromResponse(response: Response): Promise<Error> {
  try {
    const payload = await response.json() as { error?: string; message?: string };
    const code = payload.error || `http_${response.status}`;
    const detail = payload.message && payload.message !== code ? `: ${payload.message}` : "";
    return new Error(`${code}${detail}`);
  } catch {
    return new Error(`http_${response.status}`);
  }
}

function hasAuth0PublicConfig() {
  return Boolean(
    process.env.NEXT_PUBLIC_AUTH0_DOMAIN &&
    process.env.NEXT_PUBLIC_AUTH0_CLIENT_ID
  );
}

export function getDemoToken() {
  if (typeof window === "undefined") return "";
  const token = window.localStorage.getItem(demoTokenKey) ?? "";
  // Legacy dev:<client-chosen-subject> tokens are not identity proof.
  return token.startsWith(demoTokenPrefix) ? token : "";
}

function pendingDemoUser(): CurrentUser {
  return {
    userId: "pending-demo-user",
    email: "",
    displayName: "Demo User",
    provider: "demo",
  };
}

async function createDemoSession(): Promise<string> {
  const response = await fetch("/api/auth/demo-session", { method: "POST" });
  if (!response.ok) throw await authErrorFromResponse(response);
  const payload = await response.json() as { token?: string };
  if (!payload.token?.startsWith(demoTokenPrefix)) {
    throw new Error("invalid_demo_session_response");
  }
  window.localStorage.setItem(demoTokenKey, payload.token);
  return payload.token;
}

export async function ensureDemoSession(): Promise<string> {
  const existing = getDemoToken();
  if (existing) {
    const response = await fetch("/api/auth/me", {
      headers: { Authorization: `Bearer ${existing}` },
    });
    if (response.ok) return existing;
    if (response.status !== 401) throw await authErrorFromResponse(response);
  }
  return createDemoSession();
}

function DevAuthProvider({ children }: { children: React.ReactNode }) {
  const [isDemoMode, setIsDemoMode] = useState(() => (
    typeof window !== "undefined" && window.localStorage.getItem(demoModeKey) === "demo" && Boolean(getDemoToken())
  ));
  const [error, setError] = useState<string | null>(() => hasLegacyDemoSession() ? LEGACY_DEMO_MESSAGE : null);
  const [serverUser, setServerUser] = useState<CurrentUser | null>(null);
  const token = isDemoMode ? getDemoToken() : "";
  const localUser = isDemoMode ? pendingDemoUser() : null;
  // localUser.userId is a client-fabricated placeholder (the raw demo token
  // subject) — the backend mints its own canonical userId per account, so
  // "is this actor me" checks (comments, reactions) need the server's id.
  const user = serverUser ?? localUser;

  useEffect(() => {
    setAccessTokenProvider(async () => {
      if (!token) throw new Error(DEV_AUTH_UNAVAILABLE_MESSAGE);
      return token;
    });
  }, [token]);

  useEffect(() => {
    if (!token) {
      setServerUser(null);
      return;
    }
    let cancelled = false;
    authFetch("/api/auth/me")
      .then(async (response) => {
        if (response.status === 401) {
          clearDemoSession();
          if (!cancelled) setIsDemoMode(false);
          return null;
        }
        if (!response.ok) throw await authErrorFromResponse(response);
        return response.json() as Promise<{ user: CurrentUser | null }>;
      })
      .then((payload) => { if (!cancelled && payload?.user) setServerUser(payload.user); })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : "Unable to validate demo session.");
      });
    return () => { cancelled = true; };
  }, [token]);

  useEffect(() => {
    if (!user || typeof window === "undefined") return;
    window.localStorage.setItem("insync_user_id", user.userId);
    window.localStorage.setItem("insync_display_name", user.displayName || user.email || user.userId);
  }, [user]);

  const state: AuthState = {
    isLoading: isDemoMode && !serverUser && !error,
    isAuthenticated: isDemoMode && Boolean(serverUser),
    isRealAuthenticated: false,
    realAuthError: DEV_AUTH_UNAVAILABLE_MESSAGE,
    user,
    error,
    login: async () => {
      setError(DEV_AUTH_UNAVAILABLE_MESSAGE);
      throw new Error(DEV_AUTH_UNAVAILABLE_MESSAGE);
    },
    startDemo: async () => {
      await ensureDemoSession();
      window.sessionStorage.removeItem(auth0CallbackPendingKey);
      window.sessionStorage.removeItem(auth0ReturnToKey);
      window.localStorage.setItem(demoModeKey, "demo");
      setError(null);
      window.location.assign("/dashboard");
    },
    logout: async () => {
      clearDemoSession();
      setIsDemoMode(false);
      window.location.assign("/");
    },
    getAccessToken: async () => {
      if (!token) throw new Error(DEV_AUTH_UNAVAILABLE_MESSAGE);
      return token;
    },
    updateProfile: async ({ displayName, preferences }) => {
      if (!user) throw new Error(DEV_AUTH_UNAVAILABLE_MESSAGE);
      return {
        ...user,
        displayName: displayName.trim() || user.email,
        onboardingCompleted: true,
        preferences,
      };
    },
  };
  return <AuthContext.Provider value={state}>{children}</AuthContext.Provider>;
}

function Auth0Bridge({ children }: { children: React.ReactNode }) {
  const auth0 = useAuth0();
  const [legacyDemo, setLegacyDemo] = useState(hasLegacyDemoSession);
  const [isDemoMode, setIsDemoMode] = useState(() => (
    typeof window !== "undefined"
    && window.sessionStorage.getItem(auth0CallbackPendingKey) !== "true"
    && window.localStorage.getItem(demoModeKey) === "demo"
    && Boolean(getDemoToken())
  ));
  const [serverUser, setServerUser] = useState<CurrentUser | null>(null);
  const [isHydratingUser, setIsHydratingUser] = useState(false);
  const [serverAuthStatus, setServerAuthStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [serverAuthError, setServerAuthError] = useState<string | null>(null);
  const [tokenStatus, setTokenStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [tokenError, setTokenError] = useState<string | null>(null);
  const demoToken = useMemo(() => (isDemoMode ? getDemoToken() : ""), [isDemoMode]);
  const demoUser = useMemo(() => (demoToken ? pendingDemoUser() : null), [demoToken]);
  const getAuth0AccessToken = useCallback(() => {
    const audience = process.env.NEXT_PUBLIC_AUTH0_AUDIENCE;
    const shouldBypassCache = typeof window !== "undefined" && window.sessionStorage.getItem(auth0ApiTokenCacheKey) !== "true";
    return auth0.getAccessTokenSilently({
      ...(shouldBypassCache ? { cacheMode: "off" as const } : {}),
      authorizationParams: {
        ...(audience ? { audience } : {}),
        scope: "openid profile email",
      },
    });
  }, [auth0.getAccessTokenSilently]);

  const login = useCallback(async (returnTo?: string) => {
    const audience = process.env.NEXT_PUBLIC_AUTH0_AUDIENCE;
    await auth0.loginWithRedirect({
      authorizationParams: {
        ...(audience ? { audience } : {}),
        scope: "openid profile email",
      },
      appState: { returnTo: returnTo ?? window.location.pathname + window.location.search },
    });
  }, [auth0.loginWithRedirect]);

  useEffect(() => {
    const finishAuth0SignIn = () => {
      setAccessTokenProvider(getAuth0AccessToken);
      setIsDemoMode(false);
      setLegacyDemo(false);
      setServerUser(null);
      setTokenStatus("idle");
      setServerAuthStatus("idle");
    };
    window.addEventListener(auth0SignInCompletedEvent, finishAuth0SignIn);
    return () => window.removeEventListener(auth0SignInCompletedEvent, finishAuth0SignIn);
  }, [getAuth0AccessToken]);

  const startDemo = useCallback(async () => {
    await ensureDemoSession();
    window.sessionStorage.removeItem(auth0CallbackPendingKey);
    window.sessionStorage.removeItem(auth0ReturnToKey);
    window.localStorage.setItem(demoModeKey, "demo");
    setLegacyDemo(false);
    setIsDemoMode(true);
    window.location.assign("/dashboard");
  }, []);

  const logout = useCallback(async () => {
    clearDemoSession();
    setLegacyDemo(false);
    auth0.logout({
      logoutParams: {
        returnTo: process.env.NEXT_PUBLIC_APP_URL ?? window.location.origin,
      },
    });
  }, [auth0.logout]);

  const updateProfile = useCallback(async (profile: { displayName: string; preferences: UserPreferences }) => {
    const response = await authFetch("/api/auth/me", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(profile),
    });
    if (!response.ok) throw await authErrorFromResponse(response);
    const payload = await response.json() as { user: CurrentUser };
    setServerUser(payload.user);
    setServerAuthStatus("ready");
    return payload.user;
  }, []);

  useEffect(() => {
    if (isDemoMode && demoToken) {
      setAccessTokenProvider(async () => demoToken);
      setTokenStatus("ready");
      setTokenError(null);
      return;
    }
    setAccessTokenProvider(getAuth0AccessToken);
  }, [demoToken, getAuth0AccessToken, isDemoMode]);

  useEffect(() => {
    if (isDemoMode) return;
    if (auth0.isLoading || !auth0.isAuthenticated) {
      setTokenStatus("idle");
      setTokenError(null);
      return;
    }
    let cancelled = false;
    setTokenStatus("loading");
    setTokenError(null);
    getAuth0AccessToken()
      .then(() => {
        if (!cancelled) {
          window.sessionStorage.setItem(auth0ApiTokenCacheKey, "true");
          setTokenStatus("ready");
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setTokenStatus("error");
        setTokenError(error instanceof Error ? error.message : "Unable to get an API access token.");
      });
    return () => {
      cancelled = true;
    };
  }, [auth0.isAuthenticated, auth0.isLoading, getAuth0AccessToken, isDemoMode]);

  useEffect(() => {
    if (!isDemoMode && (auth0.isLoading || !auth0.isAuthenticated)) {
      setServerUser(null);
      setServerAuthStatus("idle");
      setServerAuthError(null);
      return;
    }
    if (tokenStatus !== "ready") {
      setServerUser(null);
      setServerAuthStatus("idle");
      setServerAuthError(null);
      return;
    }
    let cancelled = false;
    setIsHydratingUser(true);
    setServerAuthStatus("loading");
    setServerAuthError(null);
    authFetch("/api/auth/me")
      .then(async (response) => {
        if (!response.ok) {
          if (isDemoMode && response.status === 401) {
            clearDemoSession();
            setIsDemoMode(false);
          }
          throw await authErrorFromResponse(response);
        }
        return response.json() as Promise<{ user: CurrentUser | null }>;
      })
      .then((payload) => {
        if (cancelled) return;
        if (!payload.user) throw new Error("auth_me_missing_user");
        if (!isDemoMode && payload.user.provider !== "auth0") throw new Error("auth_me_not_auth0");
        if (!isDemoMode) {
          clearDemoSession();
          window.sessionStorage.removeItem(auth0CallbackPendingKey);
        }
        setServerUser(payload.user);
        setServerAuthStatus("ready");
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setServerUser(null);
        setServerAuthStatus("error");
        setServerAuthError(error instanceof Error ? error.message : "Unable to validate your API session.");
      })
      .finally(() => {
        if (!cancelled) setIsHydratingUser(false);
      });
    return () => {
      cancelled = true;
    };
  }, [auth0.isAuthenticated, auth0.isLoading, isDemoMode, tokenStatus]);

  const isAuth0TokenPending = auth0.isAuthenticated && tokenStatus !== "ready" && tokenStatus !== "error";
  const isServerAuthPending = auth0.isAuthenticated && tokenStatus === "ready" && serverAuthStatus !== "ready" && serverAuthStatus !== "error";
  const isRealAuthenticated = !isDemoMode && auth0.isAuthenticated && tokenStatus === "ready" && serverAuthStatus === "ready" && serverUser?.provider === "auth0";

  const state: AuthState = {
    isLoading: isDemoMode ? tokenStatus !== "ready" || serverAuthStatus === "idle" || serverAuthStatus === "loading" || isHydratingUser : auth0.isLoading || isAuth0TokenPending || isServerAuthPending || isHydratingUser,
    isAuthenticated: isDemoMode ? serverAuthStatus === "ready" : isRealAuthenticated,
    isRealAuthenticated,
    realAuthError: isRealAuthenticated ? null : auth0.error?.message ?? (isDemoMode ? null : tokenError ?? serverAuthError),
    error: legacyDemo ? LEGACY_DEMO_MESSAGE : serverAuthError ?? (isDemoMode ? null : tokenError ?? auth0.error?.message ?? null),
    // serverUser carries the backend's canonical userId; demoUser is only a
    // placeholder shown while that hydration request is in flight.
    user: serverUser ?? demoUser,
    login,
    startDemo,
    logout,
    getAccessToken: isDemoMode ? async () => demoToken : getAuth0AccessToken,
    updateProfile,
  };

  useEffect(() => {
    const visibleUser = serverUser ?? demoUser;
    if (!visibleUser || typeof window === "undefined") return;
    window.localStorage.setItem("insync_user_id", visibleUser.userId);
    window.localStorage.setItem("insync_display_name", visibleUser.displayName || visibleUser.email || visibleUser.userId);
  }, [demoUser, serverUser]);

  return <AuthContext.Provider value={state}>{children}</AuthContext.Provider>;
}

function Auth0ClientProvider({ children }: { children: React.ReactNode }) {
  const domain = process.env.NEXT_PUBLIC_AUTH0_DOMAIN;
  const clientId = process.env.NEXT_PUBLIC_AUTH0_CLIENT_ID;
  const redirectUri = process.env.NEXT_PUBLIC_AUTH0_REDIRECT_URI ?? (
    typeof window !== "undefined" ? `${window.location.origin}/auth/callback` : undefined
  );
  if (!domain || !clientId || !redirectUri) {
    return <DevAuthProvider>{children}</DevAuthProvider>;
  }
  return (
    <Auth0Provider
      domain={domain}
      clientId={clientId}
      authorizationParams={{
        redirect_uri: redirectUri,
        audience: process.env.NEXT_PUBLIC_AUTH0_AUDIENCE,
        scope: "openid profile email",
      }}
      onRedirectCallback={(appState) => {
        window.sessionStorage.setItem(auth0CallbackPendingKey, "true");
        window.sessionStorage.setItem(auth0ReturnToKey, safeAuth0ReturnTo(appState?.returnTo));
        window.dispatchEvent(new Event(auth0SignInCompletedEvent));
      }}
      cacheLocation="memory"
    >
      <Auth0Bridge>{children}</Auth0Bridge>
    </Auth0Provider>
  );
}

export function InsyncAuthProvider({ children }: { children: React.ReactNode }) {
  if (provider === "auth0" || hasAuth0PublicConfig()) {
    return <Auth0ClientProvider>{children}</Auth0ClientProvider>;
  }
  return <DevAuthProvider>{children}</DevAuthProvider>;
}

export function useInsyncAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useInsyncAuth must be used inside InsyncAuthProvider");
  }
  return context;
}

export function RequireAuth({ children }: { children: React.ReactNode }) {
  const auth = useInsyncAuth();
  const loginStarted = useRef(false);
  useEffect(() => {
    if (!auth.isLoading && !auth.isAuthenticated && !auth.error && !loginStarted.current) {
      loginStarted.current = true;
      void auth.login();
    }
  }, [auth.error, auth.isAuthenticated, auth.isLoading, auth.login]);
  if (auth.error) {
    return (
      <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 24, color: "var(--text-primary)" }}>
        <section style={{ width: "100%", maxWidth: 420, border: "1px solid var(--border-color)", borderRadius: 12, padding: 24, background: "var(--bg-secondary)" }}>
          <h1 style={{ margin: "0 0 8px", fontSize: "1.2rem" }}>Sign in could not be completed</h1>
          <p style={{ margin: "0 0 18px", color: "var(--text-secondary)", lineHeight: 1.5 }}>{auth.error}</p>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <button type="button" onClick={() => void auth.login()} style={{ border: 0, borderRadius: 8, padding: "10px 14px", background: "var(--accent-primary)", color: "#fff", cursor: "pointer" }}>
              Try again
            </button>
            <button type="button" onClick={() => void auth.startDemo()} style={{ border: "1px solid var(--border-color)", borderRadius: 8, padding: "10px 14px", background: "transparent", color: "var(--text-primary)", cursor: "pointer" }}>
              Open demo workspace
            </button>
          </div>
        </section>
      </main>
    );
  }
  if (auth.isLoading || !auth.isAuthenticated) {
    return <div style={{ padding: 40, color: "var(--text-secondary)" }}>Signing in...</div>;
  }
  return <>{children}</>;
}
