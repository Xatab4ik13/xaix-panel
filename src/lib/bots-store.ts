import { createStore } from "./store";

export type BotStatus = "online" | "paused" | "error" | "offline";
export type Account = {
  id: number; name: string; login: string; password: string;
  group: "auto" | "manual"; trait: string; status: BotStatus;
  activity: number; length: "short" | "medium" | "long"; delayMin: number; delayMax: number;
  error?: string | undefined;
};

const INITIAL: Account[] = [
  { id: 1, name: "kotofey", login: "kotofey", password: "••••••", group: "auto", trait: "Ироничный", status: "online", activity: 60, length: "medium", delayMin: 3, delayMax: 15 },
  { id: 2, name: "nightowl_88", login: "nightowl_88", password: "••••••", group: "auto", trait: "Спокойный", status: "online", activity: 35, length: "long", delayMin: 5, delayMax: 25 },
  { id: 3, name: "LenaPlays", login: "lena.plays", password: "••••••", group: "auto", trait: "Поддерживающий", status: "paused", activity: 45, length: "short", delayMin: 2, delayMax: 10 },
  { id: 4, name: "dvorovoy", login: "dvorovoy", password: "••••••", group: "auto", trait: "Подколы", status: "online", activity: 70, length: "short", delayMin: 1, delayMax: 8 },
  { id: 5, name: "max_vrn", login: "max_vrn", password: "••••••", group: "manual", trait: "", status: "online", activity: 50, length: "short", delayMin: 1, delayMax: 6 },
  { id: 6, name: "sasha_k", login: "sasha_k", password: "••••••", group: "manual", trait: "", status: "online", activity: 50, length: "short", delayMin: 1, delayMax: 6 },
  { id: 7, name: "pelmen", login: "pelmen_tv", password: "••••••", group: "manual", trait: "", status: "error", activity: 50, length: "short", delayMin: 1, delayMax: 6, error: "Неверный логин или пароль" },
  { id: 8, name: "Zhenya_V", login: "zhenya_v", password: "••••••", group: "manual", trait: "", status: "online", activity: 50, length: "short", delayMin: 2, delayMax: 8 },
  { id: 9, name: "rustam07", login: "rustam07", password: "••••••", group: "manual", trait: "", status: "offline", activity: 50, length: "short", delayMin: 1, delayMax: 6 },
  { id: 10, name: "mira", login: "mira.m", password: "••••••", group: "manual", trait: "", status: "online", activity: 40, length: "short", delayMin: 2, delayMax: 10 },
];

export const [useBots, setBots] = createStore<Account[]>("bots.v1", INITIAL, { path: "/data/bots", kind: "list", reload: true });
