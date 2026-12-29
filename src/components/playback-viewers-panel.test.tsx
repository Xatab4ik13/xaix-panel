import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackViewersPanel, type PlaybackViewersState } from "./playback-viewers-panel";

const backend = vi.hoisted(() => ({
  enabled: true,
  api: vi.fn(),
  unauthorized: new Set<() => void>(),
}));
vi.mock("@/lib/api", () => ({
  get API_ENABLED() {
    return backend.enabled;
  },
  api: backend.api,
  onUnauthorized: (listener: () => void) => {
    backend.unauthorized.add(listener);
    return () => backend.unauthorized.delete(listener);
  },
}));
const stream = "http://127.0.0.1:4100/playback";
const urlInput = () => screen.getByRole("textbox", { name: "Ссылка для видеосессий" });
const enterUrl = (url = stream) => fireEvent.change(urlInput(), { target: { value: url } });

const empty: PlaybackViewersState = {
  enabled: true,
  running: false,
  operation: null,
  url: null,
  target: 0,
  opened: 0,
  playing: 0,
  stalled: 0,
  failed: 0,
  browsers: 0,
  networkBytes: 0,
  sampledAt: null,
  errors: [],
  framesDecoded: 0,
  framesDropped: 0,
  proxyMode: "direct",
  assignedProxies: 0,
};
const running: PlaybackViewersState = {
  ...empty,
  running: true,
  url: "http://127.0.0.1:4100/playback",
  target: 100,
  opened: 98,
  playing: 93,
  stalled: 5,
  failed: 2,
  browsers: 10,
  networkBytes: 250 * 1024 ** 2,
  sampledAt: "2026-12-27T10:00:00.000Z",
  errors: ["Сессия 7: видео не найдено"],
  framesDecoded: 9000,
  framesDropped: 100,
};
const clusterEmpty: PlaybackViewersState = {
  ...empty,
  mode: "cluster",
  maxSessions: 500,
  phase: "idle",
  runId: null,
  prepared: 0,
  verifiedIPs: 0,
  uniqueIPs: null,
  ipCheckedAt: null,
  uncertainSessions: 0,
  workers: Array.from({ length: 5 }, (_, index) => ({
    id: `private-server-${index}`,
    capacity: 100,
    assigned: 0,
    opened: 0,
    playing: 0,
    failed: 0,
    phase: "idle",
    reachable: true,
    lastSeen: "2026-12-27T10:00:00.000Z",
    error: null,
  })),
};
const clusterRunning: PlaybackViewersState = {
  ...clusterEmpty,
  running: true,
  target: 500,
  opened: 500,
  playing: 500,
  phase: "running",
  runId: "private-run-id",
  prepared: 500,
  verifiedIPs: 500,
  uniqueIPs: 500,
  ipCheckedAt: "2026-12-27T10:00:00.000Z",
  proxyMode: "per-session",
  assignedProxies: 500,
  workers: clusterEmpty.workers!.map((server) => ({
    ...server,
    assigned: 100,
    opened: 100,
    playing: 100,
    phase: "running",
  })),
};
const metric = (label: string) =>
  screen.getByText(label, { selector: "dt" }).parentElement?.querySelector("dd");
const start = () => screen.getByRole("button", { name: "Начать просмотр" });
const stop = () => screen.getByRole("button", { name: "Остановить просмотр" });

beforeEach(() => {
  backend.enabled = true;
  backend.api.mockReset().mockResolvedValue(empty);
  backend.unauthorized.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("playback viewers panel", () => {
  it("starts one guest on an independent URL without account, chat or AI requests", async () => {
    const guest = { ...empty, running: true, target: 1, opened: 1, playing: 1, url: stream };
    backend.api.mockImplementation(async (_method, path) =>
      path === "/playback/start" ? guest : empty,
    );
    render(<PlaybackViewersPanel />);
    await waitFor(() => expect(start()).toBeEnabled());
    expect(urlInput()).toHaveValue("");
    expect(screen.getByRole("spinbutton")).toHaveValue(1);
    const url = stream + "?quality=360p";
    enterUrl(url);
    fireEvent.click(start());
    await screen.findByText("Трансляция воспроизводится");
    expect(backend.api).toHaveBeenCalledWith(
      "POST",
      "/playback/start",
      { url, count: 1 },
      expect.any(Object),
    );
    expect(urlInput()).toHaveValue(stream);
    fireEvent.click(stop());
    await screen.findByText("Видеосессии остановлены");
    expect(urlInput()).toHaveValue(url);
    expect(backend.api.mock.calls.every(([, path]) => path.startsWith("/playback/"))).toBe(true);
  });

  it("restores the active guest after navigation without starting a second player", async () => {
    backend.api.mockResolvedValue({
      ...empty,
      running: true,
      url: stream,
      target: 1,
      opened: 1,
      stalled: 1,
    });
    const page = render(<PlaybackViewersPanel />);
    await screen.findByText("Ожидаю видео…");
    expect(urlInput()).toHaveValue(stream);
    expect(urlInput()).toBeDisabled();
    expect(stop()).toBeEnabled();
    page.unmount();
    expect(backend.api.mock.calls.map(([method]) => method)).toEqual(["GET"]);
  });

  it("rejects external HTTP and unapproved origins before sending a guest command", async () => {
    backend.api.mockResolvedValue({ ...empty, allowedOrigins: ["https://example.test"] });
    render(<PlaybackViewersPanel />);
    await waitFor(() => expect(start()).toBeEnabled());
    enterUrl("http://example.test/live");
    fireEvent.click(start());
    expect(screen.getByRole("alert")).toHaveTextContent("нужна ссылка HTTPS");
    enterUrl("https://other.test/live");
    fireEvent.click(start());
    expect(screen.getByRole("alert")).toHaveTextContent("нет в списке разрешённых");
    expect(backend.api.mock.calls.some(([method]) => method === "POST")).toBe(false);
  });

  it("starts 100 players by URL, distinguishes playback from opened sessions and stops independently of chat", async () => {
    backend.api.mockImplementation(async (_method, path) =>
      path === "/playback/start" ? running : empty,
    );
    render(<PlaybackViewersPanel />);
    await waitFor(() => expect(start()).toBeEnabled());
    enterUrl();
    fireEvent.change(screen.getByRole("spinbutton", { name: "Количество видеосессий" }), {
      target: { value: "100" },
    });
    fireEvent.click(start());
    await screen.findByText("Воспроизводят 93 из 100");
    expect(metric("Открыто")).toHaveTextContent("98");
    expect(metric("Воспроизводят")).toHaveTextContent("93");
    expect(metric("Ожидают видео")).toHaveTextContent("5");
    expect(metric("Ошибки")).toHaveTextContent("2");
    expect(screen.getByTestId("playback-traffic")).toHaveTextContent("250.0 МиБ");
    expect(screen.getByTestId("playback-connection")).toHaveTextContent("Подключение: напрямую");
    expect(screen.getByText(/не является её счётчиком зрителей/)).toBeInTheDocument();
    expect(backend.api).toHaveBeenCalledWith(
      "POST",
      "/playback/start",
      {
        url: "http://127.0.0.1:4100/playback",
        count: 100,
      },
      expect.any(Object),
    );
    expect(start()).toBeDisabled();
    fireEvent.click(stop());
    await screen.findByText("Видеосессии остановлены");
    expect(backend.api).toHaveBeenCalledWith("POST", "/playback/stop", {}, expect.any(Object));
    expect(backend.api.mock.calls.every(([, path]) => path.startsWith("/playback/"))).toBe(true);
  });

  it("shows proxy assignments without presenting them as confirmed external IPs", async () => {
    backend.api.mockResolvedValue({ ...running, proxyMode: "per-session", assignedProxies: 100 });
    render(<PlaybackViewersPanel />);
    await screen.findByText("Назначено прокси: 100");
    expect(
      screen.getByText("Назначения не подтверждают уникальность внешних IP."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Подключение: напрямую")).not.toBeInTheDocument();
  });

  it("starts 500 sessions and shows server allocations and the time of pre-entry IP checks", async () => {
    backend.api.mockImplementation(async (_method, path) =>
      path === "/playback/start" ? clusterRunning : clusterEmpty,
    );
    const { container } = render(<PlaybackViewersPanel />);
    await waitFor(() => expect(start()).toBeEnabled());
    enterUrl();
    const count = screen.getByRole("spinbutton", { name: "Количество видеосессий" });
    expect(count).toHaveAttribute("max", "500");
    fireEvent.change(count, { target: { value: "500" } });
    fireEvent.click(start());
    await screen.findByText("Воспроизводят 500 из 500");
    expect(backend.api).toHaveBeenCalledWith(
      "POST",
      "/playback/start",
      { url: "http://127.0.0.1:4100/playback", count: 500 },
      expect.any(Object),
    );
    expect(screen.getByText("Серверов: 5 · Общий лимит: 500 сессий")).toBeInTheDocument();
    const table = screen.getByRole("table", { name: "Серверы видеосессий" });
    expect(within(table).getAllByRole("row")).toHaveLength(6);
    expect(within(table).getAllByText("100 / 100")).toHaveLength(5);
    expect(screen.getByTestId("playback-ip-check")).toHaveTextContent(
      "Разных внешних IP: 500 — проверены перед входом.",
    );
    expect(screen.getByTestId("playback-ip-check")).toHaveTextContent(
      "не подтверждает учёт сессий счётчиком площадки",
    );
    expect(container.querySelector("time")).toHaveAttribute("datetime", clusterRunning.ipCheckedAt);
    expect(container).not.toHaveTextContent("private-server");
    expect(container).not.toHaveTextContent("private-run-id");
    fireEvent.click(stop());
    await screen.findByText("Видеосессии остановлены");
  });

  it("uses the configured server capacity rather than always allowing 500", async () => {
    backend.api.mockResolvedValue({ ...clusterEmpty, maxSessions: 240 });
    render(<PlaybackViewersPanel />);
    await waitFor(() => expect(start()).toBeEnabled());
    enterUrl();
    const count = screen.getByRole("spinbutton", { name: "Количество видеосессий" });
    expect(count).toHaveAttribute("max", "240");
    fireEvent.change(count, { target: { value: "241" } });
    fireEvent.click(start());
    await screen.findByText("Укажи целое количество от 1 до 240");
    expect(backend.api.mock.calls.some(([method]) => method === "POST")).toBe(false);
    fireEvent.change(count, { target: { value: "240" } });
    fireEvent.click(start());
    await waitFor(() =>
      expect(backend.api).toHaveBeenCalledWith(
        "POST",
        "/playback/start",
        { url: "http://127.0.0.1:4100/playback", count: 240 },
        expect.any(Object),
      ),
    );
  });

  it("shows preparation before playback and reports a duplicate-IP failure without claiming viewers", async () => {
    const preparing: PlaybackViewersState = {
      ...clusterEmpty,
      target: 500,
      operation: "starting",
      phase: "preparing",
      verifiedIPs: 200,
      prepared: 200,
      workers: clusterEmpty.workers!.map((server) => ({
        ...server,
        assigned: 100,
        phase: "preparing",
      })),
    };
    backend.api.mockResolvedValueOnce(preparing).mockResolvedValue({
      ...clusterEmpty,
      phase: "failed",
      errors: ["Прокси возвращают повторяющиеся внешние IP. Запуск отменён."],
    });
    vi.useFakeTimers();
    await act(async () => {
      render(<PlaybackViewersPanel />);
    });
    expect(screen.getByText("Проверяю прокси: 200 из 500")).toBeInTheDocument();
    expect(start()).toBeDisabled();
    expect(stop()).toBeEnabled();
    expect(metric("Воспроизводят")).toHaveTextContent("0");
    expect(screen.getByTestId("playback-ip-check")).toHaveTextContent("пока не подтверждены");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText("Запуск не завершён")).toBeInTheDocument();
    expect(
      screen.getByText("Прокси возвращают повторяющиеся внешние IP. Запуск отменён."),
    ).toBeInTheDocument();
    expect(start()).toBeEnabled();
    expect(screen.queryByText("Воспроизводят 500 из 500")).not.toBeInTheDocument();
  });

  it("keeps unknown server sessions out of confirmed totals and allows stop retries", async () => {
    const recovering: PlaybackViewersState = {
      ...clusterRunning,
      phase: "recovering",
      uncertainSessions: 0,
      workers: clusterRunning.workers!.map((server, index) =>
        index === 0 ? { ...server, phase: "offline", reachable: false } : server,
      ),
    };
    backend.api
      .mockResolvedValueOnce(recovering)
      .mockRejectedValueOnce(new Error("Ответ на остановку не получен"))
      .mockResolvedValue(clusterEmpty);
    render(<PlaybackViewersPanel />);
    await screen.findByText("Восстанавливаю связь с серверами…");
    expect(screen.getByText(/Состояние сессий неизвестно: 100/)).toBeInTheDocument();
    expect(metric("Воспроизводят")).toHaveTextContent("—");
    expect(screen.getByText("— / —")).toBeInTheDocument();
    expect(screen.getByText("Нет связи")).toBeInTheDocument();
    expect(screen.getByTestId("playback-ip-check")).not.toHaveTextContent("Разных внешних IP: 500");
    expect(start()).toBeDisabled();
    expect(stop()).toBeEnabled();
    fireEvent.click(stop());
    await screen.findByText("Ответ на остановку не получен");
    expect(stop()).toBeEnabled();
    expect(start()).toBeDisabled();
    fireEvent.click(stop());
    await screen.findByText("Видеосессии остановлены");
    expect(start()).toBeEnabled();
    expect(backend.api.mock.calls.filter(([, path]) => path === "/playback/stop")).toHaveLength(2);
  });

  it("hides old server and IP counts when the coordinator cannot be reached", async () => {
    backend.api.mockResolvedValueOnce(clusterRunning).mockRejectedValue(new Error("Нет связи"));
    vi.useFakeTimers();
    await act(async () => {
      render(<PlaybackViewersPanel />);
    });
    expect(screen.getByText("Воспроизводят 500 из 500")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText("Нет свежего состояния")).toBeInTheDocument();
    expect(screen.getByText(/Состояние сессий неизвестно: 500/)).toBeInTheDocument();
    expect(screen.getAllByText("— / —")).toHaveLength(5);
    expect(screen.queryByText("100 / 100")).not.toBeInTheDocument();
    expect(metric("Открыто")).toHaveTextContent("—");
    expect(screen.getByTestId("playback-ip-check")).toHaveTextContent("нет свежего состояния");
    expect(start()).toBeDisabled();
    expect(stop()).toBeEnabled();
  });

  it("preserves cleanup controls and the backend reason after launch admission is disabled", async () => {
    const error = "Связь с базой потеряна. Управление остановлено; перезапустите API.";
    const disabledRunning: PlaybackViewersState = {
      ...clusterRunning,
      enabled: false,
      phase: "recovering",
      uncertainSessions: 100,
      errors: [error],
    };
    backend.api.mockImplementation(async (_method, path) =>
      path === "/playback/stop"
        ? { ...clusterEmpty, enabled: false, errors: [error] }
        : disabledRunning,
    );
    render(<PlaybackViewersPanel />);
    await screen.findByText("Восстанавливаю связь с серверами…");
    expect(screen.getByText(/Связь с базой потеряна/)).toBeInTheDocument();
    expect(screen.getByText(/Состояние сессий неизвестно: 100/)).toBeInTheDocument();
    expect(start()).toBeDisabled();
    expect(stop()).toBeEnabled();
    expect(metric("Воспроизводят")).toHaveTextContent("—");
    fireEvent.click(stop());
    await waitFor(() =>
      expect(backend.api).toHaveBeenCalledWith("POST", "/playback/stop", {}, expect.any(Object)),
    );
    expect(screen.getByText(error)).toBeInTheDocument();
    expect(
      screen.queryByText("Адреса для проверки ещё не настроены на сервере."),
    ).not.toBeInTheDocument();
  });

  it("can stop while start is pending and ignores a late start response", async () => {
    let finish!: (value: PlaybackViewersState) => void;
    const pending = new Promise<PlaybackViewersState>((resolve) => {
      finish = resolve;
    });
    backend.api.mockImplementation(async (_method, path) =>
      path === "/playback/start" ? pending : empty,
    );
    render(<PlaybackViewersPanel />);
    await waitFor(() => expect(start()).toBeEnabled());
    enterUrl();
    fireEvent.click(start());
    await screen.findByText("Открываю видеосессии…");
    expect(stop()).toBeEnabled();
    fireEvent.click(stop());
    await screen.findByText("Видеосессии остановлены");
    await act(async () => {
      finish(running);
      await pending;
    });
    expect(screen.queryByText("Воспроизводят 93 из 100")).not.toBeInTheDocument();
    expect(stop()).toBeDisabled();
    expect(start()).toBeEnabled();
  });

  it("discards a state poll started before a stop command", async () => {
    let finish!: (value: PlaybackViewersState) => void;
    const pending = new Promise<PlaybackViewersState>((resolve) => {
      finish = resolve;
    });
    backend.api
      .mockResolvedValueOnce(running)
      .mockImplementation(async (_method, path) => (path === "/playback/state" ? pending : empty));
    vi.useFakeTimers();
    await act(async () => {
      render(<PlaybackViewersPanel />);
    });
    expect(screen.getByText("Воспроизводят 93 из 100")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await act(async () => {
      fireEvent.click(stop());
    });
    expect(screen.getByText("Видеосессии остановлены")).toBeInTheDocument();
    await act(async () => {
      finish(running);
      await pending;
    });
    expect(screen.getByText("Видеосессии остановлены")).toBeInTheDocument();
    expect(metric("Воспроизводят")).toHaveTextContent("0");
  });

  it("hides stale metrics after polling fails but preserves emergency stop", async () => {
    backend.api.mockResolvedValueOnce(running).mockImplementation(async (_method, path) => {
      if (path === "/playback/state") throw new Error("Нет связи с сервером");
      return empty;
    });
    vi.useFakeTimers();
    await act(async () => {
      render(<PlaybackViewersPanel />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText("Нет свежего состояния")).toBeInTheDocument();
    expect(metric("Воспроизводят")).toHaveTextContent("—");
    expect(screen.getByTestId("playback-traffic")).toHaveTextContent("—");
    expect(screen.queryByTestId("playback-connection")).not.toBeInTheDocument();
    expect(stop()).toBeEnabled();
    await act(async () => {
      fireEvent.click(stop());
    });
    expect(screen.getByText("Видеосессии остановлены")).toBeInTheDocument();
  });

  it("allows stop after a failed start because its outcome may be unknown", async () => {
    backend.api.mockImplementation(async (_method, path) => {
      if (path === "/playback/start") throw new Error("Нет связи с сервером");
      return empty;
    });
    render(<PlaybackViewersPanel />);
    await waitFor(() => expect(start()).toBeEnabled());
    enterUrl();
    fireEvent.click(start());
    await screen.findByText("Нет свежего состояния");
    expect(stop()).toBeEnabled();
    fireEvent.click(stop());
    await screen.findByText("Видеосессии остановлены");
  });

  it("validates bounds and URL before sending a start request", async () => {
    render(<PlaybackViewersPanel />);
    await waitFor(() => expect(start()).toBeEnabled());
    enterUrl();
    fireEvent.change(screen.getByRole("spinbutton", { name: "Количество видеосессий" }), {
      target: { value: "101" },
    });
    fireEvent.click(start());
    await screen.findByText("Укажи целое количество от 1 до 100");
    fireEvent.change(screen.getByRole("spinbutton", { name: "Количество видеосессий" }), {
      target: { value: "10" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Ссылка для видеосессий" }), {
      target: { value: "https://name:secret@example.com/stream" },
    });
    fireEvent.click(start());
    await screen.findByText("Вставь HTTP(S)-ссылку без логина, пароля и фрагмента");
    expect(backend.api.mock.calls.some(([method]) => method === "POST")).toBe(false);
  });

  it("clears private state and stops polling on authentication expiry", async () => {
    backend.api.mockResolvedValue({
      ...clusterRunning,
      workers: clusterRunning.workers!.map((server) => ({
        ...server,
        origin: "https://private-server.example",
        token: "private-server-token",
        error: "private-server-credentials",
      })),
    });
    vi.useFakeTimers();
    await act(async () => {
      render(<PlaybackViewersPanel />);
    });
    expect(screen.getByText("Воспроизводят 500 из 500")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("private-server");
    await act(async () => {
      for (const listener of backend.unauthorized) listener();
    });
    expect(screen.getByText("Сессия пульта истекла. Войди снова.")).toBeInTheDocument();
    expect(screen.queryByText("Воспроизводят 500 из 500")).not.toBeInTheDocument();
    expect(screen.queryByRole("table", { name: "Серверы видеосессий" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Остановить просмотр" })).not.toBeInTheDocument();
    const requests = backend.api.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(backend.api).toHaveBeenCalledTimes(requests);
  });

  it("does not request playback in demo mode and explains disabled server configuration", async () => {
    backend.enabled = false;
    const first = render(<PlaybackViewersPanel />);
    expect(screen.getByText(/В деморежиме управление недоступно/)).toBeInTheDocument();
    expect(backend.api).not.toHaveBeenCalled();
    first.unmount();
    backend.enabled = true;
    backend.api.mockResolvedValue({ ...empty, enabled: false });
    render(<PlaybackViewersPanel />);
    await screen.findByText("Адреса для проверки ещё не настроены на сервере.");
    expect(screen.queryByRole("button", { name: "Начать просмотр" })).not.toBeInTheDocument();
  });
});
