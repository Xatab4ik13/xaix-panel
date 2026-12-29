import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "@/routes/proxies";

const api = vi.hoisted(() =>
  vi.fn<(method: string, path: string, body?: unknown) => Promise<unknown>>(),
);
vi.mock("@/lib/api", () => ({ API_ENABLED: true, api }));

const Proxies = Route.options.component!;
const empty = { server: "", username: "", passwordConfigured: false };
const settings = {
  source: "database",
  running: false,
  items: [
    { botId: 3, name: "Первый", ...empty },
    { botId: 7, name: "Второй", ...empty, server: "http://existing.test:3128" },
    { botId: 0, name: "Третий", ...empty },
  ],
};

beforeEach(() => {
  api.mockReset().mockResolvedValue(settings);
});
afterEach(cleanup);

async function openAddDialog() {
  render(<Proxies />);
  const add = await screen.findByRole("button", { name: "Добавить прокси" });
  await waitFor(() => expect(add).toBeEnabled());
  fireEvent.click(add);
  return within(await screen.findByRole("dialog"));
}

describe("Proxies page", () => {
  it("offers only unassigned accounts and reloads the list after assigning a proxy to ID 0", async () => {
    const dialog = await openAddDialog();
    const account = dialog.getByRole("combobox", { name: "Аккаунт" });
    expect(dialog.queryByRole("option", { name: /Второй/ })).not.toBeInTheDocument();
    expect(dialog.getByRole("option", { name: /Первый/ })).toHaveValue("3");
    fireEvent.change(account, { target: { value: "0" } });
    expect(account).toHaveValue("0");

    const server = "http://new.test:8080";
    fireEvent.change(dialog.getByLabelText("HTTP-адрес прокси"), {
      target: { value: "new.test:8080" },
    });
    api.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({
      ...settings,
      items: settings.items.map((item) => (item.botId === 0 ? { ...item, server } : item)),
    });
    fireEvent.click(dialog.getByRole("button", { name: "Сохранить прокси" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(api).toHaveBeenCalledWith("PUT", "/data/proxies/0", { server, username: "" });
    expect(api).toHaveBeenLastCalledWith("GET", "/data/proxies");
    expect(await screen.findByRole("row", { name: /Третий.*new\.test:8080/ })).toBeInTheDocument();
  });

  it("keeps the dialog open for correction when the backend refuses a duplicate", async () => {
    const dialog = await openAddDialog();
    const address = dialog.getByLabelText("HTTP-адрес прокси");
    fireEvent.change(address, { target: { value: "http://existing.test:3128" } });
    const message = "Этот прокси уже назначен другому аккаунту.";
    api.mockRejectedValueOnce(new Error(message));
    fireEvent.click(dialog.getByRole("button", { name: "Сохранить прокси" }));

    expect(await dialog.findByRole("alert")).toHaveTextContent(message);
    expect(address).toHaveValue("http://existing.test:3128");
    expect(dialog.getByRole("button", { name: "Сохранить прокси" })).toBeEnabled();
  });

  it.each([
    "https://example.test:3128",
    "http://login:pass@example.test:3128",
    "example.test:8080/path",
    "192.0.2.1:65536",
    "example.test:0",
  ])("rejects invalid HTTP server input %s without a write", async (server) => {
    const dialog = await openAddDialog();
    fireEvent.change(dialog.getByLabelText("HTTP-адрес прокси"), { target: { value: server } });
    fireEvent.click(dialog.getByRole("button", { name: "Сохранить прокси" }));
    expect(dialog.getByRole("alert")).toHaveTextContent("Укажи HTTP-адрес");
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("requires a login with a password and clears credentials on account change", async () => {
    const dialog = await openAddDialog();
    fireEvent.change(dialog.getByLabelText("HTTP-адрес прокси"), {
      target: { value: "proxy.test:3128" },
    });
    fireEvent.change(dialog.getByLabelText("Новый пароль прокси"), {
      target: { value: "secret" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Сохранить прокси" }));
    expect(dialog.getByRole("alert")).toHaveTextContent("Укажи логин прокси");
    expect(api).toHaveBeenCalledTimes(1);
    fireEvent.change(dialog.getByRole("combobox", { name: "Аккаунт" }), {
      target: { value: "0" },
    });
    expect(dialog.getByLabelText("Новый пароль прокси")).toHaveValue("");
    expect(dialog.getByLabelText("HTTP-адрес прокси")).toHaveValue("");
    expect(dialog.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("allows editing but no new assignment when every account has a proxy", async () => {
    api.mockResolvedValueOnce({ ...settings, items: settings.items.filter((item) => item.server) });
    render(<Proxies />);
    const edit = await screen.findByRole("button", { name: "Изменить" });
    expect(screen.getByRole("button", { name: "Добавить прокси" })).toBeDisabled();
    fireEvent.click(edit);
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.queryByRole("combobox")).not.toBeInTheDocument();
    expect(dialog.getByLabelText("HTTP-адрес прокси")).toHaveValue("http://existing.test:3128");
  });

  it("blocks writes while running, then enables them after refreshing a stopped system", async () => {
    api.mockResolvedValueOnce({ ...settings, running: true });
    render(<Proxies />);
    await screen.findByRole("row", { name: /Второй/ });
    const add = screen.getByRole("button", { name: "Добавить прокси" });
    expect(add).toBeDisabled();
    expect(screen.getByRole("button", { name: "Изменить" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Обновить" }));
    await waitFor(() => expect(add).toBeEnabled());
    expect(api.mock.calls.map(([method]) => method)).toEqual(["GET", "GET"]);
  });

  it("filters the list by proxy address without sending another request", async () => {
    render(<Proxies />);
    await screen.findByRole("row", { name: /Первый/ });
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "existing.test" } });
    expect(screen.getByRole("row", { name: /Второй/ })).toBeInTheDocument();
    expect(screen.queryByRole("row", { name: /Первый/ })).not.toBeInTheDocument();
    expect(api).toHaveBeenCalledTimes(1);
  });
});
