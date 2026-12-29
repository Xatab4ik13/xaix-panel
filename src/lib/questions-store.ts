import { createStore } from "./store";

export type Q = { id: number; text: string; approved: boolean; used: number; last: string };

const INITIAL: Q[] = [
  { id: 1, text: "Какой сенс стоит сейчас?", approved: true, used: 3, last: "12 мин назад" },
  { id: 2, text: "Во сколько обычно заканчиваешь стрим?", approved: true, used: 1, last: "48 мин назад" },
  { id: 3, text: "Какая мышка у тебя?", approved: true, used: 2, last: "25 мин назад" },
  { id: 4, text: "Будешь сегодня играть с подписчиками?", approved: true, used: 0, last: "—" },
  { id: 5, text: "Сколько часов уже в этой игре?", approved: false, used: 0, last: "—" },
  { id: 6, text: "Какой у тебя любимый мап?", approved: true, used: 0, last: "—" },
  { id: 7, text: "Планируешь турнир в этом месяце?", approved: false, used: 0, last: "—" },
];

export const [useQuestions, setQuestions] = createStore<Q[]>("questions.v1", INITIAL, { path: "/data/questions", kind: "list" });

export type QSettings = { on: boolean; interval: number; gap: number; bots: string[] };
const DEFAULTS: QSettings = { on: true, interval: 90, gap: 30, bots: ["max_vrn", "sasha_k", "Zhenya_V", "mira"] };

export const [useQSettings, setQSettings] = createStore<QSettings>("qsettings.v1", DEFAULTS, { path: "/data/settings/questions", kind: "setting" });

export const [useAutoSettings, setAutoSettings] = createStore<{ on: boolean }>("auto.v1", { on: true }, { path: "/data/settings/auto", kind: "setting" });
