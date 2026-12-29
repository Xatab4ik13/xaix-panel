import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "@/lib/store";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ API_ENABLED: true, api, setSaveError: vi.fn() }));

afterEach(() => {
  cleanup();
  api.mockReset();
});

describe("Stores loaded after login", () => {
  it.each([[{ id: 0, name: "Первый" }], []].map((accounts) => ({ accounts })))(
    "loads server accounts on first subscription without displaying or uploading demo data: $accounts",
    async ({ accounts }) => {
      api.mockResolvedValue(accounts);
      const [useAccounts] = createStore("bots.v1", [{ id: 1, name: "Демо" }], {
        kind: "list",
        path: "/data/bots",
      });
      const { result } = renderHook(useAccounts);
      expect(result.current).toEqual([]);
      await waitFor(() => expect(result.current).toBe(accounts));
      expect(api).toHaveBeenCalledExactlyOnceWith("GET", "/data/bots");
    },
  );
});
