import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { Pin, Link2 } from "lucide-react";
import { Panel, Btn, Switch } from "@/components/console";
import { StreamAnalysisPanel } from "@/components/stream-analysis-panel";
import { useTopics, sortTopics } from "@/lib/topics-store";
import { useBinds, withTopics } from "@/lib/hotkeys-store";
import { useBots, type BotStatus } from "@/lib/bots-store";
import { useStreamUrl, setStreamUrl } from "@/lib/stream-store";
import { API_ENABLED } from "@/lib/api";
import { useQSettings, setQSettings, useAutoSettings, setAutoSettings } from "@/lib/questions-store";
import { control, sendCode, sendWave, useChatRows, useControl, useControlError, useLogRows, type LogKind } from "@/lib/live";

export const Route = createFileRoute("/chat")({
  head: () => ({
    meta: [
      { title: "Чат с ИИ — пульт модератора" },
      { name: "description", content: "Главный экран управления ботами: трансляция, чат, темы, волны и статусы аккаунтов." },
    ],
  }),
  component: Dashboard,
});

const CHAT = [
  { t: "14:28:02", u: "viewer_221", m: "это было жёстко" },
  { t: "14:28:05", u: "kotofey", m: "ну хоть прицел не на потолке на этот раз", bot: true },
  { t: "14:28:11", u: "gena", m: "какой сенс стоит?" },
  { t: "14:28:15", u: "nightowl_88", m: "тоже интересно, раньше вроде пониже был", bot: true },
  { t: "14:28:24", u: "max_vrn", m: "W", bot: true },
  { t: "14:28:26", u: "sasha_k", m: "клатч чистый", bot: true },
  { t: "14:28:31", u: "olya_m", m: "привет всем" },
  { t: "14:28:40", u: "dvorovoy", m: "олья, ты как раз к позору успела", bot: true },
];

const LOG = [
  { t: "14:28:24", m: "Волна HYPE / W · стандартная · 4 бота", tone: "text-foreground" },
  { t: "14:27:51", m: "pelmen: ошибка авторизации", tone: "text-destructive" },
  { t: "14:27:10", m: "Периодический вопрос отправлен (sasha_k)", tone: "text-muted-foreground" },
  { t: "14:26:03", m: "LenaPlays поставлен на паузу модератором", tone: "text-warning" },
];

const LOG_TONE: Record<LogKind, string> = { conn: "text-muted-foreground", wave: "text-foreground", msg: "text-muted-foreground", error: "text-destructive", mod: "text-warning" };

const STATUS: Record<BotStatus, string> = {
  online: "bg-success",
  paused: "bg-warning",
  error: "bg-destructive",
  offline: "bg-muted-foreground/40",
};

function Dashboard() {
  const [topic, setTopic] = useState("HYPE");
  const [sub, setSub] = useState<string | null>("W");
  const [wave, setWave] = useState<"small" | "std" | "big">("std");
  const [demoRunning, setDemoRunning] = useState(true);
  const ctl = useControl();
  const ctlError = useControlError();
  const running = API_ENABLED ? ctl.running && !ctl.paused : demoRunning;
  const statusText = API_ENABLED ? (!ctl.running ? "Остановлено" : ctl.paused ? "Пауза" : "Система работает") : (demoRunning ? "Система работает" : "Пауза");
  const toggleRun = () => {
    if (!API_ENABLED) return setDemoRunning(!demoRunning);
    void control(!ctl.running ? "start" : ctl.paused ? "resume" : "pause");
  };
  const stopAll = () => { if (API_ENABLED) void control("stop"); else setDemoRunning(false); };
  const autoOn = useAutoSettings().on;
  const setAutoOn = (on: boolean) => setAutoSettings({ on });
  const qs = useQSettings();
  const questionsOn = qs.on;
  const setQuestionsOn = (on: boolean) => setQSettings((s) => ({ ...s, on }));
  const freeRef = useRef<HTMLInputElement>(null);

  const BOTS = useBots();
  const liveChat = useChatRows();
  const liveLog = useLogRows();
  const chat = API_ENABLED ? liveChat : CHAT;
  const log = API_ENABLED ? liveLog.slice(0, 30).map((l) => ({ t: l.t, m: l.who !== "—" ? `${l.who}: ${l.m}` : l.m, tone: LOG_TONE[l.kind] })) : LOG;
  const TOPICS = sortTopics(useTopics());
  const binds = withTopics(useBinds(), useTopics());
  const keyOf = (id: number) => { const b = binds.find((x) => x.id === `topic-${id}`); return b?.on ? b.combo : ""; };
  const manual = BOTS.filter((b) => b.group === "manual");
  const manualOnline = manual.filter((b) => b.status === "online").length;
  const waveSize = { small: Math.max(1, Math.round(manualOnline * 0.3)), std: Math.round(manualOnline * 0.6), big: manualOnline }[wave];
  const current = TOPICS.find((t) => t.code === topic) ?? TOPICS[0];
  const currentSub = current?.subs.find((s) => s.code === sub) ?? current?.subs[0];
  const fireWave = () => { if (API_ENABLED && currentSub) void sendWave(currentSub.id, wave); };

  const act = useRef<(id: string) => void>(() => undefined);
  act.current = (id) => {
    if (id.startsWith("topic-")) { const t = TOPICS.find((x) => `topic-${x.id}` === id); if (t) { setTopic(t.code); setSub(t.subs[0]?.code ?? null); } return; }
    ({ w1: fireWave, w2: () => setWave("small"), w3: () => setWave("std"), w4: () => setWave("big"),
      s1: toggleRun, s2: stopAll, s3: () => setAutoOn(!autoOn), s4: () => setQuestionsOn(!questionsOn),
      s5: () => freeRef.current?.focus() } as Record<string, () => void>)[id]?.();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
      const k = e.key === " " ? "Space" : e.key.length === 1 ? e.key.toUpperCase() : e.key;
      const combo = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", k].filter(Boolean).join("+");
      const b = binds.find((x) => x.on && x.combo === combo);
      if (!b) return;
      e.preventDefault();
      act.current(b.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [binds]);

  return (
    <div className="flex min-h-full flex-col bg-background text-foreground lg:h-full">
      <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2 lg:h-14 lg:flex-nowrap lg:px-4 lg:py-0">
        <StreamLink />
        <div className="flex items-center gap-3 text-sm lg:ml-auto lg:gap-4">
          <span className="flex items-center gap-1.5">
            <span className={cn("size-2 rounded-full", running ? "bg-success" : "bg-warning")} />
            {statusText}
          </span>
          <span className="text-muted-foreground"><span className="hidden sm:inline">Онлайн </span>{BOTS.filter((b) => b.status === "online").length}/{BOTS.length}</span>
          <span className="hidden text-muted-foreground sm:inline">01:42:17</span>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          {ctlError && <span className="self-center text-sm text-destructive">{ctlError}</span>}
          <Btn tone={running ? "warn" : "primary"} className="h-8" onClick={toggleRun}>{running ? "Пауза" : "Запуск"}</Btn>
          <Btn tone="danger" className="h-8" onClick={stopAll}>Стоп всё</Btn>
        </div>
      </header>

      {ctl.codes.length > 0 && (
        <div className="fixed inset-x-2 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-50 flex max-h-[65dvh] flex-wrap items-center gap-2 overflow-auto rounded-lg border border-warning/60 bg-card px-3 py-3 text-sm shadow-lg md:static md:z-auto md:mx-2 md:mb-2 md:max-h-none md:overflow-visible md:bg-warning/10 md:py-2 md:shadow-none">
          <span className="w-full font-medium text-warning md:w-auto">Ждут код из почты:</span>
          {ctl.codes.map((c) => <CodeInput key={c.id} id={c.id} name={c.name} />)}
        </div>
      )}

      <main className="flex flex-col gap-2 bg-background p-2 pt-0 pb-24 [&>*]:shrink-0 md:pb-2 lg:grid lg:min-h-0 lg:flex-1 lg:grid-cols-[minmax(0,1fr)_360px_340px] lg:grid-rows-[minmax(0,1fr)_280px] lg:gap-px lg:bg-border lg:p-0 lg:border-t lg:border-border">
        <StreamAnalysisPanel controlState={ctl} autoOn={autoOn} />

        <Panel title="Чат" right={<span className="text-xs text-muted-foreground">боты подсвечены</span>} className="order-3 h-[60vh] lg:order-none lg:row-span-2 lg:h-auto">
          <div className="flex h-full flex-col">
            <ul className="flex-1 space-y-1 p-3">
              {chat.length === 0 && <li className="text-sm text-muted-foreground">Сообщений пока нет</li>}
              {chat.map((c, i) => (
                <li key={i} className="leading-snug">
                  <span className="mr-2 font-mono text-xs text-muted-foreground">{c.t}</span>
                  <span className={cn("font-medium", c.bot ? "text-primary" : "text-foreground")}>{c.u}</span>
                  <span className="text-muted-foreground">: </span>
                  {c.m}
                </li>
              ))}
            </ul>
            <div className="border-t border-border p-2">
              <input ref={freeRef} placeholder="Произвольная тема для волны…" className="h-8 w-full rounded-md border border-input bg-background px-2 text-sm outline-none placeholder:text-muted-foreground focus:border-ring" />
            </div>
          </div>
        </Panel>

        <Panel title="Темы" right={<Link to="/topics" className="text-xs text-muted-foreground hover:text-foreground">Изменить</Link>} className="order-2 lg:order-none lg:row-span-2">
          <ul>
            {TOPICS.map((t) => (
              <li key={t.code} className="border-b border-border">
                <button onClick={() => { setTopic(t.code); setSub(null); }} className={cn("flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent", topic === t.code && "bg-accent")}>
                  <span className={cn("h-7 w-1", t.color)} />
                  <span className="flex-1">
                    <span className="block text-sm font-semibold">{t.code}{t.pinned && <Pin className="ml-1.5 inline size-3 text-muted-foreground" aria-label="Закреплена" />}</span>
                    <span className="block text-xs text-muted-foreground">{t.label}</span>
                  </span>
                  <kbd className="rounded border border-border px-1.5 font-mono text-[11px] text-muted-foreground">{keyOf(t.id) || "—"}</kbd>
                </button>
                {topic === t.code && (
                  <div className="flex flex-wrap gap-1 px-3 pb-2 pl-6">
                    {t.subs.map(({ code: s }) => (
                      <button key={s} onClick={() => setSub(s)} className={cn("h-7 rounded-md border px-2.5 text-xs font-medium", sub === s ? "border-transparent bg-primary/15 text-primary" : "border-border text-muted-foreground hover:text-foreground")}>{s}</button>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
          <div className="space-y-2 border-b border-border p-3">
            <div className="panel-title">Волна</div>
            <div className="grid grid-cols-3 gap-1">
              <Btn active={wave === "small"} onClick={() => setWave("small")}>Малая</Btn>
              <Btn active={wave === "std"} onClick={() => setWave("std")}>Обычная</Btn>
              <Btn active={wave === "big"} onClick={() => setWave("big")}>Усиленная</Btn>
            </div>
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>{current?.code ?? "—"}{currentSub ? ` / ${currentSub.code}` : ""}</span>
              <span>{waveSize} из {manualOnline} ботов</span>
            </div>
            <Btn tone="primary" className="hidden h-9 w-full text-sm md:block" onClick={fireWave}>Отправить волну</Btn>
          </div>
          <div className="space-y-2 p-3">
            <div className="flex items-center justify-between">
              <span>Автоматическая группа</span>
              <Switch on={autoOn} onChange={setAutoOn} label="Автоматическая группа" />
            </div>
            <div className="flex items-center justify-between">
              <span>Периодические вопросы <span className="text-xs text-muted-foreground">· каждые {qs.interval} с</span></span>
              <Switch on={questionsOn} onChange={setQuestionsOn} label="Периодические вопросы" />
            </div>
          </div>
        </Panel>

        <div className="order-4 grid min-h-0 grid-cols-1 lg:order-none gap-2 sm:grid-cols-2 lg:gap-px lg:bg-border [&>*]:max-h-[50vh] lg:[&>*]:max-h-none">
          <Panel title="Боты" right={<span className="text-xs text-muted-foreground">авто {BOTS.filter(b=>b.group==="auto").length} · ручн {manual.length}</span>}>
            <table className="w-full table-fixed text-sm">
              <tbody>
                {BOTS.map((b) => (
                  <tr key={b.id} className="border-b border-border/60 hover:bg-accent">
                    <td className="w-7 py-2 pl-3"><span className={cn("inline-block size-2 rounded-full", STATUS[b.status])} /></td>
                    <td className="w-[55%] truncate py-2 pl-2.5">{b.name}</td>
                    <td className="truncate py-2 pl-2 text-muted-foreground">{b.group === "auto" ? b.trait : "ручной"}</td>
                    <td className="hidden w-16 py-2 pr-3 text-right font-mono 2xl:table-cell text-xs text-muted-foreground">{b.status === "online" ? "в сети" : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
          <Panel title="Журнал">
            <ul className="space-y-1 p-3 text-sm">
              {log.length === 0 && <li className="text-muted-foreground">Записей пока нет</li>}
              {log.map((l, i) => (
                <li key={i} className="leading-snug"><span className="mr-2 font-mono text-xs text-muted-foreground">{l.t}</span><span className={l.tone}>{l.m}</span></li>
              ))}
            </ul>
          </Panel>
        </div>
      </main>

      <div className="fixed inset-x-0 bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-30 border-t border-border bg-card p-2 md:hidden">
        <Btn tone="primary" className="h-11 w-full text-sm" onClick={fireWave}>Отправить волну</Btn>
      </div>
    </div>
  );
}

function StreamLink() {
  const url = useStreamUrl();
  const [edit, setEdit] = useState(false);
  const [draft, setDraft] = useState("");
  const save = () => { setStreamUrl(draft.trim()); setEdit(false); };
  return (
    <div className={cn("flex w-full min-w-0 flex-wrap items-center gap-2 text-sm sm:w-auto", edit && "fixed inset-0 z-50 flex-col items-stretch justify-center gap-3 bg-background p-4 md:static md:z-auto md:flex-row md:items-center md:justify-start md:gap-2 md:bg-transparent md:p-0")}>
      <span className={cn("text-muted-foreground", edit && "hidden md:inline")}>Стрим:</span>
      {edit && <span className="text-base text-foreground md:hidden">Ссылка на трансляцию</span>}
      {edit ? (
        <>
          <input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") save(); if (e.key === "Escape") setEdit(false); }}
            placeholder="https://…"
            aria-label="Ссылка на трансляцию"
            className="h-11 w-full min-w-0 rounded-md border border-border bg-card px-2.5 font-mono text-sm outline-none focus:border-primary md:h-8 md:w-[420px]"
          />
          <div className="grid grid-cols-2 gap-2 md:flex">
            <Btn tone="primary" className="h-11 md:h-8" onClick={save}>Сохранить</Btn>
            <Btn className="h-11 md:h-8" onClick={() => setEdit(false)}>Отмена</Btn>
          </div>
        </>
      ) : (
        <button
          onClick={() => { setDraft(url); setEdit(true); }}
          className={cn("flex min-w-0 items-center gap-1.5 truncate rounded-md px-1.5 py-1 hover:bg-muted", url ? "font-mono text-foreground" : "text-primary")}
        >
          {!url && <Link2 className="size-4 shrink-0" />}{url || "Указать ссылку"}
        </button>
      )}
    </div>
  );
}

function CodeInput({ id, name }: { id: number; name: string }) {
  const [v, setV] = useState("");
  const submit = () => { if (v.trim()) void sendCode(id, v.trim()).then((ok) => { if (ok) setV(""); }); };
  return (
    <span className="flex w-full items-center gap-2 md:w-auto md:gap-1.5">
      <span className="shrink-0">{name}</span>
      <input
        value={v}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
        placeholder="Код"
        inputMode="numeric"
        autoComplete="one-time-code"
        aria-label={`Код из почты для ${name}`}
        className="h-10 min-w-0 flex-1 rounded-md border border-input bg-background px-2 font-mono text-sm outline-none focus:border-ring md:h-7 md:w-24 md:flex-none"
      />
      <Btn onClick={submit} className="h-10 shrink-0 md:h-7">Отправить</Btn>
    </span>
  );
}
