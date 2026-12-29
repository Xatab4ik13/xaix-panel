import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, API_ENABLED, ApiError, getToken, onUnauthorized, setToken, useSaveError } from "@/lib/api";
import { syncAll } from "@/lib/store";
import { startLive, stopLive, useLive } from "@/lib/live";
import { Btn } from "@/components/console";

type Phase = "checking" | "login" | "loading" | "ready" | "offline";

export function AuthGate({ children, playbackOnly = false }: { children: ReactNode; playbackOnly?: boolean }) {
  const [phase, setPhase] = useState<Phase>(API_ENABLED ? "checking" : "ready");
  const [error, setError] = useState<string | null>(null);
  const saveError = useSaveError();
  const live = useLive();

  const start = useCallback(async () => {
    setPhase("loading");
    try {
      if (playbackOnly) {
        // Only authenticate the moderator. Guest playback needs no chat data or live feed.
        await api("GET", "/auth/me");
      } else {
        await syncAll();
        await startLive();
      }
      setPhase("ready");
    }
    catch (e) {
      const err = e as ApiError;
      if (err.status === 401) { setPhase("login"); return; }
      setError(err.message); setPhase("offline");
    }
  }, [playbackOnly]);

  useEffect(() => {
    if (!API_ENABLED) return;
    const off = onUnauthorized(() => { stopLive(); setPhase("login"); });
    if (!getToken()) setPhase("login"); else void start();
    return () => {
      off();
      if (!playbackOnly) stopLive();
    };
  }, [playbackOnly, start]);

  if (phase === "ready") {
    return (
      <>
        {children}
        {!playbackOnly && !live && API_ENABLED && !saveError && (
          <div role="status" className="fixed bottom-[calc(4rem+env(safe-area-inset-bottom))] left-1/2 z-50 -translate-x-1/2 rounded-md border border-warning/50 bg-card px-4 py-2 text-sm text-warning shadow-lg md:bottom-4">
            Нет связи с сервером, переподключаюсь…
          </div>
        )}
        {saveError && (
          <div role="alert" className="fixed bottom-[calc(4rem+env(safe-area-inset-bottom))] left-1/2 z-50 -translate-x-1/2 rounded-md border border-destructive/50 bg-card px-4 py-2 text-sm text-destructive shadow-lg md:bottom-4">
            {saveError}
          </div>
        )}
      </>
    );
  }
  if (phase === "login") return <LoginScreen onDone={start} />;
  return (
    <div className="flex h-screen w-full items-center justify-center bg-background text-sm text-muted-foreground">
      {phase === "offline" ? (
        <div className="space-y-3 text-center">
          <p className="text-destructive">{error}</p>
          <Btn tone="primary" onClick={start}>Повторить</Btn>
        </div>
      ) : "Загрузка…"}
    </div>
  );
}

function LoginScreen({ onDone }: { onDone: () => void }) {
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const r = await api<{ token: string }>("POST", "/auth/login", { login, password });
      setToken(r.token);
      onDone();
    } catch (err) {
      setError((err as ApiError).message);
    } finally { setBusy(false); }
  };

  const input = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-ring";
  return (
    <div className="flex h-screen w-full items-center justify-center bg-background text-foreground">
      <form onSubmit={submit} className="w-full max-w-[360px] space-y-4 rounded-lg border border-border bg-card p-6">
        <h1 className="text-lg font-semibold">Вход в пульт</h1>
        <label className="block space-y-1.5">
          <span className="panel-title block">Логин</span>
          <input className={input} value={login} onChange={(e) => setLogin(e.target.value)} autoComplete="username" autoFocus />
        </label>
        <label className="block space-y-1.5">
          <span className="panel-title block">Пароль</span>
          <input className={input} type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        </label>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <button disabled={busy || !login || !password} className="h-10 w-full rounded-md bg-primary text-sm font-medium text-primary-foreground disabled:opacity-50">
          {busy ? "Вход…" : "Войти"}
        </button>
      </form>
    </div>
  );
}
