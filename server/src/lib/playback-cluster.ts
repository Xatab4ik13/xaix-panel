import { randomUUID } from "node:crypto";
import { readFile, mkdir, open, rename, unlink, stat } from "node:fs/promises";
import { readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { normalizeEgressIP as canonicalIP } from "./playback-egress.js";
import { PlaybackError, origins, permittedUrl, type PlaybackState } from "./playback-viewers.js";
import { parseProxyConfig, type BotProxy } from "./proxies.js";
import { CLUSTER_MAX_SESSIONS, WORKER_MAX_SESSIONS, WORKER_PROTOCOL_VERSION, WORKER_LEASE_MS,
  type PlaybackClusterState, type PlaybackWorkerConfig, type PlaybackWorkerState } from "./playback-cluster-types.js";

export type PlaybackClusterOptions = {
  workers: readonly PlaybackWorkerConfig[]; proxies: readonly BotProxy[]; allowedOrigins?: string[];
  managedOrigins?: ReadonlySet<string>;
  resolveProxies?: (count: number) => readonly BotProxy[];
  journalPath: string; fetch?: typeof fetch; now?: () => number; pollIntervalMs?: number;
  requestTimeoutMs?: number; prepareTimeoutMs?: number; leaseMs?: number;
  renewalIntervalMs?: number; autoPoll?: boolean;
};
type Allocation = { workerId: string; origin: string; slots: number[] };
type Journal = { version: 1; runId: string; url: string; count: number; startedAt: number; allocations: Allocation[] };
type Run = Journal & {
  targetUrl: string; epoch: number; nextRenewal: number; deadline: number; accepted: Set<string>;
  stopAcknowledged: Set<string>; stopped: Set<string>; dispatching: boolean; abortError: string | null;
};
type Observation = { state?: PlaybackWorkerState; seenAt: number; reachable: boolean; error: string | null };
const phases = new Set(["idle", "preparing", "prepared", "starting", "running", "stopping", "failed"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const integer = (value: unknown, min: number, max: number): value is number => Number.isSafeInteger(value) && Number(value) >= min && Number(value) <= max;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const emptyPlayback = (): PlaybackState => ({
  enabled: true, running: false, operation: null, url: null, target: 0, opened: 0, playing: 0,
  stalled: 0, failed: 0, browsers: 0, contexts: 0, networkBytes: 0, framesDecoded: 0, framesDropped: 0,
  sampledAt: null, errors: [], allowedOrigins: [], durationSeconds: 0, videoSizes: {}, proxyMode: "per-session", assignedProxies: 0,
});
function configError() { return new PlaybackError(400, "Нужен список серверов с уникальными ID, origin и токенами, ёмкостью от 1 до 100 и HTTPS либо локальным HTTP."); }
function validateWorkers(value: unknown): PlaybackWorkerConfig[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > CLUSTER_MAX_SESSIONS) throw configError();
  const ids = new Set<string>(), addresses = new Set<string>(), tokens = new Set<string>();
  return value.map(entry => {
    try {
      if (!object(entry) || typeof entry.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(entry.id)
        || typeof entry.origin !== "string" || typeof entry.token !== "string" || entry.token.length < 32
        || entry.token.length > 512 || /\s/.test(entry.token) || !integer(entry.capacity, 1, WORKER_MAX_SESSIONS)) throw new Error();
      const url = permittedUrl(entry.origin);
      if (url.pathname !== "/" || url.search || url.hash || ids.has(entry.id) || addresses.has(url.origin) || tokens.has(entry.token)) throw new Error();
      ids.add(entry.id); addresses.add(url.origin); tokens.add(entry.token);
      return { id: entry.id, origin: url.origin, token: entry.token, capacity: entry.capacity };
    } catch { throw configError(); }
  });
}
export function readPlaybackWorkers(file: string): PlaybackWorkerConfig[] {
  try {
    if (statSync(file).size > 1024 * 1024) throw new Error();
    return validateWorkers(JSON.parse(readFileSync(file, "utf8")));
  } catch { throw configError(); }
}
function validateProxies(values: readonly BotProxy[]): readonly BotProxy[] {
  try {
    if (!Array.isArray(values) || !values.length) throw new Error();
    const encoded = values.map(proxy => {
      if (!proxy || typeof proxy.server !== "string" || proxy.bypass
        || proxy.username !== undefined && typeof proxy.username !== "string"
        || proxy.password !== undefined && typeof proxy.password !== "string") throw new Error();
      const url = new URL(proxy.server); if (url.username || url.password) throw new Error();
      url.username = encodeURIComponent(proxy.username ?? ""); url.password = encodeURIComponent(proxy.password ?? ""); return url.href;
    });
    return [...parseProxyConfig(Object.fromEntries(encoded.map((value, index) => [index + 1, value]))).values()];
  } catch { throw new PlaybackError(400, "Для кластера нужен непустой список разных HTTP-прокси без bypass."); }
}
function parseWorker(value: unknown, config: PlaybackWorkerConfig): PlaybackWorkerState {
  if (!object(value) || value.protocolVersion !== WORKER_PROTOCOL_VERSION || value.workerId !== config.id
    || !integer(value.capacity, config.capacity, WORKER_MAX_SESSIONS)
    || !(value.runId === null || typeof value.runId === "string" && uuid.test(value.runId))
    || typeof value.phase !== "string" || !phases.has(value.phase)
    || !(value.leaseUntil === null || finite(value.leaseUntil))
    || !Array.isArray(value.assignedSlots) || value.assignedSlots.length > config.capacity
    || !value.assignedSlots.every(slot => integer(slot, 1, CLUSTER_MAX_SESSIONS))
    || new Set(value.assignedSlots).size !== value.assignedSlots.length
    || !integer(value.prepared, 0, value.assignedSlots.length)
    || !Array.isArray(value.egress) || value.egress.length > value.assignedSlots.length) throw new Error();
  const slots = value.assignedSlots as number[];
  const egress = value.egress.map(entry => {
    if (!object(entry) || !integer(entry.slot, 1, CLUSTER_MAX_SESSIONS) || !slots.includes(entry.slot)
      || typeof entry.ip !== "string" || entry.ip.length > 64 || !finite(entry.checkedAt) || entry.checkedAt > 8_640_000_000_000_000) throw new Error();
    canonicalIP(entry.ip); return { slot: entry.slot, ip: entry.ip, checkedAt: entry.checkedAt };
  });
  if (new Set(egress.map(entry => entry.slot)).size !== egress.length) throw new Error();
  let playback: PlaybackState | null = null;
  if (value.playback !== null) {
    if (!object(value.playback) || typeof value.playback.running !== "boolean") throw new Error();
    const raw = value.playback; playback = emptyPlayback(); playback.running = raw.running as boolean;
    for (const field of ["target", "opened", "playing", "stalled", "failed", "browsers", "contexts"] as const) {
      if (!integer(raw[field], 0, config.capacity)) throw new Error(); playback[field] = raw[field];
    }
    for (const field of ["networkBytes", "framesDecoded", "framesDropped"] as const) {
      if (!finite(raw[field])) throw new Error(); playback[field] = raw[field];
    }
    if (playback.playing > playback.opened || playback.opened > playback.target) throw new Error();
    if (typeof raw.sampledAt === "string" && Number.isFinite(Date.parse(raw.sampledAt))) playback.sampledAt = raw.sampledAt;
    if (object(raw.videoSizes)) for (const [key, size] of Object.entries(raw.videoSizes)) {
      if (/^\d{1,5}x\d{1,5}$/.test(key) && integer(size, 0, config.capacity)) playback.videoSizes[key] = size;
    }
  }
  return {
    protocolVersion: 1, workerId: config.id, capacity: value.capacity, runId: value.runId,
    phase: value.phase as PlaybackWorkerState["phase"], leaseUntil: value.leaseUntil,
    assignedSlots: [...slots], prepared: value.prepared, egress, playback,
    error: value.error ? "Сервер сообщил об ошибке." : null,
  };
}
/** A single coordinator owns the durable run; workers fence run IDs and expire leases. */
export class PlaybackCluster {
  private readonly workers: PlaybackWorkerConfig[];
  private readonly byId: Map<string, PlaybackWorkerConfig>;
  private proxies: readonly BotProxy[];
  private readonly allowed: ReadonlySet<string>;
  private readonly transport: typeof fetch;
  private readonly clock: () => number;
  private readonly pollMs: number;
  private readonly timeoutMs: number;
  private readonly prepareMs: number;
  private readonly leaseMs: number;
  private readonly renewalMs: number;
  private readonly observations = new Map<string, Observation>();
  private readonly initialized: Promise<void>;
  private journalQueue: Promise<void> = Promise.resolve();
  private run: Run | null = null;
  private phase: PlaybackClusterState["phase"] = "recovering";
  private errors: string[] = [];
  private epoch = 0;
  private closed = false;
  private blocked = false;
  private timer?: ReturnType<typeof setTimeout>;
  private ticking: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;

  constructor(private readonly options: PlaybackClusterOptions) {
    this.workers = validateWorkers(options.workers); this.byId = new Map(this.workers.map(worker => [worker.id, worker]));
    this.proxies = options.resolveProxies ? [] : validateProxies(options.proxies);
    this.allowed = options.managedOrigins ?? origins(options.allowedOrigins ?? []);
    if (!options.journalPath || (!options.managedOrigins && !this.allowed.size)) throw new PlaybackError(400, "Укажите журнал запуска и разрешённые площадки.");
    this.transport = options.fetch ?? fetch; this.clock = options.now ?? Date.now;
    const timing = (value: number | undefined, fallback: number) => {
      if (value !== undefined && !integer(value, 1, 3_600_000)) throw new PlaybackError(400, "Некорректный интервал кластера.");
      return value ?? fallback;
    };
    this.pollMs = timing(options.pollIntervalMs, 2000); this.timeoutMs = timing(options.requestTimeoutMs, 5000);
    this.prepareMs = timing(options.prepareTimeoutMs, 600_000); this.leaseMs = timing(options.leaseMs, WORKER_LEASE_MS);
    this.renewalMs = timing(options.renewalIntervalMs, 10_000);
    if (this.leaseMs > WORKER_LEASE_MS || this.timeoutMs * 2 + this.renewalMs + this.pollMs >= this.leaseMs) {
      throw new PlaybackError(400, "Аренда не может превышать 45 секунд; таймауты и продление должны укладываться в её срок.");
    }
    this.initialized = this.recover().catch(() => {
      this.blocked = true; this.phase = "recovering"; this.errors = ["Не удалось безопасно восстановить журнал. Новые запуски заблокированы."];
    }).finally(() => this.schedule());
  }
  ready(): Promise<void> { return this.initialized; }
  state(): PlaybackClusterState {
    const now = this.clock(), run = this.run;
    const result: PlaybackClusterState = {
      ...emptyPlayback(), enabled: !this.closed && !this.blocked && this.allowed.size > 0,
      mode: "cluster", maxSessions: Math.min(CLUSTER_MAX_SESSIONS, this.workers.reduce((sum, worker) => sum + worker.capacity, 0)),
      runId: run?.runId ?? null, phase: this.phase, running: !!run,
      operation: ["stopping", "recovering"].includes(this.phase) ? "stopping" : ["preparing", "starting"].includes(this.phase) ? "starting" : null,
      url: run?.url ?? null, target: run?.count ?? 0, assignedProxies: run?.count ?? 0,
      allowedOrigins: [...this.allowed], errors: [...this.errors], workers: [], prepared: 0, verifiedIPs: 0,
      uniqueIPs: null, ipCheckedAt: null, uncertainSessions: 0, durationSeconds: run ? Math.max(0, (now - run.startedAt) / 1000) : 0,
    };
    const ips: string[] = [], checked: number[] = [];
    for (const config of this.workers) {
      const allocation = run?.allocations.find(entry => entry.workerId === config.id);
      const observation = this.observations.get(config.id);
      const fresh = !!observation?.reachable && now - observation.seenAt <= Math.max(this.pollMs * 3, this.timeoutMs * 2);
      const state = fresh ? observation?.state : undefined;
      const confirmed = !!allocation && state?.runId === run?.runId;
      const playback = confirmed ? state?.playback : null;
      const stopped = allocation && run?.stopped.has(config.id);
      if (allocation && !stopped && (!confirmed || (["stopping", "recovering"].includes(this.phase) && !run?.stopAcknowledged.has(config.id)))) result.uncertainSessions += allocation.slots.length;
      result.workers.push({
        id: config.id, capacity: config.capacity, assigned: allocation?.slots.length ?? 0,
        opened: playback?.opened ?? 0, playing: playback?.playing ?? 0, failed: playback?.failed ?? 0,
        phase: state?.phase ?? (observation && !observation.reachable ? "offline" : "unknown"), reachable: fresh,
        lastSeen: observation?.seenAt ? new Date(observation.seenAt).toISOString() : null, error: observation?.error ?? null,
      });
      if (!confirmed || stopped || !state) continue;
      result.prepared += state.prepared;
      for (const entry of state.egress) { ips.push(canonicalIP(entry.ip)); checked.push(entry.checkedAt); }
      if (!playback) continue;
      for (const field of ["opened", "playing", "stalled", "failed", "browsers", "contexts", "networkBytes", "framesDecoded", "framesDropped"] as const) result[field] += playback[field];
      for (const [key, count] of Object.entries(playback.videoSizes)) result.videoSizes[key] = (result.videoSizes[key] ?? 0) + count;
      if (playback.sampledAt && (!result.sampledAt || playback.sampledAt < result.sampledAt)) result.sampledAt = playback.sampledAt;
    }
    for (const allocation of run?.allocations ?? []) if (!this.byId.has(allocation.workerId)) result.uncertainSessions += allocation.slots.length;
    result.verifiedIPs = ips.length;
    if (run && ips.length === run.count && !result.uncertainSessions) result.uniqueIPs = new Set(ips).size;
    if (checked.length) result.ipCheckedAt = new Date(Math.min(...checked)).toISOString();
    return result;
  }
  async start(input: { url: string; count: number }): Promise<PlaybackClusterState> {
    await this.ready();
    if (this.closed || this.blocked || this.run || this.phase === "recovering") throw new PlaybackError(409, "Предыдущий запуск ещё не завершён или его остановка не подтверждена.");
    const maximum = this.state().maxSessions;
    if (!integer(input.count, 1, maximum)) throw new PlaybackError(400, `Число сессий должно быть от 1 до ${maximum}.`);
    const url = permittedUrl(input.url);
    if (!this.allowed.has(url.origin)) throw new PlaybackError(403, "Эта площадка не входит в список разрешённых.");
    if (this.options.resolveProxies) this.proxies = validateProxies(this.options.resolveProxies(input.count));
    if (input.count > this.proxies.length) throw new PlaybackError(400, "Для каждой сессии требуется отдельная настройка прокси.");
    url.hash = ""; const display = new URL(url); display.search = ""; const now = this.clock();
    const run: Run = {
      version: 1, runId: randomUUID(), url: display.href, targetUrl: url.href, count: input.count, startedAt: now,
      allocations: [], epoch: ++this.epoch, nextRenewal: now + this.renewalMs, deadline: now + this.prepareMs,
      accepted: new Set(), stopAcknowledged: new Set(), stopped: new Set(), dispatching: true, abortError: null,
    };
    this.run = run; this.phase = "preparing"; this.errors = [];
    try { await this.persist(run); } catch {
      this.blocked = true; this.errors = ["Не удалось сохранить журнал запуска. Запуск отменён."]; this.run = null; this.phase = "failed";
      throw new PlaybackError(503, this.errors[0]);
    }
    if (this.active(run)) void this.begin(run).catch(() => this.abort(run, "Не удалось подготовить распределённый запуск."));
    return this.state();
  }
  async stop(): Promise<PlaybackClusterState> {
    await this.ready(); if (this.run) { this.beginStop(this.run); await this.stopPass(this.run); } return this.state();
  }
  async close(): Promise<void> {
    this.closed = true; clearTimeout(this.timer); await this.ready();
    if (this.run) { this.beginStop(this.run); await this.stopPass(this.run); }
  }
  /** Serialized reconciliation; tests can inject a clock and disable the timer. */
  async tick(): Promise<void> {
    await this.ready(); if (this.closed) return; if (this.ticking) return this.ticking;
    this.ticking = this.reconcile().catch(async () => {
      if (this.run) await this.abort(this.run, "Не удалось подтвердить состояние серверов.");
    }).finally(() => { this.ticking = null; });
    return this.ticking;
  }
  private active(run: Run) { return this.run === run && run.epoch === this.epoch && !this.closed && !["stopping", "recovering"].includes(this.phase); }
  private schedule() {
    if (this.closed || this.options.autoPoll === false) return;
    this.timer = setTimeout(() => { void this.tick().finally(() => this.schedule()); }, this.pollMs); this.timer.unref();
  }
  private async begin(run: Run): Promise<void> {
    const health = await Promise.all(this.workers.map(async config => ({ config, state: await this.observe(config) })));
    if (!this.active(run)) return;
    const usable = health.filter((entry): entry is { config: PlaybackWorkerConfig; state: PlaybackWorkerState } => !!entry.state
      && entry.state.phase === "idle" && !entry.state.playback?.running && !entry.state.playback?.contexts);
    if (usable.reduce((sum, entry) => sum + entry.config.capacity, 0) < run.count) {
      await this.abort(run, "Недостаточно доступной и свободной ёмкости серверов. Трансляции не открывались."); return;
    }
    const allocations = usable.map(({ config }) => ({ workerId: config.id, origin: config.origin, slots: [] as number[] }));
    for (let slot = 1; slot <= run.count;) for (let index = 0; index < allocations.length && slot <= run.count; index++) {
      if (allocations[index].slots.length < usable[index].config.capacity) allocations[index].slots.push(slot++);
    }
    run.allocations = allocations.filter(entry => entry.slots.length); await this.persist(run);
    if (!this.active(run)) return;
    await this.prepare(run, run.allocations); if (!this.active(run)) return;
    run.dispatching = false; await this.tick();
  }
  private async prepare(run: Run, allocations: Allocation[]): Promise<void> {
    await Promise.all(allocations.map(async allocation => {
      const state = await this.request(this.byId.get(allocation.workerId)!, "/worker/prepare", {
        runId: run.runId, url: run.targetUrl, leaseUntil: this.clock() + this.leaseMs,
        assignments: allocation.slots.map(slot => ({ slot, proxy: this.proxies[slot - 1] })),
      }).catch(() => null);
      if (this.active(run) && state?.runId === run.runId && state.phase !== "idle") run.accepted.add(allocation.workerId);
    }));
  }
  private async reconcile(): Promise<void> {
    const run = this.run;
    if (!run) { await Promise.all(this.workers.map(config => this.observe(config))); return; }
    if (this.phase === "stopping" || this.phase === "recovering") { await this.stopPass(run); return; }
    if (run.dispatching) return;
    const entries = await Promise.all(run.allocations.map(async allocation => ({ allocation, state: await this.observe(this.byId.get(allocation.workerId)!) })));
    if (!this.active(run)) return;
    for (const { allocation, state } of entries) {
      if (!state) { await this.abort(run, `Сервер ${allocation.workerId} недоступен. Останавливаем весь запуск.`); return; }
      if (state.runId !== run.runId || state.phase === "idle") {
        if (!run.accepted.has(allocation.workerId) && state.phase === "idle" && this.phase === "preparing") continue;
        await this.abort(run, `Сервер ${allocation.workerId} потерял активный запуск.`); return;
      }
      run.accepted.add(allocation.workerId);
      if (!this.sameSlots(state.assignedSlots, allocation.slots) || state.phase === "failed" || state.phase === "stopping"
        || state.error || state.playback?.failed || state.leaseUntil === null || state.leaseUntil <= this.clock()) {
        await this.abort(run, `Сервер ${allocation.workerId} не подтвердил исправность сессий.`); return;
      }
    }
    if (this.clock() >= run.deadline && this.phase !== "running") { await this.abort(run, "Истекло время подготовки распределённого запуска."); return; }
    if (this.clock() >= run.nextRenewal) {
      const renewed = await Promise.all(run.allocations.filter(allocation => run.accepted.has(allocation.workerId)).map(async allocation => {
        const config = this.byId.get(allocation.workerId)!, until = this.clock() + this.leaseMs;
        let state = await this.request(config, "/worker/renew", { runId: run.runId, leaseUntil: until }).catch(() => null);
        if (!state) state = await this.observe(config);
        return !!state && state.runId === run.runId && !!state.leaseUntil && state.leaseUntil >= until
          && !["idle", "failed", "stopping"].includes(state.phase);
      }));
      if (!this.active(run)) return;
      if (renewed.some(success => !success)) { await this.abort(run, "Не удалось продлить аренду всех серверов."); return; }
      run.nextRenewal = this.clock() + this.renewalMs;
    }
    const pending = entries.filter(({ allocation, state }) => !run.accepted.has(allocation.workerId) && state?.phase === "idle");
    if (pending.length) { await this.prepare(run, pending.map(entry => entry.allocation)); return; }
    const states = entries.map(entry => entry.state!);
    if (this.phase === "preparing" && states.every(state => state.phase === "prepared")) {
      if (!this.uniquePrepared(run, states)) { await this.abort(run, "Проверка выходных IP не пройдена: адреса должны быть корректными и различаться у всех сессий."); return; }
      this.phase = "starting"; await this.commit(run, run.allocations); return;
    }
    if (this.phase === "starting") {
      if (!this.uniquePrepared(run, states)) { await this.abort(run, "Серверы потеряли подтверждённые выходные IP."); return; }
      if (states.every(state => state.phase === "running" && state.playback?.running)) this.phase = "running";
      else {
        const uncommitted = entries.filter(entry => entry.state?.phase === "prepared");
        if (uncommitted.length) await this.commit(run, uncommitted.map(entry => entry.allocation));
      }
    } else if (this.phase === "running" && (!states.every(state => state.phase === "running" && state.playback?.running) || !this.uniquePrepared(run, states))) {
      await this.abort(run, "Потеря сессий или уникальности выходных IP. Останавливаем весь запуск.");
    }
  }
  private sameSlots(left: number[], right: number[]) { return left.length === right.length && left.every(slot => right.includes(slot)); }
  private uniquePrepared(run: Run, states: PlaybackWorkerState[]): boolean {
    const seen = new Set<string>();
    for (const state of states) {
      const allocation = run.allocations.find(entry => entry.workerId === state.workerId)!;
      if (state.prepared !== allocation.slots.length || state.egress.length !== allocation.slots.length
        || !this.sameSlots(state.egress.map(entry => entry.slot), allocation.slots)) return false;
      for (const entry of state.egress) {
        if (entry.checkedAt > this.clock() + 5000) return false;
        const ip = canonicalIP(entry.ip); if (seen.has(ip)) return false; seen.add(ip);
      }
    }
    return seen.size === run.count;
  }
  private async commit(run: Run, allocations: Allocation[]): Promise<void> {
    if (!this.active(run)) return;
    await Promise.all(allocations.map(allocation => this.request(this.byId.get(allocation.workerId)!, "/worker/commit", { runId: run.runId }).catch(() => null)));
  }
  private beginStop(run: Run) {
    if (this.phase !== "recovering" && this.phase !== "stopping") { ++this.epoch; this.phase = "stopping"; } run.dispatching = false;
  }
  private async abort(run: Run, error: string) {
    if (this.run !== run || ["stopping", "recovering"].includes(this.phase)) return;
    run.abortError = error; this.errors = [error]; this.beginStop(run); await this.stopPass(run);
  }
  private async stopPass(run: Run): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = this.performStop(run).finally(() => { this.stopping = null; }); return this.stopping;
  }
  private async performStop(run: Run): Promise<void> {
    if (this.run !== run) return;
    try { await this.persist(run); } catch { this.blocked = true; this.errors = ["Не удалось сохранить состояние остановки. Новые запуски заблокированы."]; }
    await Promise.all(run.allocations.map(async allocation => {
      if (run.stopped.has(allocation.workerId)) return;
      const config = this.byId.get(allocation.workerId); if (!config || config.origin !== allocation.origin) return;
      const ack = await this.request(config, "/worker/stop", { runId: run.runId }).catch(() => null);
      if (ack) run.stopAcknowledged.add(config.id);
      const state = await this.observe(config);
      if (run.stopAcknowledged.has(config.id) && state && (state.runId === null || state.runId === run.runId)
        && ["idle", "failed"].includes(state.phase) && !state.playback?.running && !state.playback?.contexts) run.stopped.add(config.id);
    }));
    if (this.run !== run || run.allocations.some(allocation => !run.stopped.has(allocation.workerId))) return;
    try { await this.clearJournal(); this.run = null; this.phase = run.abortError ? "failed" : "idle"; }
    catch { this.blocked = true; this.errors = ["Серверы остановлены, но журнал не очищен. Новые запуски заблокированы."]; }
  }
  private async observe(config: PlaybackWorkerConfig): Promise<PlaybackWorkerState | null> {
    const observedRun = this.run;
    try {
      const state = await this.request(config, "/worker/state");
      if (this.run === observedRun) this.observations.set(config.id, { state, seenAt: this.clock(), reachable: true, error: state.error });
      return state;
    } catch {
      const previous = this.observations.get(config.id);
      if (this.run === observedRun) this.observations.set(config.id, { ...previous, seenAt: previous?.seenAt ?? 0, reachable: false, error: "Состояние сервера не подтверждено." });
      return null;
    }
  }
  private async request(config: PlaybackWorkerConfig, path: string, body?: object): Promise<PlaybackWorkerState> {
    const abort = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        (async () => {
          const response = await this.transport(`${config.origin}${path}`, {
            method: body ? "POST" : "GET", redirect: "error", signal: abort.signal,
            headers: { authorization: `Bearer ${config.token}`, ...(body ? { "content-type": "application/json" } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}),
          });
          if (!response.ok || response.redirected || !response.body) { await response.body?.cancel(); throw new Error(); }
          const limit = 256 * 1024;
          if (Number(response.headers.get("content-length")) > limit) { await response.body.cancel(); throw new Error(); }
          const reader = response.body.getReader(); let bytes = 0; const chunks: Uint8Array[] = [];
          try {
            while (true) {
              const part = await reader.read(); if (part.done) break; bytes += part.value.byteLength;
              if (bytes > limit) { await reader.cancel(); throw new Error(); } chunks.push(part.value);
            }
          } finally { reader.releaseLock(); }
          return parseWorker(JSON.parse(Buffer.concat(chunks).toString("utf8")), config);
        })(),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { abort.abort(); reject(new Error()); }, this.timeoutMs); }),
      ]);
    } catch { throw new PlaybackError(503, `Состояние сервера ${config.id} не подтверждено.`); }
    finally { clearTimeout(timer); abort.abort(); }
  }
  private journal(run: Run): Journal {
    return { version: 1, runId: run.runId, url: run.url, count: run.count, startedAt: run.startedAt,
      allocations: run.allocations.map(entry => ({ ...entry, slots: [...entry.slots] })) };
  }
  private persist(run: Run): Promise<void> {
    const text = JSON.stringify(this.journal(run));
    const save = this.journalQueue.catch(() => undefined).then(async () => {
      const parent = dirname(this.options.journalPath); await mkdir(parent, { recursive: true, mode: 0o700 });
      const temporary = `${this.options.journalPath}.${randomUUID()}.tmp`, handle = await open(temporary, "wx", 0o600);
      try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
      try {
        await rename(temporary, this.options.journalPath); const directory = await open(parent, "r");
        try { await directory.sync(); } finally { await directory.close(); }
      } finally { await unlink(temporary).catch(() => undefined); }
    });
    this.journalQueue = save; return save;
  }
  private clearJournal(): Promise<void> {
    const clear = this.journalQueue.catch(() => undefined).then(async () => {
      await unlink(this.options.journalPath).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
      const directory = await open(dirname(this.options.journalPath), "r");
      try { await directory.sync(); } finally { await directory.close(); }
    });
    this.journalQueue = clear; return clear;
  }
  private async recover(): Promise<void> {
    let text: string;
    try {
      if ((await stat(this.options.journalPath)).size > 256 * 1024) throw new Error(); text = await readFile(this.options.journalPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { this.phase = "idle"; return; } throw error;
    }
    const saved: unknown = JSON.parse(text);
    if (!object(saved) || saved.version !== 1 || typeof saved.runId !== "string" || !uuid.test(saved.runId)
      || typeof saved.url !== "string" || !integer(saved.count, 1, CLUSTER_MAX_SESSIONS)
      || !finite(saved.startedAt) || !Array.isArray(saved.allocations)) throw new Error();
    const target = permittedUrl(saved.url); target.search = ""; target.hash = "";
    const allSlots = new Set<number>(), workerIds = new Set<string>();
    const allocations: Allocation[] = saved.allocations.map(entry => {
      if (!object(entry) || typeof entry.workerId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(entry.workerId)
        || workerIds.has(entry.workerId) || typeof entry.origin !== "string"
        || !Array.isArray(entry.slots) || !entry.slots.length || entry.slots.length > WORKER_MAX_SESSIONS) throw new Error();
      const origin = permittedUrl(entry.origin); if (origin.origin !== entry.origin) throw new Error(); workerIds.add(entry.workerId);
      for (const slot of entry.slots) {
        if (!integer(slot, 1, saved.count as number) || allSlots.has(slot)) throw new Error(); allSlots.add(slot);
      }
      return { workerId: entry.workerId, origin: entry.origin, slots: [...entry.slots] };
    });
    if (allocations.length && allSlots.size !== saved.count) throw new Error();
    const run: Run = {
      version: 1, runId: saved.runId, url: target.href, targetUrl: target.href, count: saved.count,
      startedAt: saved.startedAt, allocations, epoch: ++this.epoch, nextRenewal: 0, deadline: 0,
      accepted: new Set(), stopAcknowledged: new Set(), stopped: new Set(), dispatching: false, abortError: null,
    };
    this.run = run; this.phase = "recovering"; this.errors = ["Подтверждаем остановку предыдущего запуска на всех серверах."];
    await this.stopPass(run); if (!this.run) this.errors = [];
  }
}
