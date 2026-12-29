import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { LockKeyhole, Network, Pencil, Plus, Search } from "lucide-react";
import { ProxyForm, ProxyRefresh, ProxyStatus } from "@/components/proxy-editor";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useProxySettings } from "@/hooks/use-proxy-settings";
import { API_ENABLED } from "@/lib/api";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/proxies")({
  head: () => ({ meta: [{ title: "Прокси — пульт модератора" }] }),
  component: Proxies,
});

const filters = [
  ["all", "Все"],
  ["assigned", "С прокси"],
  ["free", "Без прокси"],
] as const;

function Proxies() {
  const manager = useProxySettings();
  const { settings, editorDisabled } = manager;
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [filter, setFilter] = useState<(typeof filters)[number][0]>("all");
  const [search, setSearch] = useState("");
  const items = settings?.items ?? [];
  const available = items.filter((item) => !item.server);
  const selected = items.find((item) => item.botId === selectedId);
  const query = search.trim().toLowerCase();
  const shown = items.filter((item) => {
    if (filter === "free" && item.server) return false;
    if (filter === "assigned" && !item.server) return false;
    return [item.name, `#${item.botId}`, item.server].some((text) =>
      text.toLowerCase().includes(query),
    );
  });

  const select = (id: number | null) => {
    if (manager.busy) return;
    manager.clearFeedback();
    setSelectedId(id);
  };

  return (
    <main className="flex min-h-full flex-col gap-3 p-3 md:h-full md:p-4">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-3">
          <h1 className="text-lg font-semibold">Прокси</h1>
          {settings && (
            <span className="text-sm text-muted-foreground">
              Назначено {items.length - available.length} из {items.length}
            </span>
          )}
        </div>
        {API_ENABLED && (
          <div className="flex items-center gap-2">
            <ProxyRefresh manager={manager} />
            <Button
              size="sm"
              disabled={editorDisabled || !available.length}
              onClick={() => select(available[0]?.botId ?? null)}
            >
              <Plus /> Добавить прокси
            </Button>
          </div>
        )}
      </header>
      {!selected && <ProxyStatus manager={manager} />}
      {settings && !items.length && (
        <div className="space-y-3 rounded-lg border border-dashed border-border p-6 text-center">
          <Network className="mx-auto size-6 text-muted-foreground" />
          <p>Чтобы назначить прокси, сначала добавь аккаунт.</p>
          <Button variant="secondary" asChild>
            <Link to="/accounts">Перейти к аккаунтам</Link>
          </Button>
        </div>
      )}
      {!!items.length && (
        <section
          className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-card"
          aria-label="Прокси аккаунтов"
        >
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-border p-3">
            <div className="flex gap-1 rounded-md bg-background p-1">
              {filters.map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={filter === key}
                  onClick={() => setFilter(key)}
                  className={cn(
                    "h-7 rounded-sm px-3 text-xs font-medium transition-colors",
                    filter === key
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute left-3 top-2.5 size-4 text-muted-foreground" />
              <Input
                type="search"
                aria-label="Поиск по аккаунту, ID или адресу"
                placeholder="Аккаунт, ID или адрес"
                className="bg-background pl-9"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
          </div>
          <div className="min-h-0 overflow-auto">
            <table className="w-full table-fixed text-left text-sm">
              <thead className="sticky top-0 bg-card text-xs text-muted-foreground">
                <tr className="border-b border-border">
                  <th scope="col" className="px-3 py-2 font-medium sm:w-[32%]">
                    Аккаунт
                  </th>
                  <th scope="col" className="hidden px-3 py-2 font-medium sm:table-cell">
                    HTTP-сервер
                  </th>
                  <th scope="col" className="hidden w-44 px-3 py-2 font-medium lg:table-cell">
                    Авторизация
                  </th>
                  <th scope="col" className="w-32">
                    <span className="sr-only">Действие</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((item) => (
                  <tr
                    key={item.botId}
                    className="border-b border-border/70 last:border-0 hover:bg-accent/40"
                  >
                    <th scope="row" className="px-3 py-3 font-medium">
                      <div className="flex items-baseline gap-2">
                        <span className="truncate" title={item.name}>
                          {item.name}
                        </span>
                        <span className="shrink-0 font-mono text-xs text-muted-foreground">
                          #{item.botId}
                        </span>
                      </div>
                      <span className="mt-1 block break-all text-xs font-normal text-muted-foreground sm:hidden">
                        {item.server || "Без прокси"}
                      </span>
                    </th>
                    <td className="hidden px-3 py-3 sm:table-cell">
                      {item.server ? (
                        <div className="flex items-center gap-2">
                          <Network className="size-4 shrink-0 text-primary" />
                          <span className="break-all font-mono text-xs">{item.server}</span>
                        </div>
                      ) : (
                        <span className="text-muted-foreground">Без прокси</span>
                      )}
                    </td>
                    <td className="hidden px-3 py-3 text-xs text-muted-foreground lg:table-cell">
                      {item.passwordConfigured ? (
                        <span className="flex items-center gap-1.5">
                          <LockKeyhole className="size-3.5" /> Логин и пароль
                        </span>
                      ) : item.username ? (
                        "Только логин"
                      ) : item.server ? (
                        "Без авторизации"
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="py-2 pr-3 text-right">
                      <Button
                        size="sm"
                        variant={item.server ? "ghost" : "secondary"}
                        disabled={editorDisabled}
                        onClick={() => select(item.botId)}
                      >
                        {item.server ? (
                          <>
                            <Pencil /> Изменить
                          </>
                        ) : (
                          <>
                            <Plus /> Добавить
                          </>
                        )}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!shown.length && (
              <p className="p-6 text-center text-sm text-muted-foreground">
                По заданным условиям аккаунтов нет.
              </p>
            )}
          </div>
        </section>
      )}
      {!!items.length && !available.length && (
        <p className="text-xs text-muted-foreground">
          У всех аккаунтов уже есть прокси. Для замены сервера нажми «Изменить».
        </p>
      )}
      {selected && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) select(null);
          }}
        >
          <DialogContent className="max-h-[92dvh] w-[calc(100%-1.5rem)] max-w-md overflow-y-auto rounded-lg bg-card p-5">
            <div className="space-y-2 pr-6">
              <DialogTitle>{selected.server ? "Изменить прокси" : "Добавить прокси"}</DialogTitle>
              <DialogDescription className="break-words">
                {selected.server
                  ? `Аккаунт ${selected.name} · ID ${selected.botId}`
                  : "Один HTTP-прокси на аккаунт."}
              </DialogDescription>
            </div>
            {!selected.server && (
              <label className="block space-y-1">
                <span className="panel-title">Аккаунт</span>
                <select
                  value={selected.botId}
                  disabled={manager.busy}
                  onChange={(event) => select(Number(event.target.value))}
                  className="h-9 w-full rounded-md border border-input bg-background px-2 text-sm outline-none focus:border-ring"
                >
                  {available.map((item) => (
                    <option key={item.botId} value={item.botId}>
                      {item.name} · ID {item.botId}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <ProxyStatus manager={manager} />
            <ProxyForm
              key={selected.botId}
              botId={selected.botId}
              manager={manager}
              onDone={() => setSelectedId(null)}
            />
          </DialogContent>
        </Dialog>
      )}
    </main>
  );
}
