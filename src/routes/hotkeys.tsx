import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { useBinds, setBinds, DEFAULT_BINDS, withTopics, upsert, type Bind } from "@/lib/hotkeys-store";
import { useTopics } from "@/lib/topics-store";
import { cn } from "@/lib/utils";
import { Panel, Btn } from "@/components/console";

export const Route = createFileRoute("/hotkeys")({
  head: () => ({
    meta: [
      { title: "Горячие клавиши — пульт модератора" },
      { name: "description", content: "Назначение и изменение сочетаний клавиш для тем, волн и управления ботами." },
    ],
  }),
  component: Hotkeys,
});

function comboOf(e: KeyboardEvent) {
  const k = e.key === " " ? "Space" : e.key.length === 1 ? e.key.toUpperCase() : e.key;
  if (["Control", "Shift", "Alt", "Meta"].includes(k)) return null;
  return [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", k].filter(Boolean).join("+");
}

function Hotkeys() {
  const binds = withTopics(useBinds(), useTopics());
  const [rec, setRec] = useState<string | null>(null);

  useEffect(() => {
    if (!rec) return;
    const h = (e: KeyboardEvent) => {
      e.preventDefault();
      if (e.key === "Escape") return setRec(null);
      const c = comboOf(e);
      if (!c) return;
      setBinds((b) => upsert(b, binds, rec, { combo: c }));
      setRec(null);
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [rec]);

  const conflictsOf = (b: Bind) => b.on && b.combo ? binds.filter((x) => x.id !== b.id && x.on && x.combo === b.combo) : [];
  const conflictCount = binds.filter((b) => conflictsOf(b).length).length;
  const groups = [...new Set(binds.map((b) => b.group))];

  return (
    <div className="flex min-h-full flex-col bg-background text-foreground lg:h-full">
      <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2 lg:h-14 lg:flex-nowrap lg:px-4 lg:py-0">
        <h1 className="text-base font-semibold">Горячие клавиши</h1>
        {conflictCount > 0 ? (
          <span className="flex items-center gap-1.5 text-sm text-warning"><TriangleAlert className="size-4" /> Есть конфликты: {conflictCount}</span>
        ) : <span className="text-sm text-muted-foreground">Конфликтов нет</span>}
        <div className="ml-auto"><Btn onClick={() => setBinds(DEFAULT_BINDS)}>Сбросить</Btn></div>
      </header>

      <main className="flex flex-col gap-2 p-2 pt-0 [&>*]:shrink-0 lg:grid lg:min-h-0 lg:flex-1 lg:grid-cols-3">
        {groups.map((g) => (
          <Panel key={g} title={g}>
            <ul>
              {binds.filter((b) => b.group === g).map((b) => {
                const conf = conflictsOf(b);
                return (
                  <li key={b.id} className={cn("border-b border-border px-4 py-3", !b.on && "opacity-50")}>
                    <div className="flex items-center gap-3">
                      <span className="flex-1 text-sm">{b.label}</span>
                      <button
                        onClick={() => setRec(rec === b.id ? null : b.id)}
                        className={cn("h-8 min-w-24 rounded-md border px-3 font-mono text-sm", rec === b.id ? "border-primary text-primary" : conf.length ? "border-warning text-warning" : "border-border hover:border-ring")}
                      >
                        {rec === b.id ? "нажмите…" : b.combo || "—"}
                      </button>
                      <button
                        role="switch" aria-checked={b.on} aria-label="Включено"
                        onClick={() => setBinds((l) => upsert(l, binds, b.id, { on: !b.on }))}
                        className={cn("relative h-5 w-9 shrink-0 rounded-full transition-colors", b.on ? "bg-primary" : "bg-input")}
                      >
                        <span className={cn("absolute top-0.5 size-4 rounded-full bg-foreground transition-all", b.on ? "left-[18px]" : "left-0.5")} />
                      </button>
                    </div>
                    {conf.length > 0 && <p className="mt-1.5 text-xs text-warning">Совпадает с «{conf.map((c) => c.label).join("», «")}»</p>}
                  </li>
                );
              })}
            </ul>
          </Panel>
        ))}
      </main>
      <p className="px-4 pb-3 text-xs text-muted-foreground">Нажмите на сочетание и затем нужные клавиши. Esc — отмена.</p>
    </div>
  );
}
