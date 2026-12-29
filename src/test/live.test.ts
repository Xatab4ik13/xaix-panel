import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  control,
  sendCode,
  startLive,
  stopLive,
  useChatRows,
  useControl,
  type RuntimeState,
} from "@/lib/live";

const backend = vi.hoisted(() => ({
  api: vi.fn<(method: string, path: string, body?: unknown) => Promise<unknown>>(),
}));

vi.mock("@/lib/api", () => ({
  API_URL: "http://localhost:3001",
  API_ENABLED: true,
  CLIENT_ID: "test-client",
  getToken: () => "test-token",
  api: backend.api,
}));
vi.mock("@/lib/store", () => ({ refreshSection: vi.fn(), syncAll: vi.fn() }));

let streams: FakeEventSource[] = [];
class FakeEventSource {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();
  constructor() {
    streams.push(this);
  }
  emit(data: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
}

const runtime: RuntimeState = {
  browsers: 1,
  contexts: 2,
  maxBrowsers: 4,
  perBrowser: 10,
  queued: 3,
  joining: 1,
  maxActive: 40,
  online: 1,
};
const chat = { id: 1, t: "12:00", u: "Тест", m: "Первое сообщение", bot: false };
const state = {
  running: true,
  paused: false,
  codes: [],
  runtime,
  streamVersion: 3,
  waitingForContext: true,
};

beforeEach(() => {
  streams = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  backend.api.mockReset();
  backend.api.mockImplementation(async (_method, path) => {
    if (path === "/data/log?limit=500") return [];
    if (path === "/data/chat") return [chat];
    return state;
  });
});

afterEach(() => {
  cleanup();
  stopLive();
  vi.unstubAllGlobals();
});

describe("live events", () => {
  it("ignores scene and unknown events without corrupting the chat", async () => {
    const { result } = renderHook(useChatRows);
    await act(async () => {
      await startLive();
    });
    const source = streams[0]!;

    expect(() =>
      act(() => {
        source.emit({ type: "scene", text: "Тестовый кадр" });
        source.emit({ type: "future-event", value: true });
      }),
    ).not.toThrow();
    expect(result.current).toEqual([chat]);

    const next = { ...chat, id: 2, m: "Второе сообщение" };
    act(() => source.emit({ type: "chat", message: next }));
    expect(result.current).toEqual([chat, next]);
  });

  it("preserves runtime metrics from state and control events", async () => {
    const { result } = renderHook(useControl);
    await act(async () => {
      await startLive();
    });
    expect(result.current.runtime).toEqual(runtime);
    expect(result.current.streamVersion).toBe(3);
    expect(result.current.waitingForContext).toBe(true);

    const updated = { ...runtime, queued: 0, contexts: 4, online: 4 };
    act(() =>
      streams[0]!.emit({
        type: "control",
        ...state,
        runtime: updated,
        streamVersion: 4,
        waitingForContext: false,
      }),
    );
    expect(result.current.runtime).toEqual(updated);
    expect(result.current.streamVersion).toBe(4);
    expect(result.current.waitingForContext).toBe(false);
  });

  it("keeps runtime metrics after a control action or an email-code submission", async () => {
    const { result } = renderHook(useControl);
    await act(async () => {
      await control("start");
    });
    expect(result.current.runtime).toEqual(runtime);

    const updated = { ...runtime, joining: 0, online: 2 };
    backend.api.mockResolvedValue({ ...state, runtime: updated });
    await act(async () => {
      await sendCode(7, "123456");
    });
    expect(result.current.runtime).toEqual(updated);
    expect(backend.api).toHaveBeenCalledWith("POST", "/control/code", { botId: 7, code: "123456" });
  });
});
