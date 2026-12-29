import { useSyncExternalStore } from "react";
import { api, API_ENABLED, ApiError, setSaveError } from "@/lib/api";

type Remote = {
  path: string;
  kind: "list" | "setting";
  reload?: boolean;
};

const pulls: Array<() => Promise<void>> = [];
const refreshers = new Map<string, () => Promise<void>>();

export async function refreshSection(section: string) {
  await refreshers.get(section)?.();
}

export async function syncAll() {
  await Promise.all(pulls.map((p) => p()));
}

export function createStore<T>(key: string, initial: T, remoteOpt?: Remote) {
  const remote = API_ENABLED ? remoteOpt : undefined;
  let state = initial;
  let loaded = false;
  let ready = false;
  const subs = new Set<() => void>();
  const notify = () => subs.forEach((f) => f());

  const load = () => {
    if (loaded || typeof window === "undefined") return;
    loaded = true;
    try { const s = localStorage.getItem(key); if (s) state = JSON.parse(s); } catch { return; }
  };

  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let chain: Promise<void> = Promise.resolve();

  const push = () => {
    if (!remote) return;
    dirty = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
      chain = chain.then(async () => {
        if (!dirty) return;
        dirty = false;
        try {
          await api("PUT", remote.path, remote.kind === "setting" ? { value: state } : state);
          setSaveError(null);
          if (remote.reload && !dirty) { state = await read(); notify(); }
        } catch (e) {
          const err = e as ApiError;
          setSaveError(err.status === 0 ? "Нет связи с сервером — изменения пока не сохранены" : `Сервер не принял изменения: ${err.message}`);
          if (err.status === 0 || err.status >= 500) { dirty = true; timer = setTimeout(push, 5000); }
        }
      });
    }, 400);
  };

  async function read(): Promise<T> {
    if (!remote) return state;
    try {
      const r = await api<T | { value: T }>("GET", remote.path);
      return remote.kind === "setting" ? (r as { value: T }).value : (r as T);
    } catch (e) {
      if (remote.kind === "setting" && (e as ApiError).status === 404) return null as T;
      throw e;
    }
  }

  const isEmpty = (v: T) => (remote?.kind === "list" ? Array.isArray(v) && v.length === 0 : v == null);

  const refresh = async () => {
    if (!remote || dirty) return;
    state = await read();
    if (remote.kind === "setting" && state == null) state = initial;
    loaded = true;
    ready = true;
    notify();
  };

  if (remote) {
    refreshers.set(remote.path.replace(/^\/data\//, ""), refresh);
    pulls.push(async () => {
      const data = await read();
      const flag = `${key}.synced`;
      if (isEmpty(data) && !localStorage.getItem(flag)) {
        load();
        await api("PUT", remote.path, remote.kind === "setting" ? { value: state } : state);
        if (remote.reload) state = await read();
      } else if (!isEmpty(data)) {
        state = data;
      } else {
        state = remote.kind === "list" ? ([] as unknown as T) : initial;
      }
      localStorage.setItem(flag, "1");
      localStorage.removeItem(key);
      loaded = true;
      ready = true;
      notify();
    });
  }

  const set = (next: T | ((s: T) => T)) => {
    load();
    state = typeof next === "function" ? (next as (s: T) => T)(state) : next;
    if (remote) { if (ready) push(); }
    else { try { localStorage.setItem(key, JSON.stringify(state)); } catch (error) { console.error(error); } }
    notify();
  };

  // A lazy route can register its store after AuthGate has already run syncAll.
  // Read the server on first use without writing preview data to an empty list.
  const pending = remote?.kind === "list" ? ([] as unknown as T) : initial;
  const subscribe = (f: () => void) => {
    subs.add(f);
    if (!loaded && remote) {
      loaded = true;
      void refresh().catch((error) => {
        loaded = false;
        setSaveError(error instanceof Error ? error.message : "Не удалось загрузить данные");
      });
    } else if (!loaded) {
      load();
      f();
    }
    return () => { subs.delete(f); };
  };
  const use = (): T => useSyncExternalStore(
    subscribe,
    () => remote && !ready ? pending : state,
    () => pending,
  );
  return [use, set] as const;
}
