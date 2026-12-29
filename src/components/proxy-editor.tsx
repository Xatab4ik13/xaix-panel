import { useState, type FormEvent } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useProxySettings, type ProxyManager } from "@/hooks/use-proxy-settings";
import { API_ENABLED } from "@/lib/api";

export function ProxyRefresh({ manager }: { manager: ProxyManager }) {
  return (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      disabled={manager.busy || manager.loading}
      onClick={manager.refresh}
    >
      <RefreshCw className={manager.loading ? "animate-spin" : ""} />
      Обновить
    </Button>
  );
}

export function ProxyStatus({ manager }: { manager: ProxyManager }) {
  const { settings, error, notice, loading, needsImport, disabled } = manager;
  if (!API_ENABLED) {
    return (
      <p className="text-sm text-muted-foreground">
        Управление прокси доступно после подключения панели к серверу. В режиме предпросмотра
        реквизиты не сохраняются.
      </p>
    );
  }
  return (
    <>
      {loading && (
        <p className="text-sm text-muted-foreground" role="status">
          Загружаю назначения…
        </p>
      )}
      {settings?.running && (
        <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          Для изменения прокси нажми «Стоп всё» на пульте, затем «Обновить» здесь.
        </p>
      )}
      {needsImport && (
        <div className="space-y-2 rounded-md border border-border bg-card p-3">
          <p className="text-sm">
            Перед редактированием импортируй назначения из файла сервера. Это сохранит прокси и
            пароли остальных аккаунтов.
          </p>
          <Button
            type="button"
            disabled={disabled}
            variant="secondary"
            onClick={() => void manager.importFile()}
          >
            Импортировать назначения из файла
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm text-success">
          {notice}
        </p>
      )}
    </>
  );
}

function proxyOrigin(value: string) {
  const address = value.trim();
  // Also accept host:port. Credentials must stay out of the address field.
  const url = /^http:\/\//i.test(address) ? address : "http://" + address;
  if (!/^http:\/\/(?:\[[\da-f:.]+\]|[^\s:/\\@?#]+)(?::\d+)?\/?$/i.test(url)) return null;
  if (url !== address && !/:\d+\/?$/.test(address)) return null;
  try {
    const parsed = new URL(url);
    return parsed.port !== "0" && parsed.origin.length <= 1024 ? parsed.origin : null;
  } catch {
    return null;
  }
}

type FormProps = {
  botId: number;
  manager: Pick<
    ProxyManager,
    "settings" | "editorDisabled" | "busy" | "clearFeedback" | "save" | "remove"
  >;
  onDone?: () => void;
  requirePasswordOnChange?: boolean;
};

export function ProxyForm({ botId, manager, onDone, requirePasswordOnChange }: FormProps) {
  const { settings, editorDisabled, busy } = manager;
  const assignment = settings?.items.find((item) => item.botId === botId);
  const [server, setServer] = useState(assignment?.server ?? "");
  const [username, setUsername] = useState(assignment?.username ?? "");
  const [password, setPassword] = useState("");
  const [clearPassword, setClearPassword] = useState(false);
  const [validation, setValidation] = useState("");
  const credentialsChanged =
    requirePasswordOnChange &&
    assignment?.passwordConfigured &&
    (proxyOrigin(server) !== assignment.server || username.trim() !== assignment.username);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (editorDisabled) return;
    manager.clearFeedback();
    const address = proxyOrigin(server);
    if (!address) {
      setValidation(
        "Укажи HTTP-адрес в формате хост:порт или http://хост:порт без пути и реквизитов.",
      );
      return;
    }
    if (!username.trim() && password) {
      setValidation("Укажи логин прокси или оставь пароль пустым.");
      return;
    }
    if (!username.trim() && assignment?.passwordConfigured && !clearPassword) {
      setValidation("Чтобы убрать логин, отметь «Удалить сохранённый пароль».");
      return;
    }
    if (credentialsChanged && !clearPassword && !password) {
      setValidation("Введи новый пароль или отметь «Удалить сохранённый пароль».");
      return;
    }
    setValidation("");
    const saved = await manager.save(botId, {
      server: address,
      username: username.trim(),
      ...(clearPassword ? { password: "" } : password ? { password } : {}),
    });
    if (saved) onDone?.();
  };

  const remove = async () => {
    setValidation("");
    if (await manager.remove(botId)) onDone?.();
  };

  return (
    <form onSubmit={save} className="space-y-3">
      <label className="block space-y-1">
        <span className="panel-title">HTTP-адрес прокси</span>
        <Input
          type="text"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="proxy.example.com:3128"
          required
          maxLength={1024}
          disabled={editorDisabled}
          value={server}
          onChange={(event) => setServer(event.target.value)}
          className="bg-background font-mono"
        />
      </label>
      <label className="block space-y-1">
        <span className="panel-title">Логин прокси</span>
        <Input
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={256}
          disabled={editorDisabled}
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          className="bg-background"
        />
      </label>
      <label className="block space-y-1">
        <span className="panel-title">Новый пароль прокси</span>
        <Input
          type="password"
          autoComplete="new-password"
          maxLength={1024}
          disabled={editorDisabled || clearPassword}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          className="bg-background"
        />
      </label>
      <p className="text-xs text-muted-foreground">
        {credentialsChanged
          ? "При смене адреса или логина сохранённый пароль нужно заменить или удалить."
          : assignment?.passwordConfigured
            ? "Пароль уже сохранён. Оставь поле пустым, чтобы его не менять."
            : "Если прокси работает без авторизации, оставь логин и пароль пустыми."}
      </p>
      {assignment?.passwordConfigured && (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={clearPassword}
            disabled={editorDisabled}
            onChange={(event) => {
              setClearPassword(event.target.checked);
              setPassword("");
            }}
          />
          Удалить сохранённый пароль
        </label>
      )}
      {validation && (
        <p role="alert" className="text-sm text-destructive">
          {validation}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <Button type="submit" disabled={editorDisabled}>
          {busy ? "Сохраняю…" : "Сохранить прокси"}
        </Button>
        {(assignment?.server || !onDone) && (
          <Button
            type="button"
            variant="secondary"
            disabled={editorDisabled || !assignment?.server}
            className="text-destructive"
            onClick={remove}
          >
            Удалить назначение
          </Button>
        )}
      </div>
    </form>
  );
}

export function ProxyEditor({ botId }: { botId: number }) {
  const manager = useProxySettings();
  const { settings, loading } = manager;
  const assignment = settings?.items.find((item) => item.botId === botId);
  return (
    <section className="space-y-3 border-t border-border pt-4" aria-label="Прокси">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Прокси · ID {botId}</h3>
        {API_ENABLED && <ProxyRefresh manager={manager} />}
      </div>
      {settings && (
        <p className="text-xs text-muted-foreground">
          {assignment?.server ? "Прокси назначен" : "Прокси не назначен"} ·{" "}
          {settings.source === "database" ? "сохранено на сервере" : "настройки из файла сервера"}
        </p>
      )}
      <ProxyStatus manager={manager} />
      {settings && !loading && <ProxyForm key={botId} botId={botId} manager={manager} />}
    </section>
  );
}
