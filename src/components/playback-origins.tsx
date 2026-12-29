import { useState, type FormEvent } from "react";
import { Globe2, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";

type PlaybackOriginsProps = {
  origins: string[];
  version: number;
  editable: boolean;
  cluster: boolean;
  busy: boolean;
  locked: boolean;
  onChange: (method: "PUT" | "DELETE", origin: string) => Promise<boolean>;
};

function siteOrigin(input: string) {
  const value = input.trim();
  const address = /^https?:\/\//i.test(value) ? value : "https://" + value;
  // Check the raw address first. URL would silently normalize paths such as /a/..
  if (!/^https?:\/\/(?:\[[\da-f:.]+\]|[^\s:/\\@?#*%]+)(?::\d+)?\/?$/i.test(address)) return null;
  try {
    const url = new URL(address);
    if (url.port === "0" || url.hostname.includes("*")) return null;
    if (url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function PlaybackOrigins({
  origins,
  version,
  editable,
  cluster,
  busy,
  locked,
  onChange,
}: PlaybackOriginsProps) {
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  const disabled = busy || locked;

  const save = async (method: "PUT" | "DELETE", origin: string) => {
    if (disabled || !editable) return;
    setError("");
    try {
      if ((await onChange(method, origin)) && method === "PUT") setAddress("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Не удалось изменить список площадок.");
    }
  };
  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const origin = siteOrigin(address);
    if (!origin) {
      setError(
        "Укажи домен или HTTPS-адрес без пути, параметров и логина. HTTP доступен только локально.",
      );
    } else if (origins.includes(origin)) {
      setError("Эта площадка уже есть в списке.");
    } else {
      void save("PUT", origin);
    }
  };

  return (
    <section aria-label="Разрешённые площадки" className="space-y-3">
      <h2 className="flex items-center gap-2 font-semibold">
        <Globe2 className="size-4 text-primary" /> Разрешённые площадки
      </h2>
      {origins.length === 0 ? (
        <p className="text-muted-foreground">
          {editable
            ? "Добавь площадку, чтобы указать ссылку на трансляцию и начать просмотр."
            : "Для гостевого просмотра пока нет разрешённых площадок."}
        </p>
      ) : (
        <ul aria-live="polite" className="flex max-h-36 flex-wrap gap-2 overflow-y-auto">
          {origins.map((origin) => (
            <li
              key={version + ":" + origin}
              className="flex min-w-0 max-w-full items-center rounded-md border border-border bg-background pl-2.5 text-xs"
            >
              <span className="min-w-0 break-all py-1.5 pr-2 font-mono">{origin}</span>
              {editable && (
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-8 shrink-0 text-muted-foreground hover:text-destructive"
                      aria-label={"Удалить " + origin}
                      title="Удалить площадку"
                      disabled={disabled}
                    >
                      <X />
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent className="w-[calc(100%-1.5rem)] max-w-md rounded-lg bg-card p-5">
                    <AlertDialogTitle>Удалить площадку?</AlertDialogTitle>
                    <AlertDialogDescription>
                      Для <span className="break-all font-mono text-foreground">{origin}</span>{" "}
                      гостевой просмотр станет недоступен.
                      {origins.length === 1 &&
                        " Чтобы запустить плееры, потребуется добавить площадку."}
                    </AlertDialogDescription>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Отмена</AlertDialogCancel>
                      <AlertDialogAction
                        disabled={disabled}
                        className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                        onClick={() => void save("DELETE", origin)}
                      >
                        Удалить
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              )}
            </li>
          ))}
        </ul>
      )}
      {editable && (
        <form
          className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-3"
          onSubmit={add}
          noValidate
        >
          <Input
            type="text"
            aria-label="Адрес площадки"
            inputMode="url"
            maxLength={2048}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            disabled={disabled}
            className="bg-background"
            placeholder="example.com или https://example.com"
            value={address}
            onChange={(event) => {
              setAddress(event.target.value);
              setError("");
            }}
          />
          <Button type="submit" variant="secondary" disabled={disabled}>
            <Plus /> Добавить площадку
          </Button>
        </form>
      )}
      <p className="text-xs leading-relaxed text-muted-foreground">
        {!editable
          ? "Список площадок меняет владелец пульта."
          : busy
            ? "Сохраняю список площадок…"
            : locked
              ? "Изменить список можно после остановки просмотра."
              : "Добавляй только свои площадки или те, которые тебе разрешили проверять."}
        {cluster && " Каждый сервер кластера отдельно проверяет свой список разрешённых площадок."}
      </p>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
