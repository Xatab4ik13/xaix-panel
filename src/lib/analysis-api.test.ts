import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("authenticated analysis transport", () => {
  it("uses the main API bearer token, versioned payload, and abort signal", async () => {
    vi.stubEnv("VITE_API_URL", "http://localhost:3001");
    vi.resetModules();
    const fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ sessionId: "capture-session" }), { status: 200 }),
      );
    vi.stubGlobal("fetch", fetch);
    const { setToken } = await import("@/lib/api");
    const { analysisRequest } = await import("@/lib/analysis-api");
    setToken("auth-secret");
    const controller = new AbortController();
    await analysisRequest(
      "start",
      { audio: true, streamVersion: 8 },
      { signal: controller.signal },
    );
    expect(fetch).toHaveBeenCalledWith("http://localhost:3001/analysis/start", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-client-id": expect.any(String),
        authorization: "Bearer auth-secret",
      },
      body: JSON.stringify({ audio: true, streamVersion: 8 }),
      signal: controller.signal,
    });
    expect(fetch.mock.calls[0]![0]).not.toContain("auth-secret");
  });

  it("retains the central unauthorized handling and allows keepalive revocation", async () => {
    vi.stubEnv("VITE_API_URL", "http://localhost:3001");
    vi.resetModules();
    const fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ error: "Войдите заново" }), { status: 401 }),
      );
    vi.stubGlobal("fetch", fetch);
    const { setToken, getToken, onUnauthorized } = await import("@/lib/api");
    const { analysisRequest } = await import("@/lib/analysis-api");
    setToken("auth-secret");
    const expired = vi.fn();
    const unsubscribe = onUnauthorized(expired);
    await expect(
      analysisRequest("stop", { sessionId: "capture-session" }, { keepalive: true }),
    ).rejects.toMatchObject({ status: 401 });
    expect(getToken()).toBeNull();
    expect(expired).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]![1]).toMatchObject({ keepalive: true });
    unsubscribe();
  });
});
