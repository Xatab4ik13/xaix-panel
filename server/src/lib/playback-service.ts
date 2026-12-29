import { resolve } from "node:path";
import { PlaybackCluster, readPlaybackWorkers } from "./playback-cluster.js";
import type { PlaybackControl, PlaybackClusterState } from "./playback-cluster-types.js";
import { PlaybackError, PlaybackViewerPool } from "./playback-viewers.js";
import { PlaybackProxySettings } from "./playback-proxy-settings.js";
import { PlaybackOriginSettings } from "./playback-origins.js";
import { RuntimeLease } from "./runtime-lease.js";
import { CompositePlaybackLease, PlaybackJournalLock } from "./playback-journal-lock.js";
import { envInt } from "./runtime.js";

type Lease = { acquire(onLost: () => void): Promise<void>; release(): Promise<void> };
/** A single DB-backed owner must exist before journal recovery or worker commands. */
export class OwnedPlaybackControl implements PlaybackControl {
  private controller: PlaybackControl | null = null;
  private initialization: Promise<void> | null = null;
  private lost = false;
  private closing: Promise<void> | null = null;
  constructor(private lease: Lease, private create: () => PlaybackControl, private fallback: PlaybackControl) {}
  initialize() {
    return this.initialization ??= (async () => {
      await this.lease.acquire(() => {
        this.lost = true;
        // No new controller is created after losing leadership. Worker leases
        // are the final safety net if shutdown cannot reach a remote worker.
        void this.controller?.close().catch(() => undefined);
      });
      try {
        if (this.lost || this.closing) throw new PlaybackError(503, "Право управления серверами потеряно");
        this.controller = this.create();
      } catch (error) { await this.lease.release(); throw error; }
    })();
  }
  state() {
    const state = (this.controller ?? this.fallback).state();
    if (!this.lost) return state;
    return { ...state, enabled: false, errors: [...state.errors, "Потеряно право управления серверами. Запуск остановлен; перезапустите API."] };
  }
  async start(input: { url: string; count: number }) {
    if (!this.initialization || this.lost || this.closing) throw new PlaybackError(503, "Управление серверами не готово");
    await this.initialization;
    if (this.lost || this.closing) throw new PlaybackError(503, "Право управления серверами потеряно");
    return this.controller!.start(input);
  }
  stop() { return (this.controller ?? this.fallback).stop(); }
  close() {
    return this.closing ??= (async () => {
      await this.initialization?.catch(() => undefined);
      try { await (this.controller ?? this.fallback).close(); }
      finally { await this.lease.release(); }
    })();
  }
}

const allowedOrigins = (process.env.PLAYBACK_ALLOWED_ORIGINS ?? "").split(",").map(value => value.trim()).filter(Boolean);
export const playbackOrigins = new PlaybackOriginSettings(allowedOrigins);
const workersFile = process.env.PLAYBACK_WORKERS_FILE?.trim();
export const playbackProxies = new PlaybackProxySettings(process.env.PLAYBACK_PROXY_FILE, Boolean(workersFile));
const localMaximum = envInt("PLAYBACK_MAX_SESSIONS", 100, 1, 100);
const local = new PlaybackViewerPool({
  screenshots: !workersFile,
  cookieConsent: !workersFile && (process.env.PLAYBACK_COOKIE_CONSENT ?? "1").trim() === "1",
  publicAssets: !workersFile && (process.env.PLAYBACK_PUBLIC_ASSETS ?? "1").trim() === "1",
  managedOrigins: workersFile ? undefined : playbackOrigins.allowed,
  assetOrigins: (process.env.PLAYBACK_ASSET_ORIGINS ?? "").split(",").map(value => value.trim()).filter(Boolean),
  maxSessions: localMaximum,
  perBrowser: envInt("PLAYBACK_CONTEXTS_PER_BROWSER", 10, 1, 20),
  concurrency: envInt("PLAYBACK_CONCURRENCY", 3, 1, 4),
  executablePath: process.env.CHROMIUM_PATH || undefined,
  resolveProxies: count => playbackProxies.resolve(count),
});
const localControl: PlaybackControl = {
  screenshotState: () => local.screenshotState(),
  screenshot: (runId, botId, refresh) => local.screenshot(runId, botId, refresh),
  state: () => {
    const state = local.state();
    return { ...state, guests: local.guestStates(), mode: "local", maxSessions: localMaximum, runId: null,
      phase: state.running ? "running" : "idle", prepared: 0, verifiedIPs: 0, uniqueIPs: null,
      ipCheckedAt: null, uncertainSessions: 0, workers: [] } satisfies PlaybackClusterState;
  },
  start: input => { local.start(input); return localControl.state(); },
  stop: async () => { await local.stop(); return localControl.state(); },
  close: () => local.close(),
};
const journalPath = resolve(process.env.PLAYBACK_CLUSTER_STATE_FILE || ".local/playback-cluster.json");
const owned = workersFile ? new OwnedPlaybackControl(
  new CompositePlaybackLease(
    new PlaybackJournalLock(journalPath),
    new RuntimeLease(undefined, 831201, "Распределёнными видеосессиями уже управляет другой API. Остановите его перед запуском."),
  ),
  () => new PlaybackCluster({
    workers: readPlaybackWorkers(resolve(workersFile)),
    proxies: [],
    resolveProxies: count => playbackProxies.resolve(count) ?? [],
    managedOrigins: playbackOrigins.allowed,
    journalPath,
  }),
  localControl,
) : null;

export const playbackViewers: PlaybackControl = owned ?? localControl;
export async function initializePlaybackService() {
  await playbackOrigins.load();
  await playbackProxies.load();
  await owned?.initialize();
}

/** Global Stop must not report success while a remote stop is unconfirmed. */
export async function stopPlaybackAndConfirm(control: PlaybackControl = playbackViewers) {
  await control.stop();
  const state = control.state();
  if (state.running || state.operation === "stopping" || "uncertainSessions" in state && state.uncertainSessions > 0) {
    throw new PlaybackError(503, "Остановка видеосессий ещё не подтверждена всеми серверами. Проверьте их связь и повторите остановку.");
  }
}
