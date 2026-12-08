const defaultApiBaseUrl = "http://127.0.0.1:4000";
const defaultMcpBaseUrl = "http://localhost:4002";
const defaultSyncWebSocketUrl = "ws://localhost:4001";

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function isBrowserRuntime(): boolean {
  return typeof window !== "undefined";
}

function shouldUseSameOriginInSecureBrowser(publicUrl: string | undefined): boolean {
  if (!isBrowserRuntime() || window.location.protocol !== "https:") {
    return false;
  }
  if (!publicUrl) {
    return true;
  }
  try {
    const url = new URL(publicUrl);
    return url.protocol !== "https:" || ["localhost", "127.0.0.1", "0.0.0.0"].includes(url.hostname);
  } catch {
    return true;
  }
}

export function getApiBaseUrl(): string {
  const publicApiUrl =
    process.env.NEXT_PUBLIC_API_URL ||
    process.env.NEXT_PUBLIC_INSYNC_API_URL;

  // In HTTPS browser deployments, use relative URLs when no API URL was
  // supplied or when a local/insecure build-time URL leaked in from dev config.
  // Explicit external HTTPS API origins are still honored.
  if (shouldUseSameOriginInSecureBrowser(publicApiUrl)) {
    return "";
  }

  const baseUrl = publicApiUrl || defaultApiBaseUrl;

  return trimTrailingSlash(
    isBrowserRuntime()
      ? baseUrl
      : process.env.INSYNC_API_URL || baseUrl
  );
}

export function getMcpBaseUrl(): string {
  const publicMcpUrl =
    process.env.NEXT_PUBLIC_MCP_URL ||
    process.env.NEXT_PUBLIC_INSYNC_MCP_URL ||
    process.env.INSYNC_MCP_URL;

  // HTTPS deployments proxy /mcp/* on the public origin when an insecure or
  // local build-time MCP URL leaked into the browser bundle.
  if (shouldUseSameOriginInSecureBrowser(publicMcpUrl)) {
    return "";
  }

  const baseUrl = publicMcpUrl || defaultMcpBaseUrl;

  return trimTrailingSlash(baseUrl);
}

export function getSyncWebSocketUrl(): string {
  // On HTTPS in the browser, derive the WebSocket URL from the current origin
  // using wss:// so it goes through CloudFront → EC2 securely.
  if (isBrowserRuntime() && window.location.protocol === "https:") {
    return `wss://${window.location.host}/ws`;
  }

  const syncUrl = trimTrailingSlash(
    process.env.NEXT_PUBLIC_SYNC_URL ||
      process.env.NEXT_PUBLIC_INSYNC_SYNC_URL ||
      defaultSyncWebSocketUrl
  );

  if (!syncUrl.startsWith("ws://") && !syncUrl.startsWith("wss://")) {
    throw new Error("Insync sync URL must use ws:// or wss://");
  }

  return syncUrl;
}

export function apiUrl(path: string): string {
  return `${getApiBaseUrl()}${path.startsWith("/") ? path : `/${path}`}`;
}

export function mcpSseUrl(documentId: string): string {
  const params = new URLSearchParams({ documentId });
  return `${getMcpBaseUrl()}/mcp/sse?${params.toString()}`;
}

/** Returns the canonical share URL for a node, using the app's public origin. */
export function getShareUrl(
  nodeType: "document" | "folder" | "workspace",
  nodeId: string,
): string {
  const origin = trimTrailingSlash(
    process.env.NEXT_PUBLIC_APP_URL ||
      (isBrowserRuntime() ? window.location.origin : "")
  );
  switch (nodeType) {
    case "document":  return `${origin}/document?id=${nodeId}`;
    case "folder":    return `${origin}/dashboard?folderId=${nodeId}`;
    case "workspace": return `${origin}/dashboard?workspaceId=${nodeId}`;
  }
}
