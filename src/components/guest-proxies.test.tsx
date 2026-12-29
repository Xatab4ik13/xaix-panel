import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlaybackViewersPanel, type PlaybackViewersState } from "./playback-viewers-panel";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({
  API_ENABLED: true,
  api,
  onUnauthorized: () => () => {},
}));

const stream = "http://127.0.0.1:4100/playback";
const assignment = (botId: number) => ({
  botId,
  name: `Гость №${botId}`,
  server: `http://127.0.0.1:${4100 + botId}`,
  username: "",
  passwordConfigured: false,
});

const initial = {
  source: "database",
  version: 1,
  enabled: true,
  canDisable: true,
  running: false,
  items: [assignment(1)],
};

const button = (name: string) => screen.getByRole("button", { name });
const count = () => screen.getByLabelText("Количество видеосессий");
const table = () => screen.getByRole("table", { name: "Гости и прокси" });
const assignments = (size: number) => Array.from({ length: size }, (_, i) => assignment(i + 1));
const guestRow = (id: number) =>
  within(table()).getByLabelText(`Изменить прокси гостя №${id}`).closest("tr")!;
const change = (element: HTMLElement, value: string) =>
  fireEvent.change(element, { target: { value } });

async function openPanel(
  overrides: Partial<typeof initial> = {},
  playbackEnabled = true,
  state: Partial<PlaybackViewersState> = {},
) {
  let settings = { ...initial, ...overrides };
  const target = settings.running ? settings.items.length : 0;
  const playback = (): PlaybackViewersState => ({
    enabled: playbackEnabled,
    running: settings.running,
    operation: null,
    url: settings.running ? stream : null,
    target,
    opened: settings.running ? 1 : 0,
    playing: settings.running ? 1 : 0,
    stalled: 0,
    failed: 0,
    browsers: settings.running ? 1 : 0,
    networkBytes: 0,
    sampledAt: null,
    errors: [],
    framesDecoded: 0,
    framesDropped: 0,
    proxyMode: settings.enabled ? "per-session" : "direct",
    assignedProxies: settings.enabled ? target : 0,
    proxySettingsVersion: settings.version,
    ...state,
  });
  api.mockImplementation(async (method: string, path: string) => {
    if (method === "GET" && path === "/playback/state") return playback();
    if (method === "GET" && path === "/playback/proxies") return settings;
    if (method === "POST" && path === "/playback/start")
      return { ...playback(), running: true, target: settings.items.length, url: stream };
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  render(<PlaybackViewersPanel />);
  await screen.findByRole("table", { name: "Гости и прокси" });
  if (playbackEnabled && !settings.running)
    change(screen.getByLabelText("Ссылка для видеосессий"), stream);
  return (patch: Partial<typeof initial>) => {
    api.mockImplementationOnce(async () => {
      settings = { ...settings, ...patch, version: settings.version + 1 };
      return settings;
    });
  };
}

async function addSecondGuest() {
  change(count(), "2");
  fireEvent.click(button("Добавить прокси гостю №2"));
  return within(await screen.findByRole("dialog"));
}

afterEach(() => {
  cleanup();
  api.mockReset();
});

describe("Guest proxy assignments", () => {
  it("lists every saved assignment in direct mode even before selecting a site or increasing the count", async () => {
    const update = await openPanel({ enabled: false, items: assignments(20) }, false);
    expect(count()).toHaveValue(1);
    expect(screen.queryByRole("combobox", { name: "Гостевой плеер" })).not.toBeInTheDocument();
    expect(within(table()).getAllByLabelText(/^Изменить прокси гостя №/)).toHaveLength(20);
    expect(guestRow(1)).toHaveTextContent("127.0.0.1:4101");
    expect(guestRow(20)).toHaveTextContent("127.0.0.1:4120");
    update({ enabled: true });
    fireEvent.click(button("Выбрать все 20"));
    await waitFor(() => expect(count()).toHaveValue(20));
    expect(screen.getByText("Назначено 20 из 20")).toBeInTheDocument();
    expect(api).toHaveBeenCalledWith(
      "PUT",
      "/playback/proxies/mode",
      { enabled: true },
      expect.objectContaining({ headers: { "if-match": '"1"' } }),
    );
    expect(api.mock.calls.filter(([method]) => method !== "GET")).toHaveLength(1);
    expect(api.mock.calls.some(([, path]) => path === "/playback/start")).toBe(false);
  });

  it("keeps the prior selection if the server rejects the switch from direct mode", async () => {
    await openPanel({ enabled: false, items: assignments(20) });
    api.mockRejectedValueOnce(new Error("Не удалось включить прокси."));
    fireEvent.click(button("Выбрать все 20"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Не удалось включить прокси.");
    expect(count()).toHaveValue(1);
    expect(api.mock.calls.some(([, path]) => path === "/playback/start")).toBe(false);
  });

  it("selects all assigned guests without a write or an implicit start in proxy mode", async () => {
    await openPanel({ items: assignments(20) });
    fireEvent.click(button("Выбрать все 20"));
    await waitFor(() => expect(count()).toHaveValue(20));
    expect(api.mock.calls.every(([method]) => method === "GET")).toBe(true);
  });

  it("submits a single versioned playback command for the full group from a count of one", async () => {
    await openPanel({ items: assignments(20), version: 23 }, true, {
      allowedOrigins: [new URL(stream).origin],
    });
    expect(count()).toHaveValue(1);
    fireEvent.click(button("Запустить всех (20)"));
    await waitFor(() => expect(button("Остановить просмотр")).toBeEnabled());
    expect(api).toHaveBeenCalledWith(
      "POST",
      "/playback/start",
      { url: stream, count: 20, proxySettingsVersion: 23 },
      expect.any(Object),
    );
    expect(api.mock.calls.filter(([method]) => method !== "GET")).toHaveLength(1);
  });

  it("starts with the confirmed mode revision when switching the whole group from direct mode", async () => {
    const update = await openPanel({ items: assignments(20), version: 31, enabled: false });
    update({ enabled: true });
    fireEvent.click(button("Запустить всех (20) через прокси"));
    await waitFor(() => expect(count()).toHaveValue(20));
    expect(api.mock.calls.filter(([method]) => method !== "GET")).toEqual([
      [
        "PUT",
        "/playback/proxies/mode",
        { enabled: true },
        expect.objectContaining({ headers: { "if-match": '"31"' } }),
      ],
      [
        "POST",
        "/playback/start",
        { url: stream, count: 20, proxySettingsVersion: 32 },
        expect.any(Object),
      ],
    ]);
  });

  it("never falls back to direct playback if the mode update fails", async () => {
    await openPanel({ items: assignments(20), enabled: false });
    api.mockRejectedValueOnce(new Error("Сервер не подтвердил смену режима."));
    fireEvent.click(button("Запустить всех (20) через прокси"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Сервер не подтвердил смену режима.",
    );
    expect(count()).toHaveValue(1);
    expect(api.mock.calls.some(([, path]) => path === "/playback/start")).toBe(false);
  });

  it("applies the same origin check to the entire group", async () => {
    await openPanel({ items: assignments(20) }, true, {
      allowedOrigins: ["https://other.example.test"],
    });
    fireEvent.click(button("Запустить всех (20)"));
    expect(screen.getByRole("alert")).toHaveTextContent("нет в списке разрешённых");
    expect(api.mock.calls.every(([method]) => method === "GET")).toBe(true);
  });

  it("matches unordered observations by guest number and distinguishes an open page from playback", async () => {
    await openPanel({ running: true, items: assignments(5) }, true, {
      opened: 2,
      playing: 1,
      stalled: 1,
      failed: 1,
      guests: [
        { botId: 5, status: "failed", reason: "Страница не открылась" },
        { botId: 3, status: "waiting" },
        { botId: 1, status: "queued" },
        { botId: 4, status: "playing" },
        { botId: 2, status: "opening" },
      ],
    });
    expect(guestRow(1)).toHaveTextContent("В очереди");
    expect(guestRow(2)).toHaveTextContent("Подключается");
    expect(guestRow(3)).toHaveTextContent("Ждёт видео");
    expect(guestRow(4)).toHaveTextContent("Воспроизводит");
    expect(guestRow(5)).toHaveTextContent("Ошибка");
    expect(guestRow(5)).toHaveTextContent("Страница не открылась");
    expect(button("Остановить просмотр")).toBeEnabled();
    fireEvent.click(button("Только ошибки (1)"));
    expect(within(table()).getAllByRole("rowheader")).toHaveLength(1);
    expect(guestRow(5)).toHaveTextContent("Страница не открылась");
    fireEvent.click(button("Показать всех"));
    expect(within(table()).getAllByRole("rowheader")).toHaveLength(5);
    expect(guestRow(4)).toHaveTextContent("Воспроизводит");
    expect(api.mock.calls.every(([method]) => method === "GET")).toBe(true);
  });

  it("does not infer individual playback from aggregate counters", async () => {
    await openPanel({ running: true, items: assignments(2) });
    expect(guestRow(1)).toHaveTextContent("Нет данных");
    expect(guestRow(2)).toHaveTextContent("Нет данных");
  });

  it("shows stopped guests and previous failures after the run is over", async () => {
    await openPanel({ items: assignments(2) }, true, {
      guests: [
        { botId: 1, status: "stopped" },
        { botId: 2, status: "failed" },
      ],
    });
    expect(guestRow(1)).toHaveTextContent("Остановлен");
    expect(guestRow(2)).toHaveTextContent("Ошибка");
  });

  it("supports configuring guest proxies before a playback origin is configured", async () => {
    await openPanel({}, false);
    expect(screen.getByText(/Адреса для проверки ещё не настроены/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Начать просмотр" })).not.toBeInTheDocument();
    const dialog = await addSecondGuest();
    expect(dialog.getByLabelText("HTTP-адрес прокси")).toBeEnabled();
    expect(api.mock.calls.every(([method]) => method === "GET")).toBe(true);
  });

  it("saves the selected guest with its version and never writes to chat accounts", async () => {
    const update = await openPanel();
    const dialog = await addSecondGuest();
    change(dialog.getByLabelText("HTTP-адрес прокси"), "127.0.0.1:4102");
    change(dialog.getByLabelText("Логин прокси"), "test");
    change(dialog.getByLabelText("Новый пароль прокси"), "test-password");
    update({
      items: [assignment(1), { ...assignment(2), username: "test", passwordConfigured: true }],
    });
    fireEvent.click(dialog.getByRole("button", { name: "Сохранить прокси" }));

    await screen.findByText("Назначено 2 из 2");
    expect(api).toHaveBeenCalledWith(
      "PUT",
      "/playback/proxies/2",
      { server: "http://127.0.0.1:4102", username: "test", password: "test-password" },
      expect.objectContaining({ headers: { "if-match": '"1"' } }),
    );
    expect(api.mock.calls.every(([, path]) => path.startsWith("/playback/"))).toBe(true);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(button("Запустить всех (2)")).toBeEnabled();
  });

  it("does not substitute a later assignment for a missing guest", async () => {
    await openPanel({ items: [assignment(1), assignment(3)] });
    change(count(), "2");
    expect(screen.getByText("Назначено 1 из 2")).toBeInTheDocument();
    expect(screen.getByText(/Для гостя №2 не назначен прокси/)).toBeInTheDocument();
    expect(guestRow(3)).toHaveTextContent("127.0.0.1:4103");
    expect(button("Выбрать все 2")).toBeDisabled();
    expect(button("Запустить всех (2)")).toBeDisabled();
    expect(button("Начать просмотр")).toBeDisabled();
    fireEvent.click(button("Запустить всех (2)"));
    fireEvent.click(button("Начать просмотр"));
    expect(api.mock.calls.every(([method]) => method === "GET")).toBe(true);
  });

  it("locks configuration while playback is active but keeps stop available", async () => {
    await openPanel({ running: true });
    expect(button("Изменить прокси гостя №1")).toBeDisabled();
    expect(button("Подключаться напрямую")).toBeDisabled();
    expect(button("Остановить просмотр")).toBeEnabled();
  });

  it("allows direct playback only after an explicit mode change", async () => {
    const update = await openPanel();
    change(count(), "2");
    expect(button("Начать просмотр")).toBeDisabled();
    update({ enabled: false });
    fireEvent.click(button("Подключаться напрямую"));
    await waitFor(() => expect(button("Начать просмотр")).toBeEnabled());
    expect(api).toHaveBeenCalledWith(
      "PUT",
      "/playback/proxies/mode",
      { enabled: false },
      expect.objectContaining({ headers: { "if-match": '"1"' } }),
    );
    expect(button("Включить прокси")).toBeEnabled();
    expect(api.mock.calls.some(([method]) => method === "DELETE")).toBe(false);
  });

  it("removing an assignment does not quietly enable a direct connection", async () => {
    const update = await openPanel();
    fireEvent.click(button("Изменить прокси гостя №1"));
    const dialog = within(await screen.findByRole("dialog"));
    update({ items: [] });
    fireEvent.click(dialog.getByRole("button", { name: "Удалить назначение" }));
    await screen.findByText(/Для гостя №1 не назначен прокси/);
    expect(api).toHaveBeenCalledWith(
      "DELETE",
      "/playback/proxies/1",
      undefined,
      expect.objectContaining({ headers: { "if-match": '"1"' } }),
    );
    expect(button("Начать просмотр")).toBeDisabled();
    expect(button("Подключаться напрямую")).toBeEnabled();
  });

  it("keeps the form open after a duplicate is rejected", async () => {
    await openPanel();
    const dialog = await addSecondGuest();
    const address = dialog.getByLabelText("HTTP-адрес прокси");
    change(address, assignment(1).server);
    const message = "Этот прокси уже назначен другому гостю.";
    api.mockRejectedValueOnce(new Error(message));
    fireEvent.click(dialog.getByRole("button", { name: "Сохранить прокси" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent(message);
    expect(address).toHaveValue(assignment(1).server);
    expect(dialog.getByRole("button", { name: "Сохранить прокси" })).toBeEnabled();
  });
});
