import { useEffect, useRef, useState } from "react";
import { API_ENABLED, api } from "@/lib/api";

export type ViewersState = {
  enabled: boolean;
  origin: string | null;
  operation: "starting" | "stopping" | null;
  viewers: {
    running: boolean;
    target: number;
    connected: number;
    errors: number;
    lastError: string | null;
  } | null;
  counter: { total: number; browser: number; synthetic: number } | null;
  chatOnline: number | null;
};

/** Independent test presence on the configured local platform, separate from chat accounts. */
export function SyntheticViewersPanel() {
  const [state, setState] = useState<ViewersState | null>(null);
  const [count, setCount] = useState("1000");
  const [busy, setBusy] = useState<"starting" | "stopping" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const revision = useRef(0);
  const mounted = useRef(false);

  useEffect(() => {
    revision.current++;
    mounted.current = true;
    if (!API_ENABLED)
      return () => {
        mounted.current = false;
      };
    let request: AbortController | null = null;
    const poll = async () => {
      if (request) return;
      const version = revision.current;
      request = new AbortController();
      const timeout = setTimeout(() => request?.abort(), 8_000);
      try {
        const next = await api<ViewersState>("GET", "/viewers/state", undefined, {
          signal: request.signal,
        });
        if (mounted.current && version === revision.current) {
          setState(next);
          setError(null);
        }
      } catch (cause) {
        if (mounted.current && version === revision.current)
          setError(cause instanceof Error ? cause.message : "Не удалось прочитать счётчик");
      } finally {
        clearTimeout(timeout);
        request = null;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 2_000);
    return () => {
      mounted.current = false;
      clearInterval(timer);
      request?.abort();
    };
  }, []);

  const action = async (command: "start" | "stop") => {
    const amount = Number(count);
    if (command === "start" && (!Number.isSafeInteger(amount) || amount < 1 || amount > 1000)) {
      setError("Укажи целое количество от 1 до 1000");
      return;
    }
    const version = ++revision.current;
    setBusy(command === "start" ? "starting" : "stopping");
    setError(null);
    try {
      const next = await api<ViewersState>(
        "POST",
        `/viewers/${command}`,
        command === "start" ? { count: amount } : {},
        { signal: AbortSignal.timeout(45_000) },
      );
      if (mounted.current && version === revision.current) {
        setState(next);
        setError(null);
      }
    } catch (cause) {
      if (mounted.current && version === revision.current)
        setError(cause instanceof Error ? cause.message : "Не удалось выполнить команду");
    } finally {
      if (mounted.current && version === revision.current) setBusy(null);
    }
  };
  const operation = busy ?? state?.operation;
  const canStop =
    API_ENABLED &&
    state?.enabled &&
    operation !== "stopping" &&
    (state.viewers?.running || operation === "starting");
  const current = !error && state?.counter;

  return (
    <section
      className="space-y-2 border-t border-border p-3 text-xs"
      aria-label="Тестовые зрительские сессии"
    >
      <h2 className="text-sm font-semibold">Тестовые зрители</h2>
      <p className="text-muted-foreground">
        Отдельный пул на нашей локальной площадке. Эти сессии проверяют счётчик, не воспроизводят
        видео и не пишут в чат.
      </p>
      {!API_ENABLED ? (
        <p className="text-muted-foreground">
          В деморежиме управление недоступно. Подключи основной сервер.
        </p>
      ) : state && !state.enabled ? (
        <p className="text-muted-foreground">
          Локальная площадка не подключена к основному серверу.
        </p>
      ) : (
        <>
          {state?.origin && (
            <p className="break-all text-muted-foreground">Площадка: {state.origin}</p>
          )}
          <label className="flex items-center justify-between gap-2">
            Сессий, 1–1000
            <input
              aria-label="Количество тестовых зрителей"
              type="number"
              min={1}
              max={1000}
              step={1}
              value={count}
              onChange={(event) => setCount(event.target.value)}
              disabled={!!operation}
              className="h-8 w-24 rounded border border-input bg-background px-2"
            />
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void action("start")}
              disabled={!state?.enabled || !!operation || !!error}
              className="rounded bg-primary px-3 py-2 text-primary-foreground disabled:opacity-40"
            >
              Запустить зрителей
            </button>
            <button
              type="button"
              onClick={() => void action("stop")}
              disabled={!canStop}
              className="rounded border border-border px-3 py-2 disabled:opacity-40"
            >
              Остановить зрителей
            </button>
          </div>
          <p role="status">
            {error
              ? "Нет свежего состояния"
              : operation === "starting"
                ? "Запускаю тестовые сессии…"
                : operation === "stopping"
                  ? "Останавливаю тестовые сессии…"
                  : state?.viewers?.running
                    ? `Подключено ${state.viewers.connected} из ${state.viewers.target}`
                    : state
                      ? "Пул остановлен"
                      : "Проверяю локальную площадку…"}
          </p>
          <dl className="grid grid-cols-3 gap-2">
            <div>
              <dt className="text-muted-foreground">Всего в счётчике</dt>
              <dd className="font-mono text-lg">{current ? current.total : "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Вкладки плеера</dt>
              <dd className="font-mono text-lg">{current ? current.browser : "—"}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Тестовые сессии</dt>
              <dd className="font-mono text-lg">{current ? current.synthetic : "—"}</dd>
            </div>
          </dl>
          {state?.viewers?.lastError && (
            <p className="text-warning">Пул: {state.viewers.lastError}</p>
          )}
          <p className="text-muted-foreground">
            Остановка этого пула оставляет чат-ботов подключёнными. «Стоп всё» останавливает оба
            пула.
          </p>
        </>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
