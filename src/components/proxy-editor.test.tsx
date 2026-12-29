import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProxyEditor } from "./proxy-editor";

const backend = vi.hoisted(() => ({
  enabled: true,
  api: vi.fn<(method: string, path: string, body?: unknown) => Promise<unknown>>(),
}));

vi.mock("@/lib/api", () => ({
  api: backend.api,
  get API_ENABLED() {
    return backend.enabled;
  },
}));

const saved = () => ({
  source: "database",
  running: false,
  items: [
    {
      botId: 7,
      name: "Тестовый аккаунт",
      server: "http://proxy.test:3128",
      username: "proxy-user",
      passwordConfigured: true,
    },
  ],
});

beforeEach(() => {
  backend.enabled = true;
  backend.api.mockReset();
  backend.api.mockImplementation(async (method) => (method === "GET" ? saved() : { ok: true }));
});

afterEach(cleanup);

async function openEditor() {
  render(<ProxyEditor botId={7} />);
  await screen.findByDisplayValue("http://proxy.test:3128");
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Сохранить прокси" })).toBeEnabled(),
  );
}

describe("ProxyEditor", () => {
  it("keeps the stored password hidden and omits it when unchanged", async () => {
    await openEditor();

    const password = screen.getByLabelText("Новый пароль прокси");
    expect(password).toHaveAttribute("type", "password");
    expect(password).toHaveValue("");
    expect(
      screen.getByText("Пароль уже сохранён. Оставь поле пустым, чтобы его не менять."),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("HTTP-адрес прокси"), {
      target: { value: "http://second-proxy.test:8080" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить прокси" }));

    await waitFor(() =>
      expect(backend.api).toHaveBeenCalledWith("PUT", "/data/proxies/7", {
        server: "http://second-proxy.test:8080",
        username: "proxy-user",
      }),
    );
    await screen.findByText("Назначение прокси сохранено.");
  });

  it("sends an entered password and clears it after saving", async () => {
    await openEditor();
    fireEvent.change(screen.getByLabelText("Новый пароль прокси"), {
      target: { value: "test-secret-42" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить прокси" }));

    await waitFor(() =>
      expect(backend.api).toHaveBeenCalledWith("PUT", "/data/proxies/7", {
        server: "http://proxy.test:3128",
        username: "proxy-user",
        password: "test-secret-42",
      }),
    );
    await waitFor(() => expect(screen.getByLabelText("Новый пароль прокси")).toHaveValue(""));
  });

  it("clears a saved password only when explicitly selected", async () => {
    await openEditor();
    fireEvent.click(screen.getByLabelText("Удалить сохранённый пароль"));
    expect(screen.getByLabelText("Новый пароль прокси")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Сохранить прокси" }));

    await waitFor(() =>
      expect(backend.api).toHaveBeenCalledWith("PUT", "/data/proxies/7", {
        server: "http://proxy.test:3128",
        username: "proxy-user",
        password: "",
      }),
    );
  });

  it("shows a server refusal when a run starts before the save", async () => {
    await openEditor();
    backend.api.mockImplementation(async (method) => {
      if (method === "PUT") throw new Error("Сначала остановите систему");
      return saved();
    });
    fireEvent.click(screen.getByRole("button", { name: "Сохранить прокси" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Сначала остановите систему");
    expect(screen.queryByText("Назначение прокси сохранено.")).not.toBeInTheDocument();
  });

  it("disables changes while bots are running but allows refreshing", async () => {
    backend.api.mockResolvedValue({ ...saved(), running: true });
    render(<ProxyEditor botId={7} />);
    await screen.findByDisplayValue("http://proxy.test:3128");

    expect(screen.getByRole("button", { name: "Сохранить прокси" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Удалить назначение" })).toBeDisabled();
    expect(screen.getByLabelText("HTTP-адрес прокси")).toBeDisabled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Обновить" })).toBeEnabled());
    expect(screen.getByText(/Для изменения прокси нажми «Стоп всё»/)).toBeInTheDocument();
  });

  it("imports file assignments only after the user requests it", async () => {
    backend.api.mockImplementation(async (method) =>
      method === "GET" ? { ...saved(), source: "file" } : { ok: true },
    );
    render(<ProxyEditor botId={7} />);
    await screen.findByDisplayValue("http://proxy.test:3128");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Импортировать назначения из файла" }),
      ).toBeEnabled(),
    );
    expect(screen.getByRole("button", { name: "Сохранить прокси" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Удалить назначение" })).toBeDisabled();
    expect(backend.api).not.toHaveBeenCalledWith("POST", "/data/proxies/import", undefined);
    fireEvent.click(screen.getByRole("button", { name: "Импортировать назначения из файла" }));

    await waitFor(() =>
      expect(backend.api).toHaveBeenCalledWith("POST", "/data/proxies/import", undefined),
    );
    await screen.findByText("Назначения из файла импортированы.");
  });

  it("allows the first assignment without requiring an absent configuration file", async () => {
    backend.api.mockResolvedValue({ source: "file", running: false, items: [] });
    render(<ProxyEditor botId={7} />);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Сохранить прокси" })).toBeEnabled(),
    );
    expect(
      screen.queryByRole("button", { name: "Импортировать назначения из файла" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Удалить назначение" })).toBeDisabled();
  });

  it("deletes only the selected account assignment", async () => {
    await openEditor();
    fireEvent.click(screen.getByRole("button", { name: "Удалить назначение" }));

    await waitFor(() =>
      expect(backend.api).toHaveBeenCalledWith("DELETE", "/data/proxies/7", undefined),
    );
    await screen.findByText("Назначение прокси удалено.");
  });

  it("does not offer credential fields or call the API in preview mode", () => {
    backend.enabled = false;
    render(<ProxyEditor botId={7} />);

    expect(screen.getByText(/В режиме предпросмотра реквизиты не сохраняются/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Новый пароль прокси")).not.toBeInTheDocument();
    expect(backend.api).not.toHaveBeenCalled();
  });
});
