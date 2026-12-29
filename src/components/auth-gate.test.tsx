import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthGate } from "./auth-gate";

const backend = vi.hoisted(() => ({
  api: vi.fn(),
  syncAll: vi.fn(),
  startLive: vi.fn(),
  stopLive: vi.fn(),
  getToken: vi.fn((): string | null => "moderator"),
}));
vi.mock("@/lib/api", () => ({
  API_ENABLED: true,
  api: backend.api,
  getToken: backend.getToken,
  useSaveError: () => null,
  onUnauthorized: () => () => {},
}));
vi.mock("@/lib/store", () => ({ syncAll: backend.syncAll }));
vi.mock("@/lib/live", () => ({
  startLive: backend.startLive,
  stopLive: backend.stopLive,
  useLive: () => false,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Guest playback authentication", () => {
  it("checks the moderator without loading accounts or subscribing to chat", async () => {
    render(<AuthGate playbackOnly>Просмотр</AuthGate>);
    await screen.findByText("Просмотр");
    expect(backend.api).toHaveBeenCalledExactlyOnceWith("GET", "/auth/me");
    expect(backend.syncAll).not.toHaveBeenCalled();
    expect(backend.startLive).not.toHaveBeenCalled();
    expect(screen.queryByText(/переподключаюсь/)).toBeNull();
  });

  it("keeps the moderator login screen when there is no session", async () => {
    backend.getToken.mockReturnValueOnce(null);
    render(<AuthGate playbackOnly>Просмотр</AuthGate>);
    await screen.findByRole("heading", { name: "Вход в пульт" });
    expect(screen.queryByText("Просмотр")).toBeNull();
    expect(backend.api).not.toHaveBeenCalled();
  });

  it("turns off the chat feed when returning to the player without stopping server processes", async () => {
    const view = render(<AuthGate key="chat">Чат</AuthGate>);
    await screen.findByText("Чат");
    expect(backend.startLive).toHaveBeenCalledTimes(1);
    view.rerender(
      <AuthGate key="guest" playbackOnly>
        Просмотр
      </AuthGate>,
    );
    await screen.findByText("Просмотр");
    expect(backend.stopLive).toHaveBeenCalledTimes(1);
    expect(backend.syncAll).toHaveBeenCalledTimes(1);
    expect(backend.api).toHaveBeenCalledExactlyOnceWith("GET", "/auth/me");
  });
});
