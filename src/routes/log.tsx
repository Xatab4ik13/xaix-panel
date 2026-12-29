import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { cn } from "@/lib/utils";
import { Panel, Btn } from "@/components/console";
import { API_ENABLED } from "@/lib/api";
import { useLogRows, type LogRow } from "@/lib/live";

export const Route = createFileRoute("/log")({
  head: () => ({
    meta: [
      { title: "Журнал работы — пульт модератора" },
      { name: "description", content: "История подключений, волн, отправленных сообщений, ошибок и действий модератора." },
    ],
  }),
  component: Log,
});

import type { LogKind as Kind } from "@/lib/live";
const KINDS: [Kind, string][] = [["conn", "Подключения"], ["wave", "Волны"], ["msg", "Сообщения"], ["error", "Ошибки"], ["mod", "Модератор"]];
const TONE: Record<Kind, string> = { conn: "text-muted-foreground", wave: "text-foreground", msg: "text-foreground", error: "text-destructive", mod: "text-warning" };

const ROWS: { t: string; kind: Kind; who: string; m: string }[] = [
  { t: "14:28:40", kind: "msg", who: "dvorovoy", m: "олья, ты как раз к позору успела" },
  { t: "14:28:26", kind: "msg", who: "sasha_k", m: "клатч чистый" },
  { t: "14:28:24", kind: "msg", who: "max_vrn", m: "W" },
  { t: "14:28:24", kind: "wave", who: "—", m: "Волна HYPE / W · обычная · 4 бота" },
  { t: "14:28:15", kind: "msg", who: "nightowl_88", m: "тоже интересно, раньше вроде пониже был" },
  { t: "14:27:51", kind: "error", who: "pelmen", m: "Ошибка авторизации: неверный логин или пароль" },
  { t: "14:27:10", kind: "msg", who: "sasha_k", m: "Периодический вопрос: «Какой сенс стоит сейчас?»" },
  { t: "14:26:03", kind: "mod", who: "модератор", m: "LenaPlays поставлен на паузу" },
  { t: "14:25:40", kind: "error", who: "kotofey", m: "Ошибка генерации: нет контекста, реакция пропущена" },
  { t: "14:24:12", kind: "conn", who: "rustam07", m: "Соединение потеряно" },
  { t: "14:22:00", kind: "mod", who: "модератор", m: "Автоматическая группа включена" },
  { t: "14:21:58", kind: "conn", who: "mira", m: "Подключён" },
  { t: "14:21:57", kind: "conn", who: "Zhenya_V", m: "Подключён" },
  { t: "14:21:55", kind: "mod", who: "модератор", m: "Система запущена" },
];

function Log() {
  const [kinds, setKinds] = useState<Kind[]>(KINDS.map(([k]) => k));
  const [q, setQ] = useState("");
  const live = useLogRows();
  const all: Omit<LogRow, "id">[] = API_ENABLED ? live : ROWS;
  const rows = all.filter((r) => kinds.includes(r.kind) && (q === "" || (r.who + r.m).toLowerCase().includes(q.toLowerCase())));
  const toggle = (k: Kind) => setKinds(kinds.includes(k) ? kinds.filter((x) => x !== k) : [...kinds, k]);

  return (
    <div className="flex min-h-full flex-col bg-background text-foreground lg:h-full">
      <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2 lg:h-14 lg:flex-nowrap lg:px-4 lg:py-0">
        <h1 className="text-base font-semibold">Журнал работы</h1>
        <span className="text-sm text-muted-foreground">{all.length} записей</span>
        <div className="ml-auto flex items-center gap-2">
          <input placeholder="Поиск по боту или тексту" value={q} onChange={(e) => setQ(e.target.value)} className="h-8 w-64 rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-ring" />
          <Btn>Экспорт</Btn>
        </div>
      </header>
      <main className="min-h-0 flex-1 p-2 pt-0 max-lg:[&>*]:min-h-[70vh]">
        <Panel
          title="События"
          className="h-full"
          right={<div className="flex max-w-[70%] gap-1 overflow-x-auto lg:max-w-none">{KINDS.map(([k, l]) => (
            <button key={k} onClick={() => toggle(k)} className={cn("h-7 rounded-md border px-2.5 text-xs font-medium", kinds.includes(k) ? "border-transparent bg-primary/15 text-primary" : "border-border text-muted-foreground hover:text-foreground")}>{l}</button>
          ))}</div>}
        >
          <table className="w-full text-sm">
            <thead><tr className="border-b border-border text-left">{["Время", "Тип", "Аккаунт", "Событие"].map((h) => <th key={h} className={cn("panel-title px-3 py-2.5 lg:px-4", (h === "Тип" || h === "Аккаунт") && "hidden lg:table-cell")}>{h}</th>)}</tr></thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i} className="border-b border-border/60 hover:bg-accent/50">
                  <td className="w-20 px-3 py-2 align-top font-mono lg:w-28 lg:px-4 text-xs text-muted-foreground">{r.t}</td>
                  <td className="hidden w-36 px-4 lg:table-cell py-2 text-xs text-muted-foreground">{KINDS.find(([k]) => k === r.kind)![1]}</td>
                  <td className="hidden w-40 px-4 py-2 lg:table-cell">{r.who}</td>
                  <td className={cn("px-3 py-2 lg:px-4", TONE[r.kind])}><span className="mr-1 text-foreground lg:hidden">{r.who !== "—" && `${r.who}:`}</span>{r.m}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 && <p className="p-4 text-sm text-muted-foreground">Ничего не найдено</p>}
        </Panel>
      </main>
    </div>
  );
}
