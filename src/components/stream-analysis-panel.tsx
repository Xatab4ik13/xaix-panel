import { useEffect, useRef, useState } from "react";
import { Panel } from "@/components/console";
import { API_ENABLED, getToken, onUnauthorized } from "@/lib/api";
import { analysisRequest, type AnalysisState } from "@/lib/analysis-api";
import { idleCapture, StreamCapture } from "@/lib/stream-capture";

type ControlState = { running: boolean; paused: boolean; streamVersion?: number };

const stamp = (at: number) => new Date(at).toLocaleTimeString("ru-RU");
const stale = (at: number) => Date.now() - at > 45_000;

export function StreamAnalysisPanel({
  controlState,
  autoOn,
}: {
  controlState: ControlState;
  autoOn: boolean;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const controller = useRef<StreamCapture | null>(null);
  const latestControl = useRef(controlState);
  latestControl.current = controlState;
  const refreshState = useRef<(() => Promise<void>) | null>(null);
  const sourceRevision = useRef(0);
  const sourceRequest = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const [capture, setCapture] = useState(idleCapture);
  const [state, setState] = useState<AnalysisState | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [audio, setAudio] = useState(true);
  const [supported, setSupported] = useState(false);
  const [source, setSource] = useState<"browser" | "server">("browser");
  const [sourceBusy, setSourceBusy] = useState(false);
  const [sourceError, setSourceError] = useState<string | null>(null);

  useEffect(() => {
    if (!video.current || !API_ENABLED) return;
    mounted.current = true;
    setSupported(!!navigator.mediaDevices?.getDisplayMedia);
    const captureController = new StreamCapture({ video: video.current, onChange: setCapture });
    controller.current = captureController;
    let visible = true;
    let listening = true;
    let poll: AbortController | null = null;
    const pollState = async () => {
      if (!listening || !visible || poll || !getToken()) return;
      const request = new AbortController();
      poll = request;
      const timeout = setTimeout(() => request.abort(), 5_000);
      const revision = captureController.revision;
      const commandRevision = sourceRevision.current;
      const observedSession = captureController.sessionId;
      try {
        const next = await analysisRequest<AnalysisState>("state", undefined, {
          signal: request.signal,
        });
        if (
          !listening ||
          !visible ||
          poll !== request ||
          revision !== captureController.revision ||
          commandRevision !== sourceRevision.current
        )
          return;
        const knownVersion = latestControl.current.streamVersion;
        if (knownVersion !== undefined && next.streamVersion < knownVersion) return;
        setState(next);
        if (next.source) setSource(next.source);
        setPollError(null);
        captureController.synchronize({
          running: next.running,
          streamVersion: next.streamVersion,
          ...(observedSession && observedSession === captureController.sessionId
            ? { active: next.active && next.source !== "server" }
            : {}),
        });
      } catch (error) {
        if (
          listening &&
          visible &&
          poll === request &&
          revision === captureController.revision &&
          commandRevision === sourceRevision.current
        ) {
          setPollError(
            `Состояние анализа: ${error instanceof Error && error.name !== "AbortError" ? error.message : "сервер не ответил вовремя"}`,
          );
        }
      } finally {
        clearTimeout(timeout);
        if (poll === request) poll = null;
      }
    };
    refreshState.current = async () => {
      poll?.abort();
      poll = null;
      await pollState();
    };
    const unauthorized = onUnauthorized(() =>
      captureController.stop("Вход в пульт завершён. Захват остановлен."),
    );
    const hide = () => {
      visible = false;
      poll?.abort();
      captureController.stop("Захват остановлен при закрытии страницы.");
    };
    const show = () => {
      visible = true;
      void pollState();
    };
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    const timer = setInterval(() => void pollState(), 2_000);
    void pollState();
    return () => {
      listening = false;
      mounted.current = false;
      refreshState.current = null;
      sourceRequest.current?.abort();
      clearInterval(timer);
      poll?.abort();
      unauthorized();
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      captureController.dispose();
      controller.current = null;
    };
  }, []);

  useEffect(() => {
    // The first control-store snapshot has no version; wait for real server state.
    if (controlState.streamVersion !== undefined) {
      controller.current?.synchronize({
        running: controlState.running,
        streamVersion: controlState.streamVersion,
      });
    }
  }, [controlState.running, controlState.streamVersion]);

  const serverCommand = async (command: "start" | "stop") => {
    if (sourceRequest.current || !state) return;
    const request = new AbortController();
    sourceRequest.current = request;
    sourceRevision.current++;
    setSourceBusy(true);
    setSourceError(null);
    const timeout = setTimeout(() => request.abort(), 5_000);
    try {
      await analysisRequest(
        `server/${command}`,
        command === "start"
          ? { audio: audio && state.speechReady, streamVersion: state.streamVersion }
          : {},
        { signal: request.signal },
      );
    } catch (error) {
      if (mounted.current)
        setSourceError(
          error instanceof Error && error.name !== "AbortError"
            ? error.message
            : "Сервер не подтвердил команду вовремя. Проверяю состояние анализа.",
        );
    } finally {
      clearTimeout(timeout);
      // A timed-out command may still have reached the server; refresh before another command.
      if (mounted.current) await refreshState.current?.();
      if (sourceRequest.current === request) sourceRequest.current = null;
      if (mounted.current) setSourceBusy(false);
    }
  };

  const knownControl = controlState.streamVersion !== undefined ? controlState : state;
  const running = knownControl?.running ?? false;
  const paused = knownControl?.paused ?? false;
  const matchingVersion =
    state &&
    (controlState.streamVersion === undefined ||
      controlState.streamVersion === state.streamVersion);
  const canStart =
    API_ENABLED &&
    !!getToken() &&
    (source === "server" || supported) &&
    state?.visionReady &&
    running &&
    matchingVersion &&
    !capture.starting &&
    !capture.capturing &&
    !state.active &&
    !state.server?.enabled &&
    !sourceBusy &&
    !pollError;
  const sourceLocked =
    sourceBusy ||
    capture.starting ||
    capture.capturing ||
    !!state?.active ||
    !!state?.server?.enabled;
  const status = pollError
    ? "Нет свежего состояния"
    : sourceBusy
      ? "Выполняю команду"
      : state?.server?.enabled && state.server.status === "waiting"
        ? "Ожидаю подключение бота"
        : state?.server?.enabled && state.server.status === "starting"
          ? "Запускаю захват на сервере"
          : state?.server?.enabled && state.server.status === "error"
            ? "Ошибка серверного захвата"
            : capture.starting
              ? "Выбор источника"
              : !state?.active
                ? "Анализ выключен"
                : state.fresh
                  ? "Свежий контекст"
                  : state.visual || state.transcript.length
                    ? "Контекст устарел"
                    : "Ожидаю контекст";
  const errors = [
    pollError,
    sourceError,
    source === "browser" ? capture.error : null,
    state?.server?.error ? `Сервер: ${state.server.error}` : null,
    state?.errors.vision ? `Кадры: ${state.errors.vision}` : null,
    state?.errors.speech ? `Речь: ${state.errors.speech}` : null,
  ].filter(Boolean);

  return (
    <Panel
      title="Анализ трансляции"
      className="order-1 h-[36rem] lg:order-none lg:h-auto"
      right={
        <span className="text-xs text-muted-foreground" role="status">
          {status}
        </span>
      }
    >
      <div className="space-y-3 p-3 text-xs">
        {!API_ENABLED ? (
          <p className="text-muted-foreground">
            В деморежиме захват недоступен. Подключи сервер через VITE_API_URL и войди в пульт,
            чтобы анализировать трансляцию.
          </p>
        ) : (
          <>
            <p className="text-muted-foreground">
              Кадры передаются в OpenRouter, звук — в OpenAI. Один общий контекст получают все
              ИИ-боты.
            </p>
            <fieldset className="flex flex-wrap gap-3" disabled={sourceLocked}>
              <legend className="mb-1 font-medium">Источник анализа</legend>
              <label className="flex items-center gap-1.5">
                <input
                  type="radio"
                  name="analysis-source"
                  value="browser"
                  checked={source === "browser"}
                  onChange={() => {
                    setSource("browser");
                    setSourceError(null);
                  }}
                />
                Вкладка
              </label>
              <label className="flex items-center gap-1.5">
                <input
                  type="radio"
                  name="analysis-source"
                  value="server"
                  checked={source === "server"}
                  onChange={() => {
                    setSource("server");
                    setSourceError(null);
                  }}
                />
                Сервер
              </label>
            </fieldset>
            <p className="text-muted-foreground">
              {source === "server"
                ? "Сервер получает кадры и доступный звук из браузера подключённого бота. Захват продолжится после закрытия пульта."
                : "Выбери вкладку со своей трансляцией. Передаётся только звук выбранной вкладки; микрофон не используется."}
              {sourceLocked && " Для смены источника сначала останови анализ."}
            </p>
            {state?.streamUrl && (
              <p className="break-words text-muted-foreground">Трансляция: {state.streamUrl}</p>
            )}
            {source === "browser" && !supported && (
              <p className="text-warning">
                Для выбора вкладки нужен браузер с поддержкой захвата экрана на HTTPS или localhost.
              </p>
            )}
            {!state && !pollError && (
              <p className="text-muted-foreground">Проверяю настройки анализа…</p>
            )}
            {state && !state.visionReady && (
              <p className="text-warning">
                На сервере не настроен анализ кадров. Добавь ключ и модель OpenRouter, затем
                перезапусти сервер.
              </p>
            )}
            {state && !state.speechReady && (
              <p className="text-muted-foreground">
                Распознавание речи не настроено. Для звука нужен ключ OpenAI на сервере.
              </p>
            )}
            {state && !state.aiReady && (
              <p className="text-warning">Генерация ответов ботов не настроена на сервере.</p>
            )}
            {!running && (
              <p className="text-muted-foreground">
                Сначала укажи ссылку и нажми «Запуск» в основном пульте.
              </p>
            )}
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={
                  state?.server?.enabled
                    ? state.server.audioRequested
                    : audio && !!state?.speechReady
                }
                onChange={(event) => setAudio(event.target.checked)}
                disabled={!state?.speechReady || sourceLocked}
              />
              {source === "server"
                ? "Распознавать речь из звука трансляции"
                : "Распознавать речь из звука вкладки"}
            </label>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="rounded bg-primary px-3 py-2 font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-40"
                disabled={!canStart}
                onClick={() => {
                  if (!canStart || !state) return;
                  if (source === "server") void serverCommand("start");
                  else
                    void controller.current?.start({
                      audio: audio && state.speechReady,
                      streamVersion: state.streamVersion,
                    });
                }}
              >
                {source === "server" ? "Запустить на сервере" : "Выбрать трансляцию"}
              </button>
              <button
                type="button"
                className="rounded border border-border px-3 py-2 disabled:cursor-not-allowed disabled:opacity-40"
                disabled={
                  sourceBusy || (!capture.starting && !capture.capturing && !state?.server?.enabled)
                }
                onClick={() => {
                  if (state?.server?.enabled) void serverCommand("stop");
                  else controller.current?.stop();
                }}
              >
                Остановить анализ
              </button>
            </div>
            {state?.active &&
              state.source !== "server" &&
              !capture.capturing &&
              !capture.starting && (
                <p className="text-muted-foreground">Анализ запущен из другого окна пульта.</p>
              )}
            {source === "browser" && (
              <p className="text-muted-foreground" role="status">
                {capture.notice}
              </p>
            )}
            {state?.server?.enabled && (
              <p className="text-muted-foreground" role="status">
                {state.server.status === "waiting"
                  ? "Сервер ждёт первого подключённого бота. Анализ начнётся автоматически."
                  : state.server.botId !== null
                    ? `Источник: браузер бота №${state.server.botId}.`
                    : "Сервер выбирает браузер для анализа."}
                {state.server.status === "capturing" &&
                state.server.audioRequested &&
                !state.server.audioAvailable
                  ? " Звук недоступен; сейчас анализируются только кадры."
                  : ""}
              </p>
            )}
            {source === "browser" && capture.droppedAudio > 0 && (
              <p className="text-warning">
                Пропущено аудиофрагментов из-за медленного анализа: {capture.droppedAudio}.
                Отправляется самый свежий доступный фрагмент.
              </p>
            )}
            {paused ? (
              <p className="text-warning">
                Менеджер на паузе. Анализ может продолжаться, автоматические ответы приостановлены.
              </p>
            ) : !autoOn ? (
              <p className="text-muted-foreground">
                Для ответов по контексту включи автоматическую группу в пульте.
              </p>
            ) : state?.waitingForContext ? (
              <p className="text-warning">ИИ-боты ждут свежего кадра или речи.</p>
            ) : null}
            <p className="text-muted-foreground">
              «Остановить анализ» завершает только захват. «Стоп всё» и смена ссылки также завершают
              захват; для новой трансляции запусти анализ заново.
            </p>
          </>
        )}
        <video
          ref={video}
          muted
          playsInline
          hidden={!capture.capturing}
          aria-label="Предпросмотр выбранной трансляции"
          className="max-h-48 w-full rounded bg-background"
        />
        {API_ENABLED && (
          <>
            <div className="rounded border border-border p-2">
              <strong>На экране{state?.busy.vision ? " · анализируется кадр…" : ""}</strong>
              <p
                className={`mt-1 whitespace-pre-wrap ${state?.visual && stale(state.visual.at) ? "text-muted-foreground" : ""}`}
              >
                {state?.visual?.text || "Кадры ещё не анализировались."}
              </p>
              {state?.visual && (
                <p className="mt-1 text-muted-foreground">
                  Кадр: {stamp(state.visual.at)}
                  {stale(state.visual.at) ? " · устарел" : ""}
                </p>
              )}
            </div>
            <div className="rounded border border-border p-2">
              <strong>Речь стримера{state?.busy.speech ? " · распознаётся…" : ""}</strong>
              <ul className="mt-1 max-h-40 space-y-2 overflow-auto" aria-label="Расшифровка речи">
                {state?.transcript.length ? (
                  state.transcript.map((line) => (
                    <li key={line.id} className={stale(line.at) ? "text-muted-foreground" : ""}>
                      <span className="text-muted-foreground">
                        {stamp(line.at)}
                        {stale(line.at) ? " · устарело" : ""} ·{" "}
                      </span>
                      {line.text}
                    </li>
                  ))
                ) : (
                  <li className="text-muted-foreground">
                    {state?.audioEnabled
                      ? "Ожидаю распознанную речь…"
                      : "Распознанной речи пока нет."}
                  </li>
                )}
              </ul>
            </div>
            {errors.length > 0 && (
              <p role="alert" className="whitespace-pre-wrap text-destructive">
                {errors.join("\n")}
              </p>
            )}
          </>
        )}
      </div>
    </Panel>
  );
}
