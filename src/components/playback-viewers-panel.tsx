import { useEffect, useId, useRef, useState } from "react";
import { API_ENABLED, api, onUnauthorized } from "@/lib/api";
import { Activity, Link2, Play, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { GuestProxies, type GuestObservation } from "@/components/guest-proxies";
import type { GuestScreenshots } from "@/components/guest-screenshot";
import { PlaybackOrigins } from "@/components/playback-origins";
import { useGuestProxySettings } from "@/hooks/use-proxy-settings";

type PlaybackServer = {
  id: string;
  capacity: number;
  assigned: number;
  opened: number;
  playing: number;
  failed: number;
  phase:
    | "idle"
    | "preparing"
    | "prepared"
    | "starting"
    | "running"
    | "stopping"
    | "failed"
    | "offline"
    | "unknown";
  reachable: boolean;
  lastSeen: string | null;
  error: string | null;
};

export type PlaybackViewersState = {
  enabled: boolean;
  running: boolean;
  operation: "starting" | "stopping" | null;
  url: string | null;
  allowedOrigins?: string[];
  guests?: GuestObservation[];
  screenshots?: GuestScreenshots;
  originsVersion?: number;
  canManageOrigins?: boolean;
  target: number;
  opened: number;
  playing: number;
  stalled: number;
  failed: number;
  browsers: number;
  networkBytes: number;
  sampledAt: string | null;
  errors: string[];
  framesDecoded: number;
  framesDropped: number;
  proxyMode: "direct" | "per-session";
  proxySettingsVersion?: number;
  assignedProxies: number;
  mode?: "local" | "cluster";
  maxSessions?: number;
  runId?: string | null;
  phase?: "idle" | "preparing" | "starting" | "running" | "stopping" | "recovering" | "failed";
  prepared?: number;
  verifiedIPs?: number;
  uniqueIPs?: number | null;
  ipCheckedAt?: string | null;
  uncertainSessions?: number;
  workers?: PlaybackServer[];
};

const expiredMessage = "Сессия пульта истекла. Войди снова.";
const requestError = (cause: unknown) =>
  cause && typeof cause === "object" && "status" in cause && cause.status === 401
    ? expiredMessage
    : cause instanceof Error
      ? cause.message
      : "Не удалось связаться с сервером";
const traffic = (bytes: number) =>
  bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(2)} ГиБ`
    : `${(bytes / 1024 ** 2).toFixed(1)} МиБ`;
const serverStatuses: Record<PlaybackServer["phase"], string> = {
  idle: "Готов к запуску",
  preparing: "Проверяет прокси",
  prepared: "Прокси проверены",
  starting: "Открывает трансляцию",
  running: "Работает",
  stopping: "Закрывает сессии",
  failed: "Ошибка",
  offline: "Нет связи",
  unknown: "Состояние неизвестно",
};
const hasUnfinishedSessions = (state: PlaybackViewersState) =>
  state.running ||
  state.operation !== null ||
  state.opened > 0 ||
  (state.uncertainSessions ?? 0) > 0 ||
  (state.workers ?? []).some(
    (server) => (!server.reachable || server.phase === "unknown") && server.assigned > 0,
  ) ||
  ["preparing", "starting", "running", "stopping", "recovering"].includes(state.phase ?? "");

function playbackStatus(
  state: PlaybackViewersState | null,
  operation: PlaybackViewersState["operation"] | undefined,
  stale: boolean,
  uncertainSessions: number,
) {
  if (stale) return "Нет свежего состояния";
  if (operation === "stopping" || state?.phase === "stopping") return "Закрываю видеосессии…";
  if (!state) return "Проверяю состояние видеосессий…";
  if (state.phase === "recovering") return "Восстанавливаю связь с серверами…";
  if (uncertainSessions > 0) return "Состояние части сессий неизвестно";
  if (state.phase === "preparing")
    return `Проверяю прокси: ${state.verifiedIPs ?? state.prepared ?? 0} из ${state.target}`;
  if (operation === "starting" || state.phase === "starting") return "Открываю видеосессии…";
  if (state.phase === "failed") return "Запуск не завершён";
  if (!state.running) return "Видеосессии остановлены";
  if (state.target !== 1) return `Воспроизводят ${state.playing} из ${state.target}`;
  if (state.failed) return "Ошибка воспроизведения";
  return state.playing === 1 ? "Трансляция воспроизводится" : "Ожидаю видео…";
}

/** Playback observations are independent of a platform's audience counter. */
export function PlaybackViewersPanel() {
  const playbackForm = useId();
  const [draftUrl, setDraftUrl] = useState("");
  const [count, setCount] = useState("1");
  const [validation, setValidation] = useState("");
  const [state, setState] = useState<PlaybackViewersState | null>(null);
  const [busy, setBusy] = useState<"starting" | "stopping" | null>(null);
  const [savingOrigins, setSavingOrigins] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [expired, setExpired] = useState(false);
  // A timed-out start may still have reached the server. Keep stop available.
  const [mayBeRunning, setMayBeRunning] = useState(false);
  const mounted = useRef(false);
  const revision = useRef(0);
  const command = useRef<number | null>(null);
  const authExpired = useRef(false);
  const requests = useRef(new Set<AbortController>());

  const accept = (next: PlaybackViewersState) => {
    setState(next);
    setStale(false);
    setError(null);
    setMayBeRunning(hasUnfinishedSessions(next));
  };

  useEffect(() => {
    if (!API_ENABLED) return;
    const inFlight = requests.current;
    mounted.current = true;
    authExpired.current = false;
    revision.current++;
    let polling = false;
    const unsubscribe = onUnauthorized(() => {
      authExpired.current = true;
      revision.current++;
      command.current = null;
      for (const request of requests.current) request.abort();
      setState(null);
      setDraftUrl("");
      setValidation("");
      setBusy(null);
      setSavingOrigins(false);
      setStale(true);
      setExpired(true);
      setError(expiredMessage);
    });
    const poll = async () => {
      if (polling || command.current !== null || authExpired.current) return;
      polling = true;
      const version = revision.current;
      const controller = new AbortController();
      requests.current.add(controller);
      const timeout = setTimeout(() => controller.abort(), 8_000);
      try {
        const next = await api<PlaybackViewersState>("GET", "/playback/state", undefined, {
          signal: controller.signal,
        });
        if (mounted.current && version === revision.current) accept(next);
      } catch (cause) {
        if (mounted.current && version === revision.current) {
          setStale(true);
          setError(requestError(cause));
        }
      } finally {
        clearTimeout(timeout);
        requests.current.delete(controller);
        polling = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 2_000);
    return () => {
      mounted.current = false;
      clearInterval(timer);
      unsubscribe();
      for (const request of inFlight) request.abort();
      inFlight.clear();
    };
  }, []);

  const cluster = state?.mode === "cluster";
  const maxSessions =
    state?.maxSessions && Number.isSafeInteger(state.maxSessions) && state.maxSessions > 0
      ? Math.min(state.maxSessions, cluster ? 500 : 100)
      : 100;
  const operation = busy ?? state?.operation;
  const showCurrent = state && hasUnfinishedSessions(state);
  const active = mayBeRunning || showCurrent;
  const servers = state?.workers ?? [];
  const uncertainSessions = Math.max(
    state?.uncertainSessions ?? 0,
    servers.reduce(
      (total, server) =>
        total + (!server.reachable || server.phase === "unknown" ? server.assigned : 0),
      0,
    ),
  );
  const playbackLocked = !!operation || !!active || stale || uncertainSessions > 0;
  const startBlocked = playbackLocked || savingOrigins;
  const playerCount = showCurrent && state.target > 0 ? state.target : Number(count);
  const proxies = useGuestProxySettings(
    state?.proxySettingsVersion,
    startBlocked,
    Number.isSafeInteger(playerCount) && playerCount > 0 && playerCount <= maxSessions
      ? playerCount
      : 0,
  );

  const writeOrigin = async (method: "PUT" | "DELETE", origin: string) => {
    if (
      !state?.canManageOrigins ||
      state.originsVersion === undefined ||
      startBlocked ||
      proxies.busy ||
      authExpired.current ||
      command.current !== null
    )
      return false;

    // Fence any pending poll and suspend new polls until the server returns its updated state.
    const version = ++revision.current;
    command.current = version;
    setSavingOrigins(true);
    const controller = new AbortController();
    requests.current.add(controller);
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const next = await api<PlaybackViewersState>(
        method,
        "/playback/origins",
        { origin },
        {
          signal: controller.signal,
          headers: { "if-match": `"${state.originsVersion}"` },
        },
      );
      if (!mounted.current || version !== revision.current) return false;
      accept(next);
      setValidation("");
      return true;
    } catch (cause) {
      if (!mounted.current || version !== revision.current) return false;
      if (!(cause instanceof Error && "status" in cause && cause.status === 400)) setStale(true);
      throw new Error(
        controller.signal.aborted
          ? "Сервер не ответил. Проверь список площадок."
          : requestError(cause),
      );
    } finally {
      clearTimeout(timeout);
      requests.current.delete(controller);
      if (mounted.current && version === revision.current) {
        command.current = null;
        setSavingOrigins(false);
      }
    }
  };

  const canSelectAll =
    proxies.allAssigned && proxies.total <= maxSessions && !proxies.editorDisabled;
  const selectAll = async () => {
    if (!canSelectAll || !proxies.settings || authExpired.current) return;
    const current = proxies.settings.enabled ? proxies.settings : await proxies.toggle(true);
    if (!mounted.current || authExpired.current || !current || !current.enabled) return;
    setCount(String(proxies.total));
    setValidation("");
    return current.version;
  };

  const action = async (kind: "start" | "stop", all = false) => {
    if (authExpired.current) return;
    const amount = all ? proxies.total : Number(count);
    let proxySettingsVersion = proxies.settings?.version;
    const url = draftUrl.trim();
    setValidation("");
    if (kind === "start") {
      if (
        !state?.enabled ||
        startBlocked ||
        command.current !== null ||
        (all ? !canSelectAll : proxies.blocksStart)
      )
        return;
      if (!Number.isSafeInteger(amount) || amount < 1 || amount > maxSessions) {
        setValidation(`Укажи целое количество от 1 до ${maxSessions}`);
        return;
      }
      try {
        const parsed = new URL(url);
        if (
          !["http:", "https:"].includes(parsed.protocol) ||
          parsed.username ||
          parsed.password ||
          parsed.hash
        )
          throw new Error();
        if (
          parsed.protocol === "http:" &&
          !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
        ) {
          setValidation("Для внешней трансляции нужна ссылка HTTPS.");
          return;
        }
        if (state?.allowedOrigins?.length && !state.allowedOrigins.includes(parsed.origin)) {
          setValidation("Этой площадки нет в списке разрешённых на сервере.");
          return;
        }
      } catch {
        setValidation("Вставь HTTP(S)-ссылку без логина, пароля и фрагмента");
        return;
      }
      if (all) {
        // Use the confirmed mode revision, never fall back to a direct connection on errors.
        proxySettingsVersion = await selectAll();
        if (
          proxySettingsVersion === undefined ||
          !mounted.current ||
          authExpired.current ||
          command.current !== null
        )
          return;
      }
      setMayBeRunning(true);
    }
    const version = ++revision.current;
    command.current = version;
    setBusy(kind === "start" ? "starting" : "stopping");
    setError(null);
    const controller = new AbortController();
    requests.current.add(controller);
    const timeout = setTimeout(() => controller.abort(), 45_000);
    try {
      const next = await api<PlaybackViewersState>(
        "POST",
        `/playback/${kind}`,
        kind === "start"
          ? {
              url,
              count: amount,
              ...(proxies.supported && { proxySettingsVersion }),
            }
          : {},
        { signal: controller.signal },
      );
      if (mounted.current && version === revision.current) accept(next);
    } catch (cause) {
      if (mounted.current && version === revision.current) {
        if (
          kind === "start" &&
          cause instanceof Error &&
          "status" in cause &&
          (cause.status === 400 || cause.status === 403 || cause.status === 412)
        ) {
          if (cause.status === 412 && proxies.supported) proxies.refresh();
          setMayBeRunning(false);
          setValidation(requestError(cause));
        } else {
          setStale(true);
          setError(requestError(cause));
        }
      }
    } finally {
      clearTimeout(timeout);
      requests.current.delete(controller);
      if (mounted.current && version === revision.current) {
        command.current = null;
        setBusy(null);
      }
    }
  };

  const canStop =
    API_ENABLED && !expired && busy !== "stopping" && (active || operation === "starting");
  const fresh = !stale && uncertainSessions === 0 && state;
  const unknownSessions = stale
    ? Math.max(state?.target ?? 0, uncertainSessions)
    : uncertainSessions;
  const playerCountField = (
    <label className="flex items-center justify-between gap-2 sm:block sm:space-y-2">
      <span className="block font-medium">Плееры</span>
      <Input
        aria-label="Количество видеосессий"
        type="number"
        min={1}
        max={maxSessions}
        step={1}
        value={showCurrent && state.target > 0 ? state.target : count}
        onChange={(event) => {
          setCount(event.target.value);
          setValidation("");
        }}
        disabled={startBlocked || proxies.busy}
        className="h-10 w-24 bg-background font-mono disabled:opacity-80 sm:w-full"
      />
    </label>
  );
  const origins = state?.originsVersion !== undefined && (
    <PlaybackOrigins
      origins={state.allowedOrigins ?? []}
      version={state.originsVersion}
      editable={!!state.canManageOrigins}
      cluster={cluster}
      busy={savingOrigins}
      locked={playbackLocked || proxies.busy}
      onChange={writeOrigin}
    />
  );
  const group = proxies.supported && proxies.total > 1 && !cluster;
  const guestPanel = proxies.supported && (
    <GuestProxies
      manager={proxies}
      locked={startBlocked}
      active={!!active}
      stale={stale || uncertainSessions > 0 || (busy === "starting" && !showCurrent)}
      guests={state?.guests}
      screenshots={state?.screenshots}
      maxSessions={maxSessions}
      onSelectAll={() => void selectAll()}
    />
  );
  const metrics = [
    ["Открыто", fresh ? state.opened : "—"],
    ["Воспроизводят", fresh ? state.playing : "—"],
    ["Ожидают видео", fresh ? state.stalled : "—"],
    ["Ошибки", fresh ? state.failed : "—"],
  ] as const;

  return (
    <section className="space-y-4 text-sm" aria-label="Видеосессии">
      {!API_ENABLED ? (
        <p className="rounded-lg border border-border bg-card p-5 text-muted-foreground">
          В деморежиме управление недоступно. Подключи основной сервер через VITE_API_URL.
        </p>
      ) : state && !state.enabled && !active && !operation ? (
        <div className="space-y-2 rounded-lg border border-border bg-card p-5">
          {state.errors.length > 0 && <p>{state.errors.slice(-3).join(" ")}</p>}
          {origins ||
            (!state.errors.length && (
              <>
                <p>Адреса для проверки ещё не настроены на сервере.</p>
                <p className="text-muted-foreground">
                  Укажи адрес своей площадки в{" "}
                  <code className="break-all">PLAYBACK_ALLOWED_ORIGINS</code> на сервере.
                </p>
              </>
            ))}
          {proxies.supported && !state.errors.length && (
            <div className="space-y-4 pt-3">
              <div className="sm:w-[120px]">{playerCountField}</div>
              {guestPanel}
            </div>
          )}
        </div>
      ) : !expired ? (
        <>
          <div className="space-y-4 rounded-xl border border-border bg-card p-4 sm:p-5">
            <form
              id={playbackForm}
              className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_120px]"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                if (state?.enabled && !startBlocked && !proxies.blocksStart) void action("start");
              }}
            >
              <label className="block min-w-0 space-y-2">
                <span className="block font-medium">Ссылка на трансляцию</span>
                <span className="relative block">
                  <Link2 className="pointer-events-none absolute left-3 top-3 z-10 size-4 text-muted-foreground" />
                  <Input
                    aria-label="Ссылка для видеосессий"
                    type="url"
                    placeholder="https://example.com/live"
                    maxLength={2048}
                    value={showCurrent && state.url ? state.url : draftUrl}
                    onChange={(event) => {
                      setDraftUrl(event.target.value);
                      setValidation("");
                    }}
                    disabled={startBlocked || proxies.busy}
                    autoComplete="off"
                    spellCheck={false}
                    className="h-10 bg-background pl-9 disabled:opacity-80"
                  />
                </span>
              </label>
              {playerCountField}
            </form>
            {origins ||
              (!!state?.allowedOrigins?.length && (
                <p className="break-words text-xs leading-relaxed text-muted-foreground">
                  Разрешённые площадки · {state.allowedOrigins.join(", ")}
                </p>
              ))}
            {validation && (
              <p role="alert" className="text-destructive">
                {validation}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {group && !active && (
                <Button
                  type="button"
                  disabled={!state?.enabled || !canSelectAll || startBlocked}
                  onClick={() => void action("start", true)}
                  className="w-full sm:w-auto"
                >
                  <Play /> Запустить всех ({proxies.total})
                  {!proxies.settings?.enabled && " через прокси"}
                </Button>
              )}
              {(!group ||
                active ||
                !proxies.allAssigned ||
                !proxies.settings?.enabled ||
                playerCount !== proxies.total) && (
                <Button
                  variant={group ? "secondary" : "default"}
                  form={playbackForm}
                  type="submit"
                  disabled={!state?.enabled || startBlocked || proxies.blocksStart}
                  className="w-full sm:w-auto"
                >
                  <Play /> Начать просмотр
                  {group && (
                    <span aria-hidden="true">
                      {" "}
                      · {playerCount}
                      {!proxies.settings?.enabled && " напрямую"}
                    </span>
                  )}
                </Button>
              )}
              <Button
                type="button"
                variant={canStop ? "destructive" : "secondary"}
                onClick={() => void action("stop")}
                disabled={!canStop}
                className="w-full sm:w-auto"
              >
                <Square /> Остановить просмотр
              </Button>
            </div>
            {guestPanel && <div className="border-t border-border pt-4">{guestPanel}</div>}
          </div>
          <div className="space-y-4 rounded-xl border border-border bg-card p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="flex items-center gap-2 font-semibold">
                <Activity className="size-4 text-primary" /> Состояние плееров
              </h2>
              <p
                role="status"
                className={
                  fresh && state.playing > 0 ? "font-medium text-success" : "text-muted-foreground"
                }
              >
                {playbackStatus(state, operation, stale, uncertainSessions)}
              </p>
            </div>
            {(stale && active) || uncertainSessions > 0 ? (
              <p className="text-warning">
                {unknownSessions > 0
                  ? `Состояние сессий неизвестно: ${unknownSessions}.`
                  : "Число активных сессий неизвестно."}{" "}
                Новый запуск доступен после подтверждения остановки. Можно повторить остановку.
              </p>
            ) : null}
            <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {metrics.map(([label, value]) => (
                <div key={label} className="rounded-lg border border-border bg-background p-3">
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="mt-1 font-mono text-xl">{value}</dd>
                </div>
              ))}
            </dl>
            <div className="flex flex-wrap justify-between gap-2 text-xs">
              <p className="text-muted-foreground">
                Получено:{" "}
                <span data-testid="playback-traffic">
                  {fresh ? traffic(state.networkBytes) : "—"}
                </span>
                {fresh && state.sampledAt
                  ? ` · Обновлено ${new Date(state.sampledAt).toLocaleTimeString("ru-RU")}`
                  : ""}
              </p>
              {fresh && (
                <p className="text-muted-foreground" data-testid="playback-connection">
                  {!active && proxies.supported
                    ? proxies.settings?.enabled
                      ? "Подключение через прокси"
                      : proxies.settings
                        ? "Подключение: напрямую"
                        : "Подключение: —"
                    : state.proxyMode === "per-session"
                      ? `Назначено прокси: ${state.assignedProxies}`
                      : "Подключение: напрямую"}
                  {state.proxyMode === "per-session" && (!proxies.supported || active) && (
                    <span className="block">
                      Назначения не подтверждают уникальность внешних IP.
                    </span>
                  )}
                </p>
              )}
            </div>
            {cluster && (
              <div className="space-y-2" aria-label="Распределение по серверам">
                <p>
                  Серверов: {servers.length} · Общий лимит: {maxSessions} сессий
                </p>
                <p className="text-muted-foreground" data-testid="playback-ip-check">
                  {fresh && state.uniqueIPs != null && state.ipCheckedAt ? (
                    <>
                      Разных внешних IP: {state.uniqueIPs} — проверены перед входом.{" "}
                      <time dateTime={state.ipCheckedAt}>
                        {new Date(state.ipCheckedAt).toLocaleString("ru-RU")}
                      </time>
                      <span className="block">
                        Проверка относится к моменту входа и не подтверждает учёт сессий счётчиком
                        площадки.
                      </span>
                    </>
                  ) : stale || uncertainSessions > 0 ? (
                    "Проверка IP: нет свежего состояния."
                  ) : (
                    "Разные внешние IP пока не подтверждены."
                  )}
                </p>
                {servers.length > 0 && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left" aria-label="Серверы видеосессий">
                      <thead className="text-muted-foreground">
                        <tr>
                          <th scope="col" className="pr-3 py-1">
                            Сервер
                          </th>
                          <th scope="col" className="pr-3 py-1">
                            Лимит
                          </th>
                          <th scope="col" className="pr-3 py-1">
                            Назначено
                          </th>
                          <th scope="col" className="pr-3 py-1">
                            Открыто / воспроизводят
                          </th>
                          <th scope="col" className="py-1">
                            Состояние
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {servers.map((server, index) => {
                          const known = !stale && server.reachable && server.phase !== "unknown";
                          return (
                            <tr key={server.id}>
                              <th scope="row" className="pr-3 py-1 font-normal">
                                Сервер {index + 1}
                              </th>
                              <td className="pr-3 py-1">{server.capacity}</td>
                              <td className="pr-3 py-1">{server.assigned}</td>
                              <td className="pr-3 py-1">
                                {known ? `${server.opened} / ${server.playing}` : "— / —"}
                              </td>
                              <td className="py-1">
                                {stale
                                  ? "Нет свежих данных"
                                  : !server.reachable
                                    ? "Нет связи"
                                    : serverStatuses[server.phase]}
                                {!known && server.lastSeen && (
                                  <span className="block text-muted-foreground">
                                    Последняя связь:{" "}
                                    {new Date(server.lastSeen).toLocaleTimeString("ru-RU")}
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
            {!stale && state && state.errors.length > 0 && (
              <ul className="space-y-1 text-warning" aria-label="Ошибки видеосессий">
                {state.errors.slice(-3).map((message, index) => (
                  <li key={`${index}:${message}`}>{message}</li>
                ))}
              </ul>
            )}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Площадка сама учитывает аудиторию. Число активных плееров не является её счётчиком
            зрителей.
          </p>
        </>
      ) : null}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
