import { describe, it, expect } from "vitest";
import { parseBotList } from "@/components/add-bots-dialog";

describe("parseBotList", () => {
  it("читает логин;пароль на строку и пропускает заголовок", () => {
    const r = parseBotList("login;password\nivan;123\nolga:abc;Оля\n");
    expect(r.ok).toEqual([{ login: "ivan", password: "123", name: "ivan" }, { login: "olga", password: "abc", name: "Оля" }]);
  });
  it("помечает строки без пароля как ошибки", () => {
    expect(parseBotList("ivan;1\npetr\n").bad).toEqual([2]);
  });
});
