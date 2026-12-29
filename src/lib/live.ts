import { useSyncExternalStore } from "react";
import { API_URL, API_ENABLED, CLIENT_ID, api, getToken } from "@/lib/api";
import { refreshSection, syncAll } from "@/lib/store";

export type LogKind = "conn" | "wave" | "msg" | "error" | "mod";
export type LogRow = { id: number; t: string; kind: LogKind; who: string; m: string };
export type ChatRow = { id: number; t: string; u: string; m: string; bot: boolean };

function mini<T>(initial: T) {
  let state = initial;
  const subs = new Set<() => void>();
  return {
    get: () => state,
    set: (v: T | ((s: T) => T)) => { state = typeof v === "function" ? (v as (s: T) => T)(state) : v; subs.forEach((f) => f()); },
    use: () => useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => state, () => initial),
  };
}

const logStore = mini<LogRow[]>([]);
const chatStore = mini<ChatRow[]>([]);
const liveStore = mini(false);
export type CodeWait = { id: number; name: string };
export type RuntimeState = { browsers: number; contexts: number; maxBrowsers: number; perBrowser: number; queued: number; joining: number; maxActive: number; online: number };
type Ctl = { running: boolean; paused: boolean; codes: CodeWait[]; runtime?: RuntimeState; streamVersion?: number; waitingForContext?: boolean };
const controlStore = mini<Ctl>({ running: false, paused: false, codes: [] });
const controlErr = mini<string | null>(null);

export const useControl = controlStore.use;
export const useControlError = controlErr.use;

export async function control(action: "start" | "pause" | "resume" | "stop") {
  controlErr.set(null);
  try {
    const r = await api<Ctl>("POST", `/control/${action}`);
    controlStore.set({ ...r, codes: r.codes ?? [] });
  } catch (e) {
    controlErr.set((e as Error).message);
  }
}

export async function sendCode(botId: number, code: string) {
  controlErr.set(null);
  try { const r = await api<Ctl>("POST", "/control/code", { botId, code }); controlStore.set({ ...r, codes: r.codes ?? [] }); return true; }
  catch (e) { controlErr.set((e as Error).message); return false; }
}

export async function sendWave(subId: number, size: "small" | "std" | "big") {
  controlErr.set(null);
  try { await api("POST", "/control/wave", { subId, size }); }
  catch (e) { controlErr.set((e as Error).message); }
}

export const useLogRows = logStore.use;
export const useChatRows = chatStore.use;
export const useLive = liveStore.use;

const MAX_LOG = 2000;
const MAX_CHAT = 300;
let source: EventSource | null = null;
let everOpened = false;

async function loadFeeds() {
  const [log, chat, ctl] = await Promise.all([
    api<LogRow[]>("GET", "/data/log?limit=500"), api<ChatRow[]>("GET", "/data/chat"),
    api<Ctl>("GET", "/control/state"),
  ]);
  controlStore.set({ ...ctl, codes: ctl.codes ?? [] });
  logStore.set(log);
  chatStore.set(chat);
}

export async function startLive() {
  if (!API_ENABLED || source) return;
  await loadFeeds();
  const token = getToken();
  if (!token) return;
  const es = new EventSource(`${API_URL}/live?token=${encodeURIComponent(token)}`);
  source = es;
  es.onopen = () => {
    liveStore.set(true);
    if (everOpened) void Promise.all([syncAll(), loadFeeds()]).catch(() => undefined);
    everOpened = true;
  };
  es.onerror = () => liveStore.set(false);
  es.onmessage = (ev) => {
    const e = JSON.parse(ev.data as string) as
      | { type: "changed"; section: string; origin?: string }
      | { type: "log"; entry: LogRow }
      | { type: "chat"; message: ChatRow }
      | { type: "scene"; text: string }
      | ({ type: "control" } & Ctl);
    if (e.type === "changed") { if (e.origin !== CLIENT_ID) void refreshSection(e.section).catch(() => undefined); }
    else if (e.type === "log") logStore.set((l) => (l.some((x) => x.id === e.entry.id) ? l : [e.entry, ...l].slice(0, MAX_LOG)));
    else if (e.type === "control") controlStore.set({ running: e.running, paused: e.paused, codes: e.codes ?? [], ...(e.runtime ? { runtime: e.runtime } : {}), ...(e.streamVersion !== undefined ? { streamVersion: e.streamVersion } : {}), ...(e.waitingForContext !== undefined ? { waitingForContext: e.waitingForContext } : {}) });
    else if (e.type === "chat") chatStore.set((c) => (c.some((x) => x.id === e.message.id) ? c : [...c, e.message].slice(-MAX_CHAT)));
  };
}

export function stopLive() {
  source?.close(); source = null; everOpened = false; liveStore.set(false);
}
