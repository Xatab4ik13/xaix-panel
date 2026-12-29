import { createStore } from "./store";
import { sortTopics, type Topic } from "./topics-store";

export type Bind = { id: string; group: string; label: string; combo: string; on: boolean };

export const DEFAULT_BINDS: Bind[] = [
  { id: "topic-1", group: "Темы", label: "HYPE", combo: "F1", on: true },
  { id: "topic-2", group: "Темы", label: "REACT", combo: "F2", on: true },
  { id: "topic-3", group: "Темы", label: "QUESTION", combo: "F3", on: true },
  { id: "topic-4", group: "Темы", label: "COMPLIMENT", combo: "F4", on: true },
  { id: "topic-5", group: "Темы", label: "TROLLING", combo: "F5", on: true },
  { id: "w1", group: "Волны", label: "Отправить волну", combo: "Space", on: true },
  { id: "w2", group: "Волны", label: "Малая волна", combo: "1", on: true },
  { id: "w3", group: "Волны", label: "Обычная волна", combo: "2", on: true },
  { id: "w4", group: "Волны", label: "Усиленная волна", combo: "3", on: true },
  { id: "s1", group: "Система", label: "Пауза / запуск", combo: "Ctrl+P", on: true },
  { id: "s2", group: "Система", label: "Остановить всё", combo: "Ctrl+Shift+S", on: true },
  { id: "s3", group: "Система", label: "Автоматическая группа вкл/выкл", combo: "Ctrl+A", on: true },
  { id: "s4", group: "Система", label: "Периодические вопросы вкл/выкл", combo: "Ctrl+Q", on: false },
  { id: "s5", group: "Система", label: "Поле произвольной темы", combo: "F1", on: true },
];

export const [useBinds, setBinds] = createStore<Bind[]>("hotkeys.v1", DEFAULT_BINDS, { path: "/data/hotkeys", kind: "list" });

export function withTopics(binds: Bind[], topics: Topic[]): Bind[] {
  const topicBinds = sortTopics(topics).map((t) => {
    const id = `topic-${t.id}`;
    const b = binds.find((x) => x.id === id);
    return { id, group: "Темы", label: t.code, combo: b?.combo ?? "", on: b?.on ?? true };
  });
  return [...topicBinds, ...binds.filter((b) => !b.id.startsWith("topic-"))];
}

export function upsert(stored: Bind[], merged: Bind[], id: string, patch: Partial<Bind>): Bind[] {
  const base = stored.find((x) => x.id === id) ?? merged.find((x) => x.id === id);
  if (!base) return stored;
  const next = { ...base, ...patch };
  return stored.some((x) => x.id === id) ? stored.map((x) => (x.id === id ? next : x)) : [...stored, next];
}
