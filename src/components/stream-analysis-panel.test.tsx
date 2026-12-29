import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StreamAnalysisPanel } from "@/components/stream-analysis-panel";
import type { AnalysisState } from "@/lib/analysis-api";

const backend = vi.hoisted(() => ({
  enabled: true,
  request: vi.fn(),
  unauthorized: new Set<() => void>(),
  instances: [] as {
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    synchronize: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  }[],
}));

vi.mock("@/lib/api", () => ({
  get API_ENABLED() {
    return backend.enabled;
  },
  getToken: () => "token",
  onUnauthorized: (callback: () => void) => {
    backend.unauthorized.add(callback);
    return () => backend.unauthorized.delete(callback);
  },
}));
vi.mock("@/lib/analysis-api", () => ({ analysisRequest: backend.request }));
vi.mock("@/lib/stream-capture", () => ({
  idleCapture: {
    starting: false,
    capturing: false,
    audio: false,
    notice: "Захват не запущен",
    error: null,
    droppedAudio: 0,
  },
  StreamCapture: class {
    revision = 0;
    sessionId = null;
    start = vi.fn();
    stop = vi.fn();
    synchronize = vi.fn();
    dispose = vi.fn();
    constructor() {
      backend.instances.push(this);
    }
  },
}));

const state: AnalysisState = {
  active: false,
  source: null,
  server: {
    enabled: false,
    botId: null,
    status: "off",
    error: null,
    audioRequested: false,
    audioAvailable: false,
  },
  visionReady: true,
  speechReady: true,
  audioEnabled: false,
  visual: { text: "Стример открывает карту", at: Date.now() },
  transcript: [{ id: 1, text: "Пойдём к реке", at: Date.now() }],
  errors: { vision: null, speech: null },
  busy: { vision: false, speech: false },
  lastFrameAt: null,
  lastAudioAt: null,
  fresh: false,
  running: true,
  paused: false,
  streamUrl: "http://localhost:4100/watch/test",
  streamVersion: 7,
  waitingForContext: true,
  aiReady: true,
};
const controlState = { running: true, paused: false, streamVersion: 7 };

beforeEach(() => {
  backend.enabled = true;
  backend.instances = [];
  backend.unauthorized.clear();
  backend.request.mockReset().mockResolvedValue(state);
  vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia: vi.fn() } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("main dashboard stream-analysis panel", () => {
  it("shows server scene and speech, then starts capture for the current manager version", async () => {
    render(<StreamAnalysisPanel controlState={controlState} autoOn />);
    const start = await screen.findByRole("button", { name: "Выбрать трансляцию" });
    await waitFor(() => expect(start).toBeEnabled());
    expect(screen.getByText("Трансляция: http://localhost:4100/watch/test")).toBeInTheDocument();
    expect(screen.getByText("Стример открывает карту")).toBeInTheDocument();
    expect(screen.getByText("Пойдём к реке")).toBeInTheDocument();
    fireEvent.click(start);
    expect(backend.instances[0]!.start).toHaveBeenCalledWith({ audio: true, streamVersion: 7 });
    expect(backend.request).toHaveBeenCalledWith("state", undefined, {
      signal: expect.any(AbortSignal),
    });
  });

  it("passes Stop and new-stream control events to capture cleanup without stopping bots on its own", async () => {
    const view = render(<StreamAnalysisPanel controlState={controlState} autoOn />);
    await screen.findByText("Стример открывает карту");
    const capture = backend.instances[0]!;
    capture.synchronize.mockClear();
    view.rerender(
      <StreamAnalysisPanel controlState={{ ...controlState, running: false }} autoOn />,
    );
    expect(capture.synchronize).toHaveBeenLastCalledWith({ running: false, streamVersion: 7 });
    expect(screen.getByRole("button", { name: "Выбрать трансляцию" })).toBeDisabled();
    view.rerender(
      <StreamAnalysisPanel controlState={{ ...controlState, streamVersion: 8 }} autoOn />,
    );
    expect(capture.synchronize).toHaveBeenLastCalledWith({ running: true, streamVersion: 8 });
    // Until analysis/state catches up, an old source cannot be started for the new link.
    expect(screen.getByRole("button", { name: "Выбрать трансляцию" })).toBeDisabled();
    act(() => backend.unauthorized.forEach((callback) => callback()));
    expect(capture.stop).toHaveBeenCalledWith("Вход в пульт завершён. Захват остановлен.");
    view.unmount();
    expect(capture.dispose).toHaveBeenCalledOnce();
    expect(backend.request.mock.calls.every(([path]) => path === "state")).toBe(true);
  });

  it("leaves analysis available during manager pause and explains that replies are paused", async () => {
    render(<StreamAnalysisPanel controlState={{ ...controlState, paused: true }} autoOn />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Выбрать трансляцию" })).toBeEnabled(),
    );
    expect(screen.getByText(/Менеджер на паузе/)).toBeInTheDocument();
  });

  it("starts the server source without display capture support and waits for an online bot", async () => {
    vi.stubGlobal("navigator", {});
    let current: AnalysisState = { ...state, speechReady: false };
    backend.request.mockImplementation(async (path: string) => {
      if (path === "server/start") {
        current = {
          ...current,
          source: "server",
          server: { ...state.server, enabled: true, status: "waiting" },
        };
        return { ok: true };
      }
      return current;
    });
    const view = render(<StreamAnalysisPanel controlState={controlState} autoOn />);
    await screen.findByText("Стример открывает карту");
    expect(screen.getByRole("button", { name: "Выбрать трансляцию" })).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Сервер" }));
    const start = screen.getByRole("button", { name: "Запустить на сервере" });
    expect(start).toBeEnabled();
    expect(screen.getByRole("checkbox")).toBeDisabled();
    fireEvent.click(start);
    await screen.findByText(/Сервер ждёт первого подключённого бота/);
    expect(backend.request).toHaveBeenCalledWith(
      "server/start",
      { audio: false, streamVersion: 7 },
      { signal: expect.any(AbortSignal) },
    );
    expect(backend.instances[0]!.start).not.toHaveBeenCalled();
    expect(screen.getByRole("radio", { name: "Вкладка" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Остановить анализ" })).toBeEnabled();
    fireEvent(window, new Event("pagehide"));
    view.unmount();
    expect(backend.request.mock.calls.some(([path]) => path === "server/stop")).toBe(false);
  });

  it("stops a waiting server source before allowing a change to browser capture", async () => {
    let current: AnalysisState = {
      ...state,
      source: "server",
      server: { ...state.server, enabled: true, status: "waiting" },
    };
    backend.request.mockImplementation(async (path: string) => {
      if (path === "server/stop") {
        current = state;
        return { ok: true };
      }
      return current;
    });
    render(<StreamAnalysisPanel controlState={controlState} autoOn />);
    await screen.findByText(/Сервер ждёт первого подключённого бота/);
    fireEvent.click(screen.getByRole("button", { name: "Остановить анализ" }));
    await waitFor(() => expect(screen.getByRole("radio", { name: "Вкладка" })).toBeEnabled());
    expect(backend.request).toHaveBeenCalledWith(
      "server/stop",
      {},
      { signal: expect.any(AbortSignal) },
    );
    fireEvent.click(screen.getByRole("radio", { name: "Вкладка" }));
    fireEvent.click(screen.getByRole("button", { name: "Выбрать трансляцию" }));
    expect(backend.instances[0]!.start).toHaveBeenCalledWith({ audio: true, streamVersion: 7 });
  });

  it("explains unavailable providers and blocks both sources without analysis keys", async () => {
    backend.request.mockResolvedValue({
      ...state,
      aiReady: false,
      visionReady: false,
      speechReady: false,
    });
    render(<StreamAnalysisPanel controlState={controlState} autoOn />);
    await screen.findByText(/На сервере не настроен анализ кадров/);
    expect(screen.getByRole("button", { name: "Выбрать трансляцию" })).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Сервер" }));
    expect(screen.getByRole("button", { name: "Запустить на сервере" })).toBeDisabled();
    expect(screen.getByText(/Для звука нужен ключ OpenAI/)).toBeInTheDocument();
    expect(backend.request.mock.calls.every(([path]) => path === "state")).toBe(true);
  });

  it("shows missing server audio and command errors without losing the current source", async () => {
    const current: AnalysisState = {
      ...state,
      active: true,
      source: "server",
      server: {
        enabled: true,
        botId: 12,
        status: "capturing",
        error: null,
        audioRequested: true,
        audioAvailable: false,
      },
    };
    backend.request.mockImplementation(async (path: string) => {
      if (path === "server/stop") throw new Error("Остановка временно недоступна");
      return current;
    });
    render(<StreamAnalysisPanel controlState={controlState} autoOn />);
    await screen.findByText(/Источник: браузер бота №12/);
    expect(
      screen.getByText(/Звук недоступен; сейчас анализируются только кадры/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Анализ запущен из другого окна/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Остановить анализ" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Остановка временно недоступна");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Остановить анализ" })).toBeEnabled(),
    );
    expect(screen.getByRole("radio", { name: "Вкладка" })).toBeDisabled();
  });

  it("does not restore a stopped server source from a delayed polling response", async () => {
    const active: AnalysisState = {
      ...state,
      source: "server",
      server: { ...state.server, enabled: true, status: "waiting" },
    };
    let finishOldPoll!: (state: AnalysisState) => void;
    const oldPoll = new Promise<AnalysisState>((resolve) => {
      finishOldPoll = resolve;
    });
    let finishStop!: () => void;
    const stopReply = new Promise<void>((resolve) => {
      finishStop = resolve;
    });
    let requests = 0;
    backend.request.mockImplementation(async (path: string) => {
      if (path === "server/stop") {
        await stopReply;
        return { ok: true };
      }
      requests++;
      return requests === 1 ? active : requests === 2 ? oldPoll : state;
    });
    let poll!: () => void;
    const realInterval = globalThis.setInterval;
    const interval = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation((callback, delay, ...args) => {
        if (delay === 2_000) {
          poll = callback as () => void;
          return 1 as unknown as ReturnType<typeof setInterval>;
        }
        return realInterval(callback, delay, ...args);
      });
    try {
      render(<StreamAnalysisPanel controlState={controlState} autoOn />);
      await screen.findByText(/Сервер ждёт первого подключённого бота/);
      fireEvent.click(screen.getByRole("button", { name: "Остановить анализ" }));
      act(() => poll());
      await act(async () => {
        finishStop();
        await stopReply;
      });
      await waitFor(() => expect(screen.getByRole("radio", { name: "Вкладка" })).toBeEnabled());
      await act(async () => {
        finishOldPoll(active);
        await oldPoll;
      });
      expect(screen.getByRole("radio", { name: "Вкладка" })).toBeEnabled();
      expect(screen.queryByText(/Сервер ждёт первого подключённого бота/)).not.toBeInTheDocument();
    } finally {
      interval.mockRestore();
    }
  });

  it("does not call the backend or offer capture in demo mode", () => {
    backend.enabled = false;
    render(<StreamAnalysisPanel controlState={controlState} autoOn={false} />);
    expect(screen.getByText(/В деморежиме захват недоступен/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Выбрать трансляцию" })).not.toBeInTheDocument();
    expect(backend.request).not.toHaveBeenCalled();
    expect(backend.instances).toHaveLength(0);
  });
});
