import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { ArrowDown, ArrowUp, Pin, Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Panel, Btn } from "@/components/console";
import { useTopics, setTopics, COLORS, type Topic, type Sub, type Wave } from "@/lib/topics-store";

export const Route = createFileRoute("/topics")({
  head: () => ({
    meta: [
      { title: "Темы и сообщения — пульт модератора" },
      { name: "description", content: "Темы, подтемы и библиотека сообщений для управляемых ботов." },
    ],
  }),
  component: Topics,
});

const WAVES: [Wave, string][] = [["small", "Малая"], ["std", "Обычная"], ["big", "Усиленная"]];
let uid = Date.now();
const sub = (code: string, messages: string[]): Sub => ({ id: ++uid, code, messages });

const input = "h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-ring";
const iconBtn = "flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground";

function Topics() {
  const topics = useTopics();
  const [tId, setTId] = useState(1);
  const [sId, setSId] = useState<number | null>(101);
  const [draft, setDraft] = useState("");

  const sorted = [...topics.filter((t) => t.pinned), ...topics.filter((t) => !t.pinned)];
  const topic = topics.find((t) => t.id === tId);
  const current = topic?.subs.find((s) => s.id === sId);

  const setTopic = (patch: Partial<Topic>) => setTopics((l) => l.map((t) => (t.id === tId ? { ...t, ...patch } : t)));
  const setSubs = (fn: (s: Sub[]) => Sub[]) => topic && setTopic({ subs: fn(topic.subs) });
  const setMessages = (fn: (m: string[]) => string[]) => setSubs((ss) => ss.map((s) => (s.id === sId ? { ...s, messages: fn(s.messages) } : s)));

  const move = (id: number, dir: -1 | 1) => setTopics((l) => {
    const i = l.findIndex((t) => t.id === id); const j = i + dir;
    if (j < 0 || j >= l.length) return l;
    const c = [...l]; [c[i], c[j]] = [c[j]!, c[i]!]; return c;
  });
  const addTopic = () => { const t: Topic = { id: ++uid, code: "НОВАЯ", label: "", color: COLORS[0]!, wave: "std", pinned: false, subs: [] }; setTopics((l) => [...l, t]); setTId(t.id); setSId(null); };
  const removeTopic = () => { const rest = topics.filter((t) => t.id !== tId); setTopics(rest); if (rest[0]) { setTId(rest[0].id); setSId(rest[0].subs[0]?.id ?? null); } };
  const addSub = () => { const s = sub("НОВАЯ", []); setSubs((ss) => [...ss, s]); setSId(s.id); };
  const addMessage = () => { const v = draft.trim(); if (!v || !current) return; setMessages((m) => [...m, v]); setDraft(""); };

  const total = topics.reduce((n, t) => n + t.subs.reduce((k, s) => k + s.messages.length, 0), 0);

  return (
    <div className="flex min-h-full flex-col bg-background text-foreground lg:h-full">
      <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2 lg:h-14 lg:flex-nowrap lg:px-4 lg:py-0">
        <h1 className="text-base font-semibold">Темы и сообщения</h1>
        <span className="text-sm text-muted-foreground">{topics.length} тем · {total} сообщений</span>
        <div className="ml-auto"><Btn tone="primary" onClick={addTopic}>Новая тема</Btn></div>
      </header>

      <main className="flex flex-col gap-2 p-2 pt-0 [&>*]:shrink-0 lg:grid lg:min-h-0 lg:flex-1 lg:grid-cols-[360px_320px_1fr]">
        <Panel title="Темы">
          <ul>
            {sorted.map((t) => (
              <li key={t.id} className={cn("group flex items-center gap-3 border-b border-border px-4 py-2.5", tId === t.id ? "bg-accent" : "hover:bg-accent/50")}>
                <span className={cn("h-8 w-1 shrink-0 rounded-full", t.color)} />
                <button className="min-w-0 flex-1 text-left" onClick={() => { setTId(t.id); setSId(t.subs[0]?.id ?? null); }}>
                  <span className="flex items-center gap-1.5 text-sm font-semibold">{t.code}{t.pinned && <Pin className="size-3 text-primary" />}</span>
                  <span className="block truncate text-xs text-muted-foreground">{t.label || "Без описания"} · {t.subs.length} подтем</span>
                </button>
                <div className="flex lg:opacity-0 lg:group-hover:opacity-100">
                  <button className={iconBtn} aria-label="Выше" onClick={() => move(t.id, -1)}><ArrowUp className="size-3.5" /></button>
                  <button className={iconBtn} aria-label="Ниже" onClick={() => move(t.id, 1)}><ArrowDown className="size-3.5" /></button>
                </div>
              </li>
            ))}
          </ul>
        </Panel>

        {topic && (
          <Panel title={`Тема · ${topic.code}`}>
            <div className="space-y-4 p-4">
              <label className="block space-y-1.5"><span className="panel-title">Название</span>
                <input className={input} value={topic.code} onChange={(e) => setTopic({ code: e.target.value.toUpperCase() })} /></label>
              <label className="block space-y-1.5"><span className="panel-title">Описание</span>
                <input className={input} value={topic.label} onChange={(e) => setTopic({ label: e.target.value })} /></label>
              <div className="space-y-1.5"><span className="panel-title">Цвет</span>
                <div className="flex gap-2">
                  {COLORS.map((c) => (
                    <button key={c} aria-label="Цвет" onClick={() => setTopic({ color: c })} className={cn("size-7 rounded-md", c, topic.color === c && "ring-2 ring-foreground ring-offset-2 ring-offset-card")} />
                  ))}
                </div>
              </div>
              <div className="space-y-1.5"><span className="panel-title">Размер волны</span>
                <div className="grid grid-cols-3 gap-1">
                  {WAVES.map(([k, l]) => <Btn key={k} active={topic.wave === k} onClick={() => setTopic({ wave: k })}>{l}</Btn>)}
                </div>
              </div>
              <div className="flex gap-2">
                <Btn active={topic.pinned} onClick={() => setTopic({ pinned: !topic.pinned })}>{topic.pinned ? "Закреплена" : "Закрепить вверху"}</Btn>
                <Btn tone="danger" className="ml-auto" onClick={removeTopic}>Удалить тему</Btn>
              </div>

              <div className="space-y-1.5 border-t border-border pt-4">
                <div className="flex items-center justify-between">
                  <span className="panel-title">Подтемы</span>
                  <button className={iconBtn} aria-label="Добавить подтему" onClick={addSub}><Plus className="size-4" /></button>
                </div>
                {topic.subs.length === 0 && <p className="text-sm text-muted-foreground">Подтем пока нет</p>}
                <div className="flex flex-wrap gap-1.5">
                  {topic.subs.map((s) => (
                    <button key={s.id} onClick={() => setSId(s.id)} className={cn("h-8 rounded-md border px-3 text-sm", sId === s.id ? "border-transparent bg-primary/15 text-primary" : "border-border text-muted-foreground hover:text-foreground")}>
                      {s.code} <span className="ml-1 font-mono text-xs opacity-70">{s.messages.length}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </Panel>
        )}

        <Panel
          title={current ? `Сообщения · ${topic?.code} / ${current.code}` : "Сообщения"}
          right={current && <Btn tone="danger" onClick={() => { setSubs((ss) => ss.filter((s) => s.id !== sId)); setSId(null); }}>Удалить подтему</Btn>}
        >
          {current ? (
            <div className="flex h-full flex-col">
              <div className="border-b border-border p-4">
                <label className="block space-y-1.5"><span className="panel-title block">Название подтемы</span>
                  <input className={cn(input, "max-w-xs")} value={current.code} onChange={(e) => setSubs((ss) => ss.map((s) => (s.id === sId ? { ...s, code: e.target.value.toUpperCase() } : s)))} /></label>
              </div>
              <ul className="flex-1 overflow-auto">
                {current.messages.map((m, i) => (
                  <li key={i} className="group flex items-center gap-3 border-b border-border/60 px-4 py-1.5">
                    <span className="w-6 shrink-0 font-mono text-xs text-muted-foreground">{i + 1}</span>
                    <input className="h-8 flex-1 rounded-md border border-transparent bg-transparent px-2 text-sm outline-none hover:border-input focus:border-ring focus:bg-background" value={m} onChange={(e) => setMessages((ms) => ms.map((x, k) => (k === i ? e.target.value : x)))} />
                    <button className={cn(iconBtn, "lg:opacity-0 lg:group-hover:opacity-100")} aria-label="Удалить" onClick={() => setMessages((ms) => ms.filter((_, k) => k !== i))}><Trash2 className="size-3.5" /></button>
                  </li>
                ))}
              </ul>
              <div className="flex gap-2 border-t border-border p-3">
                <input className={input} placeholder="Новое сообщение и Enter" value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addMessage()} />
                <Btn tone="primary" className="h-9" onClick={addMessage}>Добавить</Btn>
              </div>
            </div>
          ) : (
            <p className="p-4 text-sm text-muted-foreground">Выберите или создайте подтему</p>
          )}
        </Panel>
      </main>
    </div>
  );
}
