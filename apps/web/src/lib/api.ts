let accessTokenProvider: (() => Promise<string>) | null = null;

export function setAccessTokenProvider(provider: () => Promise<string>) {
  accessTokenProvider = provider;
}

export async function getAccessToken() {
  if (accessTokenProvider) {
    return accessTokenProvider();
  }
  if (typeof window !== "undefined") {
    const stored = window.localStorage.getItem("insync_demo_session_token") || "";
    if (stored.startsWith("insync_demo_")) return stored;
    if (process.env.NODE_ENV !== "production") return stored || "dev:demo-user";
  }
  return "";
}

function fetchWithToken(url: string, options: RequestInit, token: string) {
  const headers = new Headers(options.headers || {});
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return fetch(url, { ...options, headers });
}

export function authFetch(url: string, options: RequestInit = {}) {
  if (accessTokenProvider) {
    return accessTokenProvider().then((token) => fetchWithToken(url, options, token));
  }
  const token = typeof window !== "undefined"
    ? window.localStorage.getItem("insync_demo_session_token") || ""
    : "";
  return fetchWithToken(url, options, token.startsWith("insync_demo_") || process.env.NODE_ENV !== "production" ? token : "");
}
