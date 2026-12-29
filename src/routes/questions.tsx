import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useQuestions, setQuestions, useQSettings, setQSettings, type Q } from "@/lib/questions-store";
import { Trash2 } from "lucide-react";
import { useBots } from "@/lib/bots-store";
import { cn } from "@/lib/utils";
import { Panel, Btn } from "@/components/console";

export const Route = createFileRoute("/questions")({
  head: () => ({
    meta: [
      { title: "Периодические вопросы — пульт модератора" },
      { name: "description", content: "Одобренные вопросы, которые боты задают стримеру через заданные промежутки." },
    ],
  }),
  component: Questions,
});

const input = "h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-ring";

function Questions() {
  const BOTS = useBots().filter((b) => b.group === "manual").map((b) => b.name);
  const list = useQuestions();
  const setList = setQuestions;
  const { on, interval, gap, bots } = useQSettings();
  const setOn = (v: boolean) => setQSettings((s) => ({ ...s, on: v }));
  const setInterval_ = (v: number) => setQSettings((s) => ({ ...s, interval: v }));
  const setGap = (v: number) => setQSettings((s) => ({ ...s, gap: v }));
  const setBots = (v: string[]) => setQSettings((s) => ({ ...s, bots: v }));
  const [draft, setDraft] = useState("");
  const [filter, setFilter] = useState<"all" | "approved" | "pending">("all");

  const approved = list.filter((q) => q.approved);
  const next = [...approved].sort((a, b) => a.used - b.used)[0];
  const shown = list.filter((q) => filter === "all" || (filter === "approved" ? q.approved : !q.approved));
  const patch = (id: number, p: Partial<Q>) => setList((l) => l.map((q) => (q.id === id ? { ...q, ...p } : q)));
  const add = () => { const t = draft.trim(); if (!t) return; setList([...list, { id: Date.now(), text: t, approved: false, used: 0, last: "—" }]); setDraft(""); };

  return (
    <div className="flex min-h-full flex-col bg-background text-foreground lg:h-full">
      <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2 lg:h-14 lg:flex-nowrap lg:px-4 lg:py-0">
        <h1 className="text-base font-semibold">Периодические вопросы</h1>
        <span className="flex items-center gap-1.5 text-sm">
          <span className={cn("size-2 rounded-full", on ? "bg-success" : "bg-warning")} />
          {on ? `Отправка каждые ${interval} с` : "На паузе"}
        </span>
        <div className="ml-auto"><Btn tone={on ? "warn" : "primary"} onClick={() => setOn(!on)}>{on ? "Пауза" : "Запустить"}</Btn></div>
      </header>

      <main className="flex flex-col gap-2 p-2 pt-0 [&>*]:shrink-0 lg:grid lg:min-h-0 lg:flex-1 lg:grid-cols-[1fr_400px]">
        <Panel
          title="Вопросы"
          right={
            <div className="flex gap-1">
              {([["all", `Все ${list.length}`], ["approved", `Одобрены ${approved.length}`], ["pending", `На проверке ${list.length - approved.length}`]] as const).map(([k, l]) => (
                <button key={k} onClick={() => setFilter(k)} className={cn("h-7 rounded-md border px-2.5 text-xs font-medium", filter === k ? "border-transparent bg-primary/15 text-primary" : "border-border text-muted-foreground hover:text-foreground")}>{l}</button>
              ))}
            </div>
          }
        >
          <div className="flex h-full flex-col">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left">
                  {["Вопрос", "Отправлен", "Последний раз", ""].map((h) => <th key={h} className={cn("panel-title px-4 py-2.5", (h === "Отправлен" || h === "Последний раз") && "hidden md:table-cell")}>{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {shown.map((q) => (
                  <tr key={q.id} className="group border-b border-border/60">
                    <td className="px-4 py-2.5">
                      {q.text}
                      {next?.id === q.id && on && <span className="ml-2 rounded bg-primary/15 px-1.5 py-0.5 text-xs text-primary">следующий</span>}
                    </td>
                    <td className="hidden px-4 py-2.5 font-mono text-xs text-muted-foreground md:table-cell">{q.used} раз</td>
                    <td className="hidden px-4 py-2.5 text-xs text-muted-foreground md:table-cell">{q.last}</td>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center justify-end gap-2">
                        {q.approved
                          ? <span className="text-xs text-success">Одобрен</span>
                          : <Btn tone="primary" onClick={() => patch(q.id, { approved: true })}>Одобрить</Btn>}
                        <button aria-label="Удалить" onClick={() => setList((l) => l.filter((x) => x.id !== q.id))} className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground lg:opacity-0 lg:group-hover:opacity-100"><Trash2 className="size-3.5" /></button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="mt-auto flex gap-2 border-t border-border p-3">
              <input className={input} placeholder="Новый вопрос и Enter" value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} />
              <Btn tone="primary" className="h-9" onClick={add}>Добавить</Btn>
            </div>
          </div>
        </Panel>

        <Panel title="Настройки">
          <div className="space-y-5 p-4">
            <label className="block space-y-1.5">
              <span className="panel-title block">Интервал отправки · {interval} с</span>
              <input type="range" min={30} max={600} step={10} value={interval} onChange={(e) => setInterval_(+e.target.value)} className="w-full accent-primary" />
            </label>
            <label className="block space-y-1.5">
              <span className="panel-title block">Не повторять вопрос раньше чем через · {gap} мин</span>
              <input type="range" min={5} max={180} step={5} value={gap} onChange={(e) => setGap(+e.target.value)} className="w-full accent-primary" />
            </label>
            <div className="space-y-1.5">
              <span className="panel-title block">Кто задаёт вопросы · {bots.length} ботов</span>
              <div className="flex flex-wrap gap-1.5">
                {BOTS.map((b) => (
                  <Btn key={b} active={bots.includes(b)} onClick={() => setBots(bots.includes(b) ? bots.filter((x) => x !== b) : [...bots, b])}>{b}</Btn>
                ))}
              </div>
            </div>
            <div className="space-y-1 rounded-md border border-border px-3 py-2.5 text-sm">
              <div className="flex justify-between"><span className="text-muted-foreground">Одобрено вопросов</span><span className="font-mono">{approved.length}</span></div>
              <div className="flex justify-between"><span className="text-muted-foreground">Хватит без повторов на</span><span className="font-mono">{Math.round((approved.length * interval) / 60)} мин</span></div>
            </div>
          </div>
        </Panel>
      </main>
    </div>
  );
}
