import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlaybackViewersPanel, type PlaybackViewersState } from "./playback-viewers-panel";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({
  API_ENABLED: true,
  api,
  onUnauthorized: () => () => {},
}));

const origin = "https://example.test";
const empty: PlaybackViewersState = {
  enabled: false,
  allowedOrigins: [],
  originsVersion: 0,
  canManageOrigins: true,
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
const ready = { ...empty, enabled: true, allowedOrigins: [origin], originsVersion: 1 };
const button = (name: string) => screen.getByRole("button", { name });
const address = () => screen.getByLabelText("Адрес площадки");
const add = (value: string) => {
  fireEvent.change(address(), { target: { value } });
  fireEvent.click(button("Добавить площадку"));
};
const writes = () => api.mock.calls.filter(([method]) => method !== "GET");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  api.mockReset();
});

describe("Guest playback origins", () => {
  it("adds the first site, then removes it only after confirmation with the new version", async () => {
    api
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(ready)
      .mockResolvedValue({
        ...empty,
        originsVersion: 2,
      });
    render(<PlaybackViewersPanel />);
    await screen.findByLabelText("Адрес площадки");
    add("https://Example.test/");
    await screen.findByRole("button", { name: "Удалить " + origin });
    expect(button("Начать просмотр")).toBeEnabled();
    fireEvent.click(button("Удалить " + origin));
    const dialog = within(await screen.findByRole("alertdialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Отмена" }));
    expect(writes()).toEqual([
      [
        "PUT",
        "/playback/origins",
        { origin },
        expect.objectContaining({ headers: { "if-match": '"0"' } }),
      ],
    ]);
    fireEvent.click(button("Удалить " + origin));
    const confirmed = within(await screen.findByRole("alertdialog"));
    fireEvent.click(confirmed.getByRole("button", { name: "Удалить" }));
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Удалить " + origin })).not.toBeInTheDocument();
      expect(address()).toBeEnabled();
    });
    expect(writes()).toHaveLength(2);
    expect(api).toHaveBeenCalledWith(
      "DELETE",
      "/playback/origins",
      { origin },
      expect.objectContaining({ headers: { "if-match": '"1"' } }),
    );
    expect(screen.queryByRole("button", { name: "Начать просмотр" })).not.toBeInTheDocument();
  });

  it("shows a moderator the list without controls for editing it", async () => {
    api.mockResolvedValue({ ...ready, canManageOrigins: false });
    render(<PlaybackViewersPanel />);
    await screen.findByText(origin, { exact: false });
    expect(screen.queryByLabelText("Адрес площадки")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Удалить " + origin })).not.toBeInTheDocument();
    expect(button("Начать просмотр")).toBeEnabled();
    expect(writes()).toHaveLength(0);
  });

  it("locks origin changes during playback without blocking stop", async () => {
    api.mockResolvedValue({ ...ready, running: true, url: origin + "/live", target: 1, opened: 1 });
    render(<PlaybackViewersPanel />);
    await screen.findByLabelText("Адрес площадки");
    expect(address()).toBeDisabled();
    expect(button("Удалить " + origin)).toBeDisabled();
    expect(button("Остановить просмотр")).toBeEnabled();
    expect(writes()).toHaveLength(0);
  });

  it("rejects a stream path before sending it and displays a server error without dropping the list", async () => {
    api.mockResolvedValue(ready);
    render(<PlaybackViewersPanel />);
    await screen.findByLabelText("Адрес площадки");
    add("https://media.example.test/watch");
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(writes()).toHaveLength(0);
    const message = "Не удалось сохранить список площадок.";
    api.mockRejectedValueOnce(new Error(message));
    add("https://media.example.test");
    await screen.findByText(message);
    expect(button("Удалить " + origin)).toBeInTheDocument();
    expect(writes()).toHaveLength(1);
  });

  it("revalidates a draft stream against the reduced list before allowing a launch", async () => {
    const other = "https://other.example.test";
    api.mockResolvedValueOnce({ ...ready, allowedOrigins: [origin, other] }).mockResolvedValue({
      ...ready,
      originsVersion: 2,
      allowedOrigins: [other],
    });
    render(<PlaybackViewersPanel />);
    const remove = await screen.findByRole("button", { name: "Удалить " + origin });
    fireEvent.change(screen.getByLabelText("Ссылка для видеосессий"), {
      target: { value: origin + "/live" },
    });
    fireEvent.click(remove);
    const dialog = within(await screen.findByRole("alertdialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Удалить" }));
    await waitFor(() => expect(button("Удалить " + other)).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Удалить " + origin })).not.toBeInTheDocument();
    fireEvent.click(button("Начать просмотр"));
    expect(screen.getByRole("alert")).toHaveTextContent(/нет в списке разрешённых/);
    expect(writes()).toHaveLength(1);
  });

  it("blocks launch during a write and ignores a stale state poll completed after it", async () => {
    let finishPoll!: (value: PlaybackViewersState) => void;
    let finishWrite!: (value: PlaybackViewersState) => void;
    const poll = new Promise<PlaybackViewersState>((resolve) => {
      finishPoll = resolve;
    });
    const write = new Promise<PlaybackViewersState>((resolve) => {
      finishWrite = resolve;
    });
    api.mockResolvedValueOnce(ready).mockReturnValueOnce(poll).mockReturnValueOnce(write);
    vi.useFakeTimers();
    await act(async () => {
      render(<PlaybackViewersPanel />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    const second = "https://media.example.test";
    add(second);
    expect(button("Начать просмотр")).toBeDisabled();
    await act(async () => {
      finishWrite({ ...ready, allowedOrigins: [origin, second], originsVersion: 2 });
      await write;
    });
    await act(async () => {
      finishPoll(ready);
      await poll;
    });
    expect(button("Удалить " + second)).toBeEnabled();
    expect(button("Начать просмотр")).toBeEnabled();
    expect(writes()).toHaveLength(1);
  });
});
