import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { cn } from "@/lib/utils";
import { Panel, Btn } from "@/components/console";
import { useBots, setBots as setList, type Account, type BotStatus } from "@/lib/bots-store";
import { AddBotsDialog, type NewBot } from "@/components/add-bots-dialog";
import { ProxyEditor } from "@/components/proxy-editor";

export const Route = createFileRoute("/accounts")({
  head: () => ({
    meta: [
      { title: "Аккаунты ботов — пульт модератора" },
      { name: "description", content: "Список аккаунтов ботов: группы, характеры, активность и состояние подключения." },
    ],
  }),
  component: Accounts,
});

type Status = BotStatus;

const TRAITS = ["Спокойный", "Ироничный", "Эмоциональный", "Поддерживающий", "Подколы"];
const STATUS: Record<Status, { dot: string; label: string }> = {
  online: { dot: "bg-success", label: "В сети" },
  paused: { dot: "bg-warning", label: "Пауза" },
  error: { dot: "bg-destructive", label: "Ошибка" },
  offline: { dot: "bg-muted-foreground/40", label: "Не подключён" },
};

const input = "h-8 w-full rounded-md border border-input bg-background px-2 text-sm outline-none focus:border-ring";

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="panel-title">{label}</span>
      {children}
    </label>
  );
}

function Accounts() {
  const list = useBots();
  const [selId, setSelId] = useState(1);
  const [filter, setFilter] = useState<"all" | "auto" | "manual">("all");
  const [showPass, setShowPass] = useState(false);
  const [open, setOpen] = useState(false);
  const sel = list.find((a) => a.id === selId) ?? list[0];

  const update = (patch: Partial<Account>) => setList((l) => l.map((a) => (a.id === sel?.id ? { ...a, ...patch } : a)));
  const [adding, setAdding] = useState(false);
  const add = (bots: NewBot[]) => {
    let id = Math.max(0, ...list.map((a) => a.id));
    const created: Account[] = bots.map((b) => ({ id: ++id, ...b, trait: b.group === "auto" ? TRAITS[0]! : "", status: "offline", activity: 50, length: "short", delayMin: 1, delayMax: 6 }));
    setList([...list, ...created]);
    if (created[0]) setSelId(created[0].id);
  };
  const remove = () => {
    if (!sel) return;
    const rest = list.filter((a) => a.id !== sel.id);
    setList(rest);
    if (rest[0]) setSelId(rest[0].id);
  };

  const shown = list.filter((a) => filter === "all" || a.group === filter);
  const count = (g: "auto" | "manual") => list.filter((a) => a.group === g).length;

  return (
    <div className="flex min-h-full flex-col bg-background text-foreground lg:h-full">
      <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2 lg:h-14 lg:flex-nowrap lg:px-4 lg:py-0">
        <div className="flex items-center gap-4 text-sm text-muted-foreground">
          <span>Всего {list.length}</span>
          <span>В сети {list.filter((a) => a.status === "online").length}</span>
          <span className="text-destructive">Ошибок {list.filter((a) => a.status === "error").length}</span>
        </div>
        <div className="ml-auto flex gap-1.5">
          <Btn>Проверить все</Btn>
          <Btn tone="primary" onClick={() => setAdding(true)}>Добавить ботов</Btn>
        </div>
      </header>

      <main className="flex flex-col lg:grid lg:min-h-0 lg:flex-1 lg:grid-cols-[1fr_440px] gap-2 bg-background p-2 pt-0">
        <Panel
          className={cn(open && "hidden lg:flex")}
          title="Аккаунты"
         
          right={
            <div className="flex gap-1">
              {([["all", `Все ${list.length}`], ["auto", `Авто ${count("auto")}`], ["manual", `Ручные ${count("manual")}`]] as const).map(([k, l]) => (
                <button key={k} onClick={() => setFilter(k)} className={cn("h-7 rounded-md border px-2.5 text-xs font-medium", filter === k ? "border-transparent bg-primary/15 text-primary" : "border-border text-muted-foreground hover:text-foreground")}>{l}</button>
              ))}
            </div>
          }
        >
          <table className="w-full whitespace-nowrap text-sm">
            <thead>
              <tr className="border-b border-border text-left">
                {["", "Название", "Логин", "Группа", "Характер", "Активность", "Задержка", "Состояние"].map((h) => (
                  <th key={h} className={cn("panel-title px-3 py-2 font-normal", ["Логин", "Группа", "Характер", "Активность", "Задержка"].includes(h) && "hidden md:table-cell")}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((a) => (
                <tr key={a.id} onClick={() => { setSelId(a.id); setOpen(true); }} className={cn("cursor-pointer border-b border-border/60 hover:bg-accent", sel?.id === a.id && "bg-accent")}>
                  <td className="py-2.5 pl-3"><span className={cn("inline-block size-2 rounded-full", STATUS[a.status].dot)} /></td>
                  <td className="px-3 py-2.5 font-medium">{a.name}</td>
                  <td className="hidden md:table-cell px-3 py-2.5 font-mono text-xs text-muted-foreground">{a.login || "—"}</td>
                  <td className="hidden md:table-cell px-3 py-2.5">{a.group === "auto" ? "Автоматическая" : "Управляемая"}</td>
                  <td className="hidden md:table-cell px-3 py-2.5 text-muted-foreground">{a.group === "auto" ? a.trait : "—"}</td>
                  <td className="hidden md:table-cell px-3 py-2.5 font-mono text-xs">{a.activity}%</td>
                  <td className="hidden md:table-cell px-3 py-2.5 font-mono text-xs text-muted-foreground">{a.delayMin}–{a.delayMax} с</td>
                  <td className={cn("max-w-48 truncate px-3 py-2.5", a.status === "error" ? "text-destructive" : "text-muted-foreground")}>{a.error ?? STATUS[a.status].label}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>

        {sel && (
          <Panel className={cn(!open && "hidden lg:flex")} title={`Аккаунт · ${sel.name}`} right={<button onClick={() => setOpen(false)} className="text-xs text-muted-foreground hover:text-foreground lg:hidden">← К списку</button>}>
            <div className="space-y-4 p-3">
              <div className="flex items-center justify-between border-b border-border pb-3">
                <span className="flex items-center gap-2">
                  <span className={cn("size-2 rounded-full", STATUS[sel.status].dot)} />
                  {STATUS[sel.status].label}
                </span>
                <div className="flex gap-1">
                  <Btn onClick={() => update({ status: "online", error: undefined })}>Проверить</Btn>
                  {sel.status === "paused"
                    ? <Btn onClick={() => update({ status: "online" })}>Возобновить</Btn>
                    : <Btn tone="warn" onClick={() => update({ status: "paused" })}>Пауза</Btn>}
                </div>
              </div>
              {sel.error && <p className="border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">{sel.error}</p>}

              <Field label="Внутреннее название">
                <input className={input} value={sel.name} onChange={(e) => update({ name: e.target.value })} />
              </Field>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <Field label="Логин">
                  <input className={input} value={sel.login} onChange={(e) => update({ login: e.target.value })} />
                </Field>
                <Field label="Пароль">
                  <div className="flex">
                    <input className={input} type={showPass ? "text" : "password"} value={sel.password} onChange={(e) => update({ password: e.target.value })} />
                    <button onClick={() => setShowPass(!showPass)} className="h-8 shrink-0 border border-l-0 border-input px-2 text-xs text-muted-foreground hover:text-foreground">{showPass ? "скрыть" : "показать"}</button>
                  </div>
                </Field>
              </div>

              <Field label="Группа">
                <div className="grid grid-cols-2 gap-1">
                  <Btn active={sel.group === "auto"} onClick={() => update({ group: "auto", trait: sel.trait || TRAITS[0]! })}>Автоматическая</Btn>
                  <Btn active={sel.group === "manual"} onClick={() => update({ group: "manual" })}>Управляемая</Btn>
                </div>
              </Field>

              {sel.group === "auto" && (
                <>
                  <Field label="Характер">
                    <div className="flex flex-wrap gap-1">
                      {TRAITS.map((t) => <Btn key={t} active={sel.trait === t} onClick={() => update({ trait: t })}>{t}</Btn>)}
                    </div>
                  </Field>
                  <Field label="Длина сообщений">
                    <div className="grid grid-cols-3 gap-1">
                      {([["short", "Короткие"], ["medium", "Средние"], ["long", "Длинные"]] as const).map(([k, l]) => (
                        <Btn key={k} active={sel.length === k} onClick={() => update({ length: k })}>{l}</Btn>
                      ))}
                    </div>
                  </Field>
                </>
              )}

              <Field label={`Частота участия · ${sel.activity}%`}>
                <input type="range" min={0} max={100} value={sel.activity} onChange={(e) => update({ activity: +e.target.value })} className="w-full accent-primary" />
              </Field>
              <Field label="Задержка перед сообщением, сек">
                <div className="flex items-center gap-2">
                  <input className={input} type="number" min={0} value={sel.delayMin} onChange={(e) => update({ delayMin: +e.target.value })} />
                  <span className="text-muted-foreground">—</span>
                  <input className={input} type="number" min={0} value={sel.delayMax} onChange={(e) => update({ delayMax: +e.target.value })} />
                </div>
              </Field>

              <div className="flex justify-between border-t border-border pt-3">
                <Btn tone="danger" onClick={remove}>Удалить</Btn>
                <Btn tone="primary">Сохранить</Btn>
              </div>
              <ProxyEditor key={sel.id} botId={sel.id} />
            </div>
          </Panel>
        )}
      </main>
      {adding && <AddBotsDialog existing={list.map((a) => a.login)} onAdd={add} onClose={() => setAdding(false)} />}
    </div>
  );
}
