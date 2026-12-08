import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDemoSession, ensureDemoSession, getDemoToken } from "../auth-client.js";

const demoTokenKey = "insync_demo_session_token";

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("demo session bootstrap", () => {
  it("never treats a legacy client-chosen dev bearer as an issued session", async () => {
    localStorage.setItem("insync_dev_auth_token", "dev:known-user");
    expect(getDemoToken()).toBe("");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ token: "insync_demo_new-secret" }),
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await ensureDemoSession()).toBe("insync_demo_new-secret");
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/demo-session", { method: "POST" });
    expect(localStorage.getItem(demoTokenKey)).toBe("insync_demo_new-secret");
    expect(localStorage.getItem("insync_dev_auth_token")).toBe("dev:known-user");
  });

  it("reuses a server-validated issued session", async () => {
    localStorage.setItem(demoTokenKey, "insync_demo_existing-secret");
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    expect(await ensureDemoSession()).toBe("insync_demo_existing-secret");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/me", {
      headers: { Authorization: "Bearer insync_demo_existing-secret" },
    });
  });

  it("does not enter demo mode or replace the token when issuance fails", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: "demo_unavailable" }),
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(ensureDemoSession()).rejects.toThrow("demo_unavailable");
    expect(localStorage.getItem(demoTokenKey)).toBeNull();
  });

  it("preserves an existing bearer on transient validation failure", async () => {
    localStorage.setItem(demoTokenKey, "insync_demo_existing-secret");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: "temporarily_unavailable" }),
    }));
    await expect(ensureDemoSession()).rejects.toThrow("temporarily_unavailable");
    expect(localStorage.getItem(demoTokenKey)).toBe("insync_demo_existing-secret");
  });

  it("clears the issued bearer on logout without replaying a legacy bearer", () => {
    localStorage.setItem("insync_auth_mode", "demo");
    localStorage.setItem(demoTokenKey, "insync_demo_existing-secret");
    localStorage.setItem("insync_dev_auth_token", "dev:legacy-subject");
    clearDemoSession();
    expect(getDemoToken()).toBe("");
    expect(localStorage.getItem("insync_auth_mode")).toBeNull();
    expect(localStorage.getItem("insync_dev_auth_token")).toBe("dev:legacy-subject");
  });
});
