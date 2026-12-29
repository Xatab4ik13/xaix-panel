import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SyntheticViewersPanel, type ViewersState } from "./synthetic-viewers-panel";

const backend = vi.hoisted(() => ({ enabled: true, api: vi.fn() }));
vi.mock("@/lib/api", () => ({
  get API_ENABLED() {
    return backend.enabled;
  },
  api: backend.api,
}));
const empty: ViewersState = {
  enabled: true,
  origin: "http://127.0.0.1:4100",
  operation: null,
  viewers: { running: false, target: 0, connected: 0, errors: 0, lastError: null },
  counter: { total: 0, browser: 0, synthetic: 0 },
  chatOnline: 2,
};
const running: ViewersState = {
  ...empty,
  viewers: { ...empty.viewers!, running: true, target: 1000, connected: 1000 },
  counter: { total: 1001, browser: 1, synthetic: 1000 },
};
beforeEach(() => {
  backend.enabled = true;
  backend.api.mockReset().mockResolvedValue(empty);
});
afterEach(() => cleanup());

describe("main panel local viewer pool", () => {
  it("shows the real split counter and controls viewers without issuing chat or manager commands", async () => {
    backend.api.mockImplementation(async (_method, path) =>
      path === "/viewers/start" ? running : empty,
    );
    render(<SyntheticViewersPanel />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Запустить зрителей" })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Запустить зрителей" }));
    await screen.findByText("Подключено 1000 из 1000");
    expect(screen.getByText("1001")).toBeInTheDocument();
    expect(screen.getByText("1000", { selector: "dd" })).toBeInTheDocument();
    expect(screen.getByText(/не воспроизводят видео и не пишут в чат/)).toBeInTheDocument();
    expect(backend.api).toHaveBeenCalledWith(
      "POST",
      "/viewers/start",
      { count: 1000 },
      expect.any(Object),
    );
    fireEvent.click(screen.getByRole("button", { name: "Остановить зрителей" }));
    await screen.findByText("Пул остановлен");
    expect(backend.api).toHaveBeenCalledWith("POST", "/viewers/stop", {}, expect.any(Object));
    expect(backend.api.mock.calls.every(([, path]) => path.startsWith("/viewers/"))).toBe(true);
  });

  it("keeps stop usable during a pending start and ignores its late response", async () => {
    let finish!: (state: ViewersState) => void;
    const pending = new Promise<ViewersState>((resolve) => {
      finish = resolve;
    });
    backend.api.mockImplementation(async (_method, path) =>
      path === "/viewers/start" ? pending : empty,
    );
    render(<SyntheticViewersPanel />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Запустить зрителей" })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Запустить зрителей" }));
    await screen.findByText("Запускаю тестовые сессии…");
    expect(screen.getByRole("button", { name: "Остановить зрителей" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Остановить зрителей" }));
    await screen.findByText("Пул остановлен");
    await act(async () => {
      finish(running);
      await pending;
    });
    expect(screen.queryByText("Подключено 1000 из 1000")).not.toBeInTheDocument();
    expect(screen.getByText("Пул остановлен")).toBeInTheDocument();
  });

  it("validates session bounds without a backend start request", async () => {
    render(<SyntheticViewersPanel />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Запустить зрителей" })).toBeEnabled(),
    );
    fireEvent.change(screen.getByRole("spinbutton", { name: "Количество тестовых зрителей" }), {
      target: { value: "1001" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Запустить зрителей" }));
    await screen.findByText("Укажи целое количество от 1 до 1000");
    expect(backend.api.mock.calls.some(([method]) => method === "POST")).toBe(false);
  });

  it("does not present stale counter values after an operation error", async () => {
    backend.api.mockImplementation(async (_method, path) => {
      if (path === "/viewers/stop") throw new Error("Площадка недоступна");
      return running;
    });
    render(<SyntheticViewersPanel />);
    await screen.findByText("Подключено 1000 из 1000");
    fireEvent.click(screen.getByRole("button", { name: "Остановить зрителей" }));
    await screen.findByText("Площадка недоступна");
    expect(screen.getByText("Нет свежего состояния")).toBeInTheDocument();
    expect(screen.queryByText("1001")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Остановить зрителей" })).toBeEnabled();
  });

  it("makes no calls in demo mode and explains missing server configuration", async () => {
    backend.enabled = false;
    const result = render(<SyntheticViewersPanel />);
    expect(screen.getByText(/В деморежиме управление недоступно/)).toBeInTheDocument();
    expect(backend.api).not.toHaveBeenCalled();
    result.unmount();
    backend.enabled = true;
    backend.api.mockResolvedValue({
      ...empty,
      enabled: false,
      origin: null,
      viewers: null,
      counter: null,
    });
    render(<SyntheticViewersPanel />);
    await screen.findByText("Локальная площадка не подключена к основному серверу.");
    expect(screen.queryByRole("button", { name: "Запустить зрителей" })).not.toBeInTheDocument();
  });
});
