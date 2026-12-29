import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Panel, Btn } from "@/components/console";
import { API_ENABLED, api } from "@/lib/api";
import type { RuntimeState } from "@/lib/live";

export const Route = createFileRoute("/stats")({
  head: () => ({
    meta: [
      { title: "Статистика и обслуживание — пульт модератора" },
      { name: "description", content: "Сколько сообщений, волн и ошибок за период, активность ботов и состояние сервера." },
    ],
  }),
  component: Stats,
});

type Data = {
  hours: number;
  totals: Record<string, number>;
  bots: Record<string, number>;
  perBot: { who: string; msgs: number; errors: number }[];
  server: { uptime: number; memMb: number; logRows: number; keepDays: number; running: boolean; paused: boolean; scene: string; runtime?: RuntimeState };
};

const PERIODS: [number, string][] = [[1, "Час"], [24, "Сутки"], [168, "Неделя"], [720, "Месяц"]];
const up = (s: number) => `${Math.floor(s / 86400)} д ${Math.floor((s % 86400) / 3600)} ч ${Math.floor((s % 3600) / 60)} мин`;

function Num({ label, value, tone }: { label: string; value: number | string; tone?: string }) {
  return (
    <div className="rounded-md border border-border bg-background px-3 py-2">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={`font-mono text-xl ${tone ?? ""}`}>{value}</div>
    </div>
  );
}

function Stats() {
  const [hours, setHours] = useState(24);
  const [d, setD] = useState<Data | null>(null);
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");

  const load = () => api<Data>("GET", `/stats?hours=${hours}`).then((x) => { setD(x); setErr(""); }).catch((e: Error) => setErr(e.message));
  useEffect(() => {
    if (!API_ENABLED) return;
    void load();
    const t = setInterval(() => void load(), 15000);
    return () => clearInterval(t);
  }, [hours]); // eslint-disable-line react-hooks/exhaustive-deps

  const cleanup = () => api<{ deleted: number }>("POST", "/maintenance/cleanup").then((r) => { setNote(`Удалено записей: ${r.deleted}`); void load(); }).catch((e: Error) => setNote(e.message));

  return (
    <div className="flex min-h-full flex-col bg-background text-foreground lg:h-full">
      <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2 lg:h-14 lg:flex-nowrap lg:px-4 lg:py-0">
        <h1 className="text-base font-semibold">Статистика и обслуживание</h1>
        <div className="ml-auto flex items-center gap-2">
          {PERIODS.map(([h, l]) => <Btn key={h} active={hours === h} onClick={() => setHours(h)}>{l}</Btn>)}
        </div>
      </header>
      {!API_ENABLED ? (
        <div className="mx-4 rounded-lg border border-dashed border-border p-6"><div className="text-sm text-foreground">Пока нет данных</div><p className="mt-1 max-w-md text-sm text-muted-foreground">Появятся после подключения к серверу.</p><div className="mt-4 grid max-w-lg grid-cols-2 gap-4 opacity-40 sm:grid-cols-4">{["Сообщений","Волн","Подключений","Ошибок"].map((l) => <div key={l}><div className="font-mono text-xl">0</div><div className="text-xs text-muted-foreground">{l}</div></div>)}</div></div>
      ) : err ? (
        <p className="px-4 text-sm text-destructive">{err}</p>
      ) : !d ? (
        <p className="px-4 text-sm text-muted-foreground">Загрузка…</p>
      ) : (
        <div className="flex flex-col gap-3 px-3 pb-4 [&>*]:shrink-0 lg:grid lg:min-h-0 lg:flex-1 lg:grid-cols-[1fr_380px] lg:px-4">
          <div className="flex min-h-0 flex-col gap-3">
            <Panel title="За период">
              <div className="grid grid-cols-5 gap-2 p-3">
                <Num label="Сообщений" value={d.totals["msg"] ?? 0} />
                <Num label="Волн" value={d.totals["wave"] ?? 0} />
                <Num label="Подключений" value={d.totals["conn"] ?? 0} />
                <Num label="Ошибок" value={d.totals["error"] ?? 0} tone="text-destructive" />
                <Num label="Действий модератора" value={d.totals["mod"] ?? 0} />
              </div>
            </Panel>
            <Panel title="Боты" className="flex-1">
              <div className="overflow-auto">
                <table className="w-full text-sm">
                  <thead className="text-left text-xs text-muted-foreground">
                    <tr><th className="px-3 py-2 font-medium">Бот</th><th className="px-3 py-2 text-right font-medium">Сообщений</th><th className="px-3 py-2 text-right font-medium">Ошибок</th></tr>
                  </thead>
                  <tbody>
                    {d.perBot.length === 0 && <tr><td colSpan={3} className="px-3 py-3 text-muted-foreground">За этот период боты ничего не делали</td></tr>}
                    {d.perBot.map((b) => (
                      <tr key={b.who} className="border-t border-border">
                        <td className="px-3 py-1.5">{b.who}</td>
                        <td className="px-3 py-1.5 text-right font-mono">{b.msgs}</td>
                        <td className={`px-3 py-1.5 text-right font-mono ${b.errors ? "text-destructive" : "text-muted-foreground"}`}>{b.errors}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          </div>
          <div className="flex min-h-0 flex-col gap-3">
            <Panel title="Сейчас">
              <div className="grid grid-cols-2 gap-2 p-3">
                <Num label="На стриме" value={d.bots["online"] ?? 0} />
                <Num label="С ошибкой" value={d.bots["error"] ?? 0} tone="text-destructive" />
                <Num label="На паузе" value={d.bots["paused"] ?? 0} />
                <Num label="Не в сети" value={d.bots["offline"] ?? 0} />
              </div>
              <div className="px-3 pb-3 text-sm">
                <div className="text-xs text-muted-foreground">Смотрящий видит</div>
                <div>{d.server.scene || "—"}</div>
              </div>
            </Panel>
            {d.server.runtime && <Panel title="Ресурсы и очередь">
              <div className="grid grid-cols-2 gap-2 p-3">
                <Num label="Активных / лимит" value={`${d.server.runtime.online} / ${d.server.runtime.maxActive}`} />
                <Num label="В очереди" value={d.server.runtime.queued} />
                <Num label="Подключаются" value={d.server.runtime.joining} />
                <Num label="Браузеров / лимит" value={`${d.server.runtime.browsers} / ${d.server.runtime.maxBrowsers}`} />
                <Num label="Сессий браузера" value={d.server.runtime.contexts} />
                <Num label="Лимит сессий на браузер" value={d.server.runtime.perBrowser} />
              </div>
            </Panel>}
            <Panel title="Сервер">
              <div className="flex flex-col gap-1.5 p-3 text-sm">
                <div className="flex justify-between"><span className="text-muted-foreground">Система</span><span>{!d.server.running ? "остановлена" : d.server.paused ? "на паузе" : "работает"}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">Без перезапуска</span><span className="font-mono">{up(d.server.uptime)}</span></div>
                <div className="flex justify-between"><span className="text-muted-foreground">Память Node.js</span><span className="font-mono">{d.server.memMb} МБ</span></div>
                <p className="text-xs text-muted-foreground">Память браузеров в этот показатель не входит.</p>
                <div className="flex justify-between"><span className="text-muted-foreground">Записей в журнале</span><span className="font-mono">{d.server.logRows}</span></div>
                <p className="pt-1 text-xs text-muted-foreground">Записи старше {d.server.keepDays} дней удаляются автоматически раз в сутки.</p>
                <Btn onClick={cleanup} className="mt-1">Очистить старые записи сейчас</Btn>
                {note && <p className="text-xs text-muted-foreground">{note}</p>}
              </div>
            </Panel>
          </div>
        </div>
      )}
    </div>
  );
}
