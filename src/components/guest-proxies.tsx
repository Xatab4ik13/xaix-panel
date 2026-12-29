import { useState } from "react";
import { ListChecks, Network, Pencil, Plus } from "lucide-react";
import { ProxyForm } from "@/components/proxy-editor";
import { GuestScreenshot, type GuestScreenshots } from "@/components/guest-screenshot";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import type { GuestProxyManager } from "@/hooks/use-proxy-settings";

const states = {
  queued: ["В очереди", "text-muted-foreground"],
  opening: ["Подключается", "text-sky-400"],
  waiting: ["Ждёт видео", "text-warning"],
  playing: ["Воспроизводит", "text-success"],
  failed: ["Ошибка", "text-destructive"],
  stopped: ["Остановлен", "text-muted-foreground"],
} as const;

export type GuestObservation = {
  botId: number;
  status: keyof typeof states;
  reason?: string;
};

type GuestProps = {
  manager: GuestProxyManager;
  locked: boolean;
  active: boolean;
  stale: boolean;
  guests: GuestObservation[] | undefined;
  screenshots: GuestScreenshots | undefined;
  maxSessions: number;
  onSelectAll: () => void;
};

export function GuestProxies({
  manager,
  locked,
  active,
  stale,
  guests,
  screenshots,
  maxSessions,
  onSelectAll,
}: GuestProps) {
  const {
    settings,
    slots,
    bySlot,
    unassigned,
    busy,
    error,
    notice,
    editorDisabled,
    total,
    allAssigned,
  } = manager;
  const [editing, setEditing] = useState<{ slot: number; version: number } | null>(null);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const observed = new Map(guests?.map((guest) => [guest.botId, guest]));
  const shots = new Map(screenshots?.items.map((item) => [item.botId, item]));
  // Keep every saved assignment visible even when only one player is selected.
  const last = Math.min(maxSessions, Math.max(slots.length, ...bySlot.keys(), ...observed.keys()));
  const rows = Array.from({ length: last }, (_, i) => i + 1);
  const failed = stale ? [] : rows.filter((id) => observed.get(id)?.status === "failed");
  const filtering = errorsOnly && failed.length > 0;
  const firstMissing = unassigned[0];
  const gap = rows.find((id) => !bySlot.has(id));
  const useProxies = settings?.enabled;
  const selectedAll = slots.length === total && useProxies && allAssigned;
  const close = () => {
    if (busy) return;
    if (settings) manager.clearFeedback();
    setEditing(null);
  };

  return (
    <section aria-label="Прокси для гостей" className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 font-semibold">
          <Network className="size-4 text-primary" /> Прокси для гостей
          {settings && (
            <span className="rounded-md bg-secondary px-2 py-0.5 text-xs tabular-nums">
              {total}
            </span>
          )}
        </h2>
        {settings && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {failed.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant={filtering ? "secondary" : "outline"}
                aria-pressed={filtering}
                onClick={() => setErrorsOnly(!filtering)}
              >
                {filtering ? "Показать всех" : `Только ошибки (${failed.length})`}
              </Button>
            )}
            {!active && total > 1 && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={onSelectAll}
                disabled={editorDisabled || selectedAll || !allAssigned || total > maxSessions}
              >
                <ListChecks />
                {selectedAll ? `Выбраны все ${total}` : `Выбрать все ${total}`}
              </Button>
            )}
            {((useProxies && settings.canDisable) || (!useProxies && total > 0)) && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={editorDisabled}
                onClick={() => void manager.toggle(!useProxies)}
              >
                {useProxies ? "Подключаться напрямую" : "Включить прокси"}
              </Button>
            )}
          </div>
        )}
      </div>
      {manager.loading && (
        <p role="status" className="text-xs text-muted-foreground">
          Загружаю назначения…
        </p>
      )}
      {settings && (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            <span className={useProxies ? "text-success" : total ? "text-warning" : ""}>
              {useProxies ? "Через прокси" : total ? "Напрямую · прокси выключены" : "Напрямую"}
            </span>
            {slots.length > 0 && (
              <span>
                Назначено {slots.length - unassigned.length} из {slots.length}
              </span>
            )}
            {active && !stale && guests && (
              <span>
                Воспроизводят {guests.filter((guest) => guest.status === "playing").length} из{" "}
                {slots.length}
              </span>
            )}
          </div>
          {stale ? (
            <p className="text-xs text-warning">Нет свежих данных о гостях.</p>
          ) : !active && guests?.length ? (
            <p className="text-xs text-muted-foreground">
              В таблице показан результат последнего запуска по номерам гостей.
            </p>
          ) : null}
          {!locked && ((useProxies && firstMissing) || (!allAssigned && total > 1 && gap)) ? (
            <p className="text-xs text-warning">
              Для гостя №{(useProxies && firstMissing) || gap} не назначен прокси.
            </p>
          ) : total > maxSessions ? (
            <p className="text-xs text-warning">Лимит плееров на сервере — {maxSessions}.</p>
          ) : !locked && !useProxies && total > 1 ? (
            <p className="text-xs text-muted-foreground">
              «Выбрать все {total}» включит прокси и подставит количество плееров без запуска.
            </p>
          ) : null}
        </>
      )}
      {notice && !active && (
        <p role="status" className="text-xs text-success">
          {notice}
        </p>
      )}
      {error && !editing && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="text-destructive">
            {error}
          </p>
          <Button type="button" size="sm" variant="secondary" onClick={manager.refresh}>
            Обновить прокси
          </Button>
        </div>
      )}
      {settings && last > 0 && (
        <div className="max-h-[45rem] overflow-y-auto rounded-lg border border-border">
          <table aria-label="Гости и прокси" className="w-full table-fixed text-left text-xs">
            <thead className="sticky top-0 z-10 bg-secondary text-muted-foreground">
              <tr>
                <th className="w-12 px-2 py-2 font-medium sm:w-28 sm:px-3" scope="col">
                  Гость
                </th>
                <th className="px-1 py-2 font-medium sm:px-3" scope="col">
                  HTTP-прокси
                </th>
                <th className="w-[37%] px-1 py-2 font-medium sm:px-3" scope="col">
                  Состояние
                </th>
                <th
                  className={screenshots ? "w-9 sm:w-[4.75rem] lg:w-36" : "w-9 sm:w-12"}
                  scope="col"
                >
                  <span className="sr-only">Действия</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {(filtering ? failed : rows).map((id) => {
                const assignment = bySlot.get(id);
                const address = assignment?.server.replace(/^http:\/\//i, "") ?? "";
                const portIndex = address.search(/:\d+$/);
                const guest = observed.get(id);
                const selected = id <= slots.length;
                const [label, tone] =
                  stale || (active && selected && !guest)
                    ? ["Нет данных", "text-muted-foreground"]
                    : guest && states[guest.status]
                      ? states[guest.status]
                      : !selected
                        ? ["Не выбран", "text-muted-foreground"]
                        : useProxies && !assignment
                          ? ["Нет прокси", "text-warning"]
                          : ["Выбран", "text-foreground"];
                const editLabel = assignment
                  ? `Изменить прокси гостя №${id}`
                  : `Добавить прокси гостю №${id}`;
                return (
                  <tr key={id} className="hover:bg-secondary/40">
                    <th scope="row" className="px-2 py-1 font-medium tabular-nums sm:px-3">
                      <span className="sr-only sm:not-sr-only">Гость </span>№{id}
                    </th>
                    <td className="break-all px-1 py-1 font-mono text-[11px] sm:px-3 sm:text-xs">
                      {assignment ? (
                        <span className={useProxies && selected ? "" : "text-muted-foreground"}>
                          {portIndex < 0 ? (
                            address
                          ) : (
                            <>
                              {address.slice(0, portIndex)}
                              <wbr />
                              <span className="whitespace-nowrap">{address.slice(portIndex)}</span>
                            </>
                          )}
                        </span>
                      ) : (
                        <span className="font-sans text-muted-foreground">Не назначен</span>
                      )}
                    </td>
                    <td className="px-1 py-1 sm:px-3">
                      <span className={`inline-flex items-center gap-1.5 break-words ${tone}`}>
                        <span className="hidden size-1.5 shrink-0 rounded-full bg-current sm:inline-block" />
                        {label}
                      </span>
                      {!stale && guest?.status === "failed" && guest.reason && (
                        <span className="block break-words text-muted-foreground">
                          {guest.reason}
                        </span>
                      )}
                    </td>
                    <td>
                      <div className="flex flex-col items-center justify-end sm:flex-row sm:pr-2">
                        {screenshots && (
                          <GuestScreenshot
                            key={screenshots.runId}
                            botId={id}
                            runId={screenshots.runId}
                            meta={shots.get(id)}
                            canCapture={
                              active &&
                              !stale &&
                              (guest?.status === "waiting" || guest?.status === "playing")
                            }
                            reason={guest?.reason}
                          />
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-8 text-muted-foreground"
                          disabled={editorDisabled}
                          title={editLabel}
                          aria-label={editLabel}
                          onClick={() => {
                            manager.clearFeedback();
                            setEditing({ slot: id, version: settings.version });
                          }}
                        >
                          {assignment ? <Pencil /> : <Plus />}
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {editing && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) close();
          }}
        >
          <DialogContent className="max-h-[92dvh] w-[calc(100%-1.5rem)] max-w-md overflow-y-auto rounded-lg bg-card p-5">
            <div className="space-y-2 pr-6">
              <DialogTitle>Гость №{editing.slot} · HTTP-прокси</DialogTitle>
              <DialogDescription>
                {settings?.source === "file"
                  ? "При сохранении сервер перенесёт все назначения из файла в базу данных."
                  : "Назначение сохраняется за номером гостевого плеера."}
              </DialogDescription>
            </div>
            {editing.version !== settings?.version || editing.slot > maxSessions ? (
              <p role="alert">Настройки изменились. Закрой окно и выбери гостя заново.</p>
            ) : (
              <>
                {error && (
                  <p role="alert" className="text-destructive">
                    {error}
                  </p>
                )}
                {locked && (
                  <p role="status" className="text-warning">
                    Дождись остановки просмотра.
                  </p>
                )}
                <ProxyForm
                  botId={editing.slot}
                  manager={manager}
                  requirePasswordOnChange
                  onDone={() => setEditing(null)}
                />
              </>
            )}
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
