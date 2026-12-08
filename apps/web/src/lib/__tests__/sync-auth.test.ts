import { describe, expect, it, vi } from "vitest";
import { createSyncAuthenticator } from "../sync-auth.js";

function deferred() {
  let resolve!: (token: string) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function socket() {
  return { readyState: WebSocket.OPEN as WebSocket["readyState"], send: vi.fn(), close: vi.fn() };
}

const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

describe("sync socket authentication", () => {
  it("ignores an old token resolving after reconnect and uses the new socket's token", async () => {
    const old = socket();
    const next = socket();
    const first = deferred();
    const second = deferred();
    const provider = { ws: old };
    const getToken = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const auth = createSyncAuthenticator(provider, getToken, "mounted-editor");
    auth.onStatus({ status: "connected" });
    provider.ws = next;
    auth.onStatus({ status: "connected" });
    first.resolve("old-secret");
    await flush();
    expect(old.send).not.toHaveBeenCalled();
    expect(next.send).not.toHaveBeenCalled();
    second.resolve("fresh-secret");
    await flush();
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(next.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      type: "auth", token: "fresh-secret", editorInstanceId: "mounted-editor",
    }));
  });

  it("does not close a replacement when an older lookup rejects", async () => {
    const old = socket();
    const next = socket();
    const first = deferred();
    const provider = { ws: old };
    const auth = createSyncAuthenticator(provider, () => first.promise, "editor");
    auth.onStatus({ status: "connected" });
    provider.ws = next;
    first.reject(new Error("expired credential"));
    await flush();
    expect(old.close).not.toHaveBeenCalled();
    expect(next.close).not.toHaveBeenCalled();
    expect(next.send).not.toHaveBeenCalled();
  });

  it.each(["closed", "disconnected", "disposed"])("ignores pending credentials after %s", async (state) => {
    const ws = socket();
    const pending = deferred();
    const auth = createSyncAuthenticator({ ws }, () => pending.promise, "editor");
    auth.onStatus({ status: "connected" });
    if (state === "closed") ws.readyState = WebSocket.CLOSED;
    if (state === "disconnected") auth.onStatus({ status: "disconnected" });
    if (state === "disposed") auth.dispose();
    pending.resolve("secret");
    await flush();
    expect(ws.send).not.toHaveBeenCalled();
    expect(ws.close).not.toHaveBeenCalled();
  });

  it.each(["rejection", "empty", "send failure"])("closes only the current attempt on %s and retries fresh", async (failure) => {
    const ws = socket();
    const next = socket();
    const provider = { ws };
    const getToken = vi.fn();
    if (failure === "rejection") getToken.mockRejectedValueOnce(new Error("refresh failed"));
    else getToken.mockResolvedValueOnce(failure === "empty" ? "" : "secret");
    if (failure === "send failure") ws.send.mockImplementationOnce(() => { throw new Error("closed during send"); });
    getToken.mockResolvedValueOnce("fresh");
    const auth = createSyncAuthenticator(provider, getToken, "same-editor");
    auth.onStatus({ status: "connected" });
    await flush();
    expect(ws.close).toHaveBeenCalledOnce();
    provider.ws = next;
    auth.onStatus({ status: "connected" });
    await flush();
    expect(next.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      type: "auth", token: "fresh", editorInstanceId: "same-editor",
    }));
    expect(next.close).not.toHaveBeenCalled();
  });

  it("contains a synchronous token-provider failure and stops lookups after disposal", async () => {
    const ws = socket();
    const getToken = vi.fn((): Promise<string> => { throw new Error("refresh failed"); });
    const auth = createSyncAuthenticator({ ws }, getToken, "editor");
    auth.onStatus({ status: "connected" });
    await flush();
    expect(ws.close).toHaveBeenCalledOnce();
    auth.dispose();
    auth.onStatus({ status: "connected" });
    expect(getToken).toHaveBeenCalledOnce();
  });
});
