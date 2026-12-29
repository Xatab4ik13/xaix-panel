import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlaybackViewersPanel, type PlaybackViewersState } from "./playback-viewers-panel";
import { GuestScreenshot } from "./guest-screenshot";

const { api, unauthorized } = vi.hoisted(() => ({
  api: vi.fn(),
  unauthorized: new Set<() => void>(),
}));
vi.mock("@/lib/api", () => ({
  API_ENABLED: true,
  api,
  onUnauthorized: (callback: () => void) => {
    unauthorized.add(callback);
    return () => unauthorized.delete(callback);
  },
}));

const entry = { botId: 1, kind: "entry", capturedAt: "2026-12-01T10:01:01.000Z" } as const;
const failure = { ...entry, kind: "error", capturedAt: "2026-12-01T10:01:31.000Z" } as const;
const manual = { ...entry, kind: "manual", capturedAt: "2026-12-01T10:01:15.000Z" } as const;
const props = { botId: 1, runId: "run-one", canCapture: true, meta: entry, reason: undefined };
const path = "/playback/screenshots/run-one/1";
const camera = "Скриншот гостя №1";
const button = (name: string) => screen.getByRole("button", { name });
const image = () => screen.getByRole("img", { name: "Страница гостя №1" });
const open = () => fireEvent.click(button(camera));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  api.mockReset();
  unauthorized.clear();
});

describe("Guest screenshots", () => {
  it("reads one frame on demand, zooms it and displays a manual replacement without refetching on polls", async () => {
    api
      .mockResolvedValueOnce({ ...entry, jpegBase64: "YWJj" })
      .mockResolvedValueOnce({ ...manual, jpegBase64: "ZGVm" });
    const view = render(<GuestScreenshot {...props} />);
    expect(api).not.toHaveBeenCalled();
    open();
    await screen.findByText(/При входе/);
    expect(api).toHaveBeenCalledWith("GET", path, undefined, { signal: expect.any(AbortSignal) });
    expect(image()).toHaveAttribute("src", "data:image/jpeg;base64,YWJj");
    const modal = screen.getByRole("dialog", { name: camera });
    expect(modal.querySelector("time")).toHaveAttribute("datetime", entry.capturedAt);
    fireEvent.click(button("Увеличить снимок"));
    fireEvent.click(button("Уменьшить снимок"));
    fireEvent.click(button("Обновить снимок"));
    await screen.findByText(/По запросу/);
    expect(api).toHaveBeenLastCalledWith("POST", path, {}, { signal: expect.any(AbortSignal) });
    expect(image()).toHaveAttribute("src", "data:image/jpeg;base64,ZGVm");
    expect(modal.querySelector("time")).toHaveAttribute("datetime", manual.capturedAt);
    view.rerender(<GuestScreenshot {...props} meta={{ ...entry }} />);
    view.rerender(<GuestScreenshot {...props} meta={manual} />);
    expect(api).toHaveBeenCalledTimes(2);
    fireEvent.click(button("Close"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("lets the owner take a first frame with no automatic one, but does not take it implicitly", async () => {
    api.mockResolvedValueOnce({ ...manual, jpegBase64: "ZGVm" });
    render(<GuestScreenshot {...props} meta={undefined} />);
    open();
    expect(screen.getByText("Сохранённого снимка пока нет.")).toBeVisible();
    expect(api).not.toHaveBeenCalled();
    fireEvent.click(button("Обновить снимок"));
    await screen.findByText(/По запросу/);
    expect(image()).toBeVisible();
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("replaces an entry screenshot with the failure screenshot in an open preview", async () => {
    api
      .mockResolvedValueOnce({ ...entry, jpegBase64: "YWJj" })
      .mockResolvedValueOnce({ ...failure, jpegBase64: "eHl6" });
    const view = render(<GuestScreenshot {...props} />);
    open();
    await screen.findByText(/При входе/);
    view.rerender(
      <GuestScreenshot
        {...props}
        meta={failure}
        canCapture={false}
        reason="Видео не появилось на странице"
      />,
    );
    await screen.findByText(/При ошибке/);
    expect(screen.getByText("Видео не появилось на странице")).toBeVisible();
    expect(image()).toHaveAttribute("src", "data:image/jpeg;base64,eHl6");
    expect(screen.queryByRole("button", { name: "Обновить снимок" })).not.toBeInTheDocument();
    expect(api.mock.calls.map((c) => c[0])).toEqual(["GET", "GET"]);
  });

  it("cancels stale reads and ignores late responses even if the request cannot be cancelled", async () => {
    let finish!: (result: unknown) => void;
    api
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValueOnce({ ...failure, jpegBase64: "eHl6" });
    const view = render(<GuestScreenshot {...props} />);
    open();
    const signal = api.mock.calls[0]![3].signal;
    view.rerender(<GuestScreenshot {...props} meta={failure} canCapture={false} />);
    await screen.findByText(/При ошибке/);
    expect(signal.aborted).toBe(true);
    await act(async () => finish({ ...entry, jpegBase64: "YWJj" }));
    expect(image()).toHaveAttribute("src", "data:image/jpeg;base64,eHl6");
  });

  it("does not display the wrong guest or a backend error and allows retry after stop", async () => {
    api
      .mockResolvedValueOnce({ ...entry, botId: 2, jpegBase64: "YWJj" })
      .mockRejectedValueOnce(new Error("private field"))
      .mockResolvedValueOnce({ ...entry, jpegBase64: "YWJj" });
    render(<GuestScreenshot {...props} canCapture={false} />);
    open();
    await screen.findByRole("alert");
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    fireEvent.click(button("Повторить загрузку"));
    expect(await screen.findByRole("alert")).not.toHaveTextContent("private field");
    fireEvent.click(button("Повторить загрузку"));
    await screen.findByText(/При входе/);
    expect(screen.queryByRole("button", { name: "Обновить снимок" })).not.toBeInTheDocument();
  });

  it("clears the preview on a new run or session expiration and keeps images out of ordinary polling", async () => {
    vi.useFakeTimers();
    let state: PlaybackViewersState = {
      enabled: true,
      operation: null,
      url: null,
      target: 0,
      opened: 0,
      playing: 0,
      stalled: 0,
      running: false,
      failed: 1,
      browsers: 0,
      networkBytes: 0,
      sampledAt: null,
      errors: [],
      framesDecoded: 0,
      framesDropped: 0,
      proxyMode: "direct",
      proxySettingsVersion: 1,
      assignedProxies: 0,
      guests: [
        { botId: 1, status: "failed", reason: "Видео не появилось на странице" },
        { botId: 2, status: "stopped" },
      ],
      screenshots: { runId: "run-one", items: [failure] },
    };
    const settings = {
      source: "database",
      version: 1,
      enabled: false,
      canDisable: true,
      running: false,
      items: [],
    };
    api.mockImplementation(async (_method: string, url: string) => {
      if (url === "/playback/state") return state;
      if (url === "/playback/proxies") return settings;
      if (url === path) return { ...failure, jpegBase64: "eHl6" };
      if (url === "/playback/screenshots/run-two/1") return new Promise(() => {});
      throw new Error("unexpected request");
    });
    await act(async () => {
      render(<PlaybackViewersPanel />);
    });
    expect(button("Скриншот гостя №2")).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(api.mock.calls.every((c) => !c[1].includes("screenshots"))).toBe(true);
    await act(async () => {
      open();
    });
    expect(within(screen.getByRole("dialog")).getByText(/При ошибке/)).toBeVisible();
    state = { ...state, screenshots: { runId: "run-two", items: [entry] } };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    open();
    const request = api.mock.calls.at(-1)![3].signal;
    expect(request.aborted).toBe(false);
    act(() => unauthorized.forEach((fn) => fn()));
    expect(request.aborted).toBe(true);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: camera })).not.toBeInTheDocument();
  });
});
