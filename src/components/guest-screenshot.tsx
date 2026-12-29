import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, LoaderCircle, RefreshCw, ZoomIn, ZoomOut } from "lucide-react";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

const stages = { entry: "При входе", error: "При ошибке", manual: "По запросу" };
type ScreenshotMeta = { botId: number; capturedAt: string; kind: keyof typeof stages };
type Screenshot = ScreenshotMeta & { jpegBase64: string };
export type GuestScreenshots = { runId: string | null; items: ScreenshotMeta[] };

type GuestShotProps = {
  botId: number;
  runId: string | null;
  meta: ScreenshotMeta | undefined;
  reason: string | undefined;
  canCapture: boolean;
};

export function GuestScreenshot(props: GuestShotProps) {
  const { botId, runId, meta, canCapture } = props;
  const [open, setOpen] = useState(false);
  const title = `Скриншот гостя №${botId}`;
  const available = !!runId && (!!meta || canCapture);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="w-8 px-0 text-primary lg:w-auto lg:px-2"
          aria-label={title}
          title={available ? title : "Снимок недоступен"}
          disabled={!available}
        >
          <Camera />
          <span className="hidden lg:inline">Скриншот</span>
        </Button>
      </DialogTrigger>
      {open && runId && <ScreenshotDialog {...props} runId={runId} />}
    </Dialog>
  );
}

function ScreenshotDialog({
  botId,
  runId,
  meta,
  reason,
  canCapture,
}: GuestShotProps & { runId: string }) {
  const [frame, setFrame] = useState<Screenshot | null>(null);
  const [pending, setPending] = useState<"GET" | "POST" | null>(null);
  const [error, setError] = useState("");
  const [zoom, setZoom] = useState(false);
  const request = useRef<AbortController | null>(null);
  const load = useCallback(
    async (method: "GET" | "POST") => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      const timer = setTimeout(() => controller.abort(), 12_000);
      setPending(method);
      setError("");
      try {
        const result = await api<Screenshot>(
          method,
          `/playback/screenshots/${encodeURIComponent(runId)}/${botId}`,
          method === "POST" ? {} : undefined,
          { signal: controller.signal },
        );
        if (request.current !== controller) return;
        if (
          controller.signal.aborted ||
          result?.botId !== botId ||
          !result.jpegBase64 ||
          !Object.hasOwn(stages, result.kind) ||
          !Number.isFinite(Date.parse(result.capturedAt))
        ) {
          throw new Error("Некорректный снимок");
        }
        setFrame(result);
      } catch {
        if (request.current === controller) {
          setError(
            method === "POST" ? "Не удалось обновить снимок." : "Не удалось загрузить снимок.",
          );
        }
      } finally {
        clearTimeout(timer);
        if (request.current === controller) {
          request.current = null;
          setPending(null);
        }
      }
    },
    [botId, runId],
  );

  useEffect(
    () => () => {
      request.current?.abort();
      request.current = null;
    },
    [],
  );

  // Polls contain metadata only. Fetch a replacement only if this open preview is behind.
  const taking = pending === "POST";
  const capturedAt = meta?.capturedAt;
  const displayedAt = frame?.capturedAt;
  useEffect(() => {
    if (!capturedAt || taking || (displayedAt && Date.parse(displayedAt) >= Date.parse(capturedAt)))
      return;
    void load("GET");
  }, [capturedAt, displayedAt, taking, load]);

  const zoomLabel = zoom ? "Уменьшить снимок" : "Увеличить снимок";
  return (
    <DialogContent className="max-h-[94dvh] w-[calc(100%-1.25rem)] max-w-4xl grid-cols-[minmax(0,1fr)] gap-3 overflow-y-auto rounded-xl bg-card p-4 sm:p-5">
      <div className="space-y-1.5 pr-7">
        <DialogTitle>Скриншот гостя №{botId}</DialogTitle>
        <DialogDescription className="text-xs" aria-live="polite">
          {frame ? (
            <>
              {stages[frame.kind]} ·{" "}
              <time dateTime={frame.capturedAt}>
                {new Date(frame.capturedAt).toLocaleString("ru-RU")}
              </time>
            </>
          ) : pending ? (
            "Загружаю снимок…"
          ) : (
            "Сохранённого снимка пока нет."
          )}
        </DialogDescription>
      </div>
      {reason && <p className="break-words text-sm text-destructive">{reason}</p>}
      {frame && (
        <div className="max-h-[57dvh] overflow-auto rounded-lg border border-border bg-black">
          <button
            type="button"
            aria-label={zoomLabel}
            title={zoomLabel}
            className={
              zoom ? "block w-[175%] min-w-max cursor-zoom-out" : "block w-full cursor-zoom-in"
            }
            onClick={() => setZoom(!zoom)}
          >
            <img
              alt={`Страница гостя №${botId}`}
              src={`data:image/jpeg;base64,${frame.jpegBase64}`}
              className={zoom ? "w-full max-w-none" : "max-h-[57dvh] w-full object-contain"}
            />
          </button>
        </div>
      )}
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
          {error}
          {meta && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={!!pending}
              onClick={() => void load("GET")}
            >
              Повторить загрузку
            </Button>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {frame && (
          <Button type="button" size="sm" variant="secondary" onClick={() => setZoom(!zoom)}>
            {zoom ? <ZoomOut /> : <ZoomIn />}
            {zoom ? "Вписать в окно" : "Увеличить"}
          </Button>
        )}
        {canCapture && (
          <Button
            type="button"
            size="sm"
            disabled={!!pending}
            className="ml-auto"
            onClick={() => void load("POST")}
          >
            {taking ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
            Обновить снимок
          </Button>
        )}
      </div>
    </DialogContent>
  );
}
