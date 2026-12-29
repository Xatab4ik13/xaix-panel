import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type LaunchOptions } from "playwright-core";
import { z } from "zod";
import { CLOSED_PROXY, checkProxyIP, ipCheckURL, parseProxyConfig, type BotProxy } from "./proxies.js";
import { PlaybackError, PlaybackViewerPool, origins, permittedUrl, type PlaybackOptions, type PlaybackState } from "./playback-viewers.js";
import { CLUSTER_MAX_SESSIONS, WORKER_LEASE_MS, WORKER_MAX_SESSIONS, WORKER_PROTOCOL_VERSION, type PlaybackWorkerState, type WorkerEgress, type WorkerPrepare } from "./playback-cluster-types.js";
import { normalizeEgressIP } from "./playback-egress.js";

export const workerRunId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/);
export const workerPrepareSchema = z.object({
  runId: workerRunId, url: z.string().min(1).max(2048), leaseUntil: z.number().int().positive(),
  assignments: z.array(z.object({ slot: z.number().int().min(1).max(CLUSTER_MAX_SESSIONS), proxy: z.object({
    server: z.string().min(1).max(2048), username: z.string().max(1024).optional(), password: z.string().max(1024).optional(),
  }).strict() }).strict()).min(1).max(WORKER_MAX_SESSIONS),
}).strict();

type WorkerPool = Pick<PlaybackViewerPool, "start" | "state" | "close">;
export type PlaybackWorkerOptions = {
  workerId: string; capacity: number; allowedOrigins: string[]; assetOrigins?: string[];
  stateFile: string; executablePath?: string; perBrowser?: number; concurrency?: number;
  probeConcurrency?: number; recheckIntervalMs?: number; now?: () => number;
  launch?: (options: LaunchOptions) => Promise<Browser>;
  /** Test seam: preparation only. Production always probes through Chromium. */
  probe?: (proxy: BotProxy, signal: AbortSignal) => Promise<string>;
  /** Test seam shared by pre-navigation and periodic egress checks. */
  checkIP?: (context: BrowserContext) => Promise<string>;
  poolFactory?: (options: PlaybackOptions) => WorkerPool;
};

type Run = {
  request: WorkerPrepare; fingerprint: string; phase: PlaybackWorkerState["phase"];
  abort: AbortController; egress: Map<number, WorkerEgress>; error: string | null;
  preparing: Promise<void>; cleanup?: Promise<void>;
  probeBrowser?: Browser; probeContexts: Set<BrowserContext>;
  pool?: WorkerPool; contexts: Map<number, BrowserContext>;
  lastPlayback: PlaybackState | null; rechecking?: Promise<void>;
  leaseTimer?: ReturnType<typeof setTimeout>; monitorTimer?: ReturnType<typeof setTimeout>;
  recheckTimer?: ReturnType<typeof setTimeout>;
};

const JOURNAL_LIMIT = 4096;
const JOURNAL_MAX_BYTES = 1024 * 1024;
const stopped = () => new PlaybackError(409, "Запуск остановлен или срок его аренды истёк");

/** Standalone worker. Its persistent journal contains only run IDs, never URLs or proxies. */
export class PlaybackWorker {
  private readonly allowed: Set<string>;
  private readonly assets: Set<string>;
  private readonly now: () => number;
  private readonly concurrency: number;
  private readonly recheckInterval: number;
  private readonly fenced = new Set<string>();
  private run: Run | null = null;
  private lastRunId: string | null = null;
  private closed = false;
  private journalError = false;

  constructor(private readonly options: PlaybackWorkerOptions) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(options.workerId)) throw new Error("Invalid playback worker ID");
    if (!Number.isSafeInteger(options.capacity) || options.capacity < 1 || options.capacity > WORKER_MAX_SESSIONS) throw new Error("Invalid playback worker capacity");
    if (!options.stateFile?.trim()) throw new Error("Playback worker stateFile is required");
    this.allowed = origins(options.allowedOrigins);
    this.assets = origins(options.assetOrigins ?? []);
    if (!this.allowed.size) throw new Error("Playback worker requires allowed origins");
    this.now = options.now ?? Date.now;
    this.concurrency = options.probeConcurrency ?? 3;
    this.recheckInterval = options.recheckIntervalMs ?? 60_000;
    if (!Number.isSafeInteger(this.concurrency) || this.concurrency < 1 || this.concurrency > 4) throw new Error("Invalid playback probe concurrency");
    if (!Number.isSafeInteger(this.recheckInterval) || this.recheckInterval < 250 || this.recheckInterval > 300_000) throw new Error("Invalid playback recheck interval");
    try {
      if (existsSync(options.stateFile)) {
        if (statSync(options.stateFile).size > JOURNAL_MAX_BYTES) throw new Error();
        const raw = JSON.parse(readFileSync(options.stateFile, "utf8"));
        const journal = z.object({ version: z.literal(1), workerId: z.literal(options.workerId), runs: z.array(workerRunId).max(JOURNAL_LIMIT) }).strict().parse(raw);
        journal.runs.forEach(id => this.fenced.add(id));
      }
    } catch { throw new Error("Не удалось прочитать журнал запусков worker; запуск заблокирован"); }
  }

  state(): PlaybackWorkerState {
    const run = this.run;
    return {
      protocolVersion: WORKER_PROTOCOL_VERSION, workerId: this.options.workerId, capacity: this.options.capacity,
      runId: run?.request.runId ?? this.lastRunId, phase: run?.phase ?? "idle",
      leaseUntil: run && run.phase !== "idle" ? run.request.leaseUntil : null,
      assignedSlots: run?.request.assignments.map(item => item.slot) ?? [],
      prepared: run?.egress.size ?? 0,
      egress: [...(run?.egress.values() ?? [])].map(item => ({ ...item })).sort((a, b) => a.slot - b.slot),
      playback: run?.pool?.state() ?? run?.lastPlayback ?? null,
      error: run?.error ?? (this.journalError ? "Журнал worker недоступен; новые запуски запрещены" : null),
    };
  }

  private remember(runId: string) {
    if (this.fenced.has(runId)) return;
    if (this.journalError || this.fenced.size >= JOURNAL_LIMIT) throw new PlaybackError(503, "Журнал worker заполнен или недоступен; требуется обслуживание");
    // Never evict tombstones: accepting a forgotten delayed command could recreate a stopped job.
    const file = this.options.stateFile, directory = dirname(file), temporary = `${file}.${randomUUID()}.tmp`;
    let fd: number | undefined, dir: number | undefined;
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      fd = openSync(temporary, "wx", 0o600);
      writeFileSync(fd, JSON.stringify({ version: 1, workerId: this.options.workerId, runs: [...this.fenced, runId] }));
      fsyncSync(fd); closeSync(fd); fd = undefined;
      renameSync(temporary, file);
      dir = openSync(directory, "r"); fsyncSync(dir); closeSync(dir); dir = undefined;
      this.fenced.add(runId);
    } catch {
      this.journalError = true;
      throw new PlaybackError(503, "Не удалось сохранить журнал worker; запуск заблокирован");
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (dir !== undefined) closeSync(dir);
      try { unlinkSync(temporary); } catch { /* Already renamed or not created. */ }
    }
  }

  private assertLease(leaseUntil: number) {
    const now = this.now();
    if (!Number.isSafeInteger(leaseUntil) || leaseUntil <= now || leaseUntil > now + WORKER_LEASE_MS) throw new PlaybackError(400, "Нужен действующий срок аренды не более 45 секунд");
  }
  private alive(run: Run) {
    if (this.run !== run || this.closed || run.abort.signal.aborted) return false;
    if (run.request.leaseUntil <= this.now()) { this.fail(run, "Срок аренды истёк; видеосессии остановлены"); return false; }
    return true;
  }
  private assertAlive(run: Run) { if (!this.alive(run)) throw stopped(); }
  private armLease(run: Run) {
    clearTimeout(run.leaseTimer);
    if (!this.alive(run)) return;
    run.leaseTimer = setTimeout(() => {
      if (this.run !== run || run.abort.signal.aborted) return;
      if (run.request.leaseUntil <= this.now()) this.fail(run, "Срок аренды истёк; видеосессии остановлены");
      else this.armLease(run);
    }, Math.max(1, run.request.leaseUntil - this.now()));
    run.leaseTimer.unref();
  }

  private normalize(input: WorkerPrepare): WorkerPrepare {
    const parsed = workerPrepareSchema.safeParse(input);
    if (!parsed.success) throw new PlaybackError(400, "Неверные параметры подготовки worker");
    const request = parsed.data;
    this.assertLease(request.leaseUntil);
    if (request.assignments.length > this.options.capacity) throw new PlaybackError(400, "Недостаточно свободной ёмкости worker");
    if (new Set(request.assignments.map(item => item.slot)).size !== request.assignments.length) throw new PlaybackError(400, "Номера видеосессий повторяются");
    const url = permittedUrl(request.url);
    if (!this.allowed.has(url.origin)) throw new PlaybackError(400, "Площадка отсутствует в разрешённом списке worker");
    try {
      const entries = request.assignments.map(({ slot, proxy }) => {
        const address = new URL(proxy.server);
        if (address.username || address.password) throw new Error();
        address.username = encodeURIComponent(proxy.username ?? ""); address.password = encodeURIComponent(proxy.password ?? "");
        return [slot, address.href];
      });
      const proxies = parseProxyConfig(Object.fromEntries(entries));
      return { ...request, url: url.href, assignments: request.assignments.map(item => ({ slot: item.slot, proxy: proxies.get(item.slot)! })).sort((a, b) => a.slot - b.slot) };
    } catch { throw new PlaybackError(400, "Нужны разные корректные HTTP-прокси для каждой видеосессии"); }
  }

  async prepare(input: WorkerPrepare): Promise<PlaybackWorkerState> {
    if (this.closed) throw new PlaybackError(409, "Worker остановлен");
    if (this.journalError) throw new PlaybackError(503, "Журнал worker недоступен");
    const request = this.normalize(input);
    const fingerprint = JSON.stringify([request.url, request.assignments]);
    const existing = this.run;
    if (existing && existing.request.runId === request.runId && existing.phase !== "idle") {
      this.assertAlive(existing);
      if (existing.fingerprint !== fingerprint) throw new PlaybackError(409, "Параметры существующего запуска отличаются");
      existing.request.leaseUntil = Math.max(existing.request.leaseUntil, request.leaseUntil); this.armLease(existing);
      await existing.preparing;
      if (this.run !== existing) throw stopped();
      return this.state();
    }
    if (existing && existing.phase !== "idle") throw new PlaybackError(409, "Worker уже занят другим запуском");
    if (this.fenced.has(request.runId)) throw new PlaybackError(409, "Этот запуск уже завершён или был принят до перезапуска worker");
    this.remember(request.runId);
    const run: Run = {
      request, fingerprint, phase: "preparing", abort: new AbortController(), egress: new Map(), error: null,
      preparing: Promise.resolve(), probeContexts: new Set(), contexts: new Map(), lastPlayback: null,
    };
    this.run = run; this.armLease(run);
    run.preparing = this.prepareRun(run);
    await run.preparing;
    if (this.run !== run) throw stopped();
    return this.state();
  }

  private async prepareRun(run: Run) {
    const cancel = () => {
      void run.probeBrowser?.close().catch(() => undefined);
      for (const context of run.probeContexts) void context.close().catch(() => undefined);
    };
    run.abort.signal.addEventListener("abort", cancel, { once: true });
    try {
      if (!this.options.probe) {
        this.assertAlive(run);
        run.probeBrowser = await (this.options.launch ?? (options => chromium.launch(options)))({
          headless: true, timeout: 20_000, proxy: { ...CLOSED_PROXY }, args: ["--mute-audio"],
          ...(this.options.executablePath ? { executablePath: this.options.executablePath } : {}),
        });
        this.assertAlive(run);
      }
      let next = 0;
      const checks = Array.from({ length: Math.min(this.concurrency, run.request.assignments.length) }, async () => {
        while (this.alive(run)) {
          const assignment = run.request.assignments[next++]; if (!assignment) return;
          try {
            let ip: string;
            if (this.options.probe) ip = await this.options.probe({ ...assignment.proxy }, run.abort.signal);
            else {
              const context = await run.probeBrowser!.newContext({ proxy: { ...assignment.proxy, bypass: "<-loopback>" }, serviceWorkers: "block", acceptDownloads: false });
              run.probeContexts.add(context);
              try { this.assertAlive(run); ip = await this.contextIP(context); }
              finally { await context.close().catch(() => undefined); run.probeContexts.delete(context); }
            }
            this.assertAlive(run);
            ip = normalizeEgressIP(ip);
            if ([...run.egress.values()].some(item => item.ip === ip)) { this.fail(run, "Несколько прокси имеют одинаковый выходной IP"); return; }
            run.egress.set(assignment.slot, { slot: assignment.slot, ip, checkedAt: this.now() });
          } catch {
            if (!run.abort.signal.aborted) this.fail(run, "Не удалось проверить выходной IP назначенного прокси");
            return;
          }
        }
      });
      await Promise.all(checks);
    } catch {
      if (!run.abort.signal.aborted) this.fail(run, "Не удалось подготовить проверку прокси через Chromium");
    } finally {
      try { await this.closeProbes(run); }
      catch { if (!run.abort.signal.aborted) this.fail(run, "Не удалось закрыть браузер проверки прокси"); }
      run.abort.signal.removeEventListener("abort", cancel);
    }
    if (this.alive(run) && run.egress.size === run.request.assignments.length) run.phase = "prepared";
  }

  private async closeProbes(run: Run) {
    await Promise.all([...run.probeContexts].map(context => context.close().catch(() => undefined)));
    const browser = run.probeBrowser;
    if (browser) {
      await browser.close();
      if (browser.isConnected()) throw new Error("Браузер проверки прокси остаётся подключён");
    }
    run.probeContexts.clear();
    if (run.probeBrowser === browser) run.probeBrowser = undefined;
  }

  /** Page-level routes take precedence over the playback context's target allowlist. */
  private async contextIP(context: BrowserContext): Promise<string> {
    if (this.options.checkIP) return this.options.checkIP(context);
    const endpoint = ipCheckURL();
    // checkProxyIP only uses newPage; restrict this temporary page to the configured endpoint.
    const checkContext = {
      newPage: async () => {
        const page = await context.newPage();
        try {
          await page.route("**/*", route => route.request().url() === endpoint
            ? route.continue().catch(() => undefined) : route.abort("blockedbyclient").catch(() => undefined));
          return page;
        } catch { await page.close().catch(() => undefined); throw new Error("Не удалось открыть проверку IP"); }
      },
    } as BrowserContext;
    return checkProxyIP(checkContext);
  }

  async commit(runId: string): Promise<PlaybackWorkerState> {
    const run = this.match(runId); this.assertAlive(run);
    if (run.phase === "starting" || run.phase === "running") return this.state();
    if (run.phase !== "prepared") throw new PlaybackError(409, "Сначала нужно завершить подготовку прокси");
    run.phase = "starting";
    try {
      run.pool = (this.options.poolFactory ?? (options => new PlaybackViewerPool(options)))({
        allowedOrigins: [...this.allowed], assetOrigins: [...this.assets], maxSessions: this.options.capacity,
        executablePath: this.options.executablePath, launch: this.options.launch,
        perBrowser: this.options.perBrowser, concurrency: this.options.concurrency,
        proxies: run.request.assignments.map(item => ({ ...item.proxy })),
        beforeNavigate: async (context, entryId) => {
          this.assertAlive(run);
          const assignment = run.request.assignments[entryId - 1];
          if (!assignment) throw stopped();
          try {
            const ip = normalizeEgressIP(await this.contextIP(context)); this.assertAlive(run);
            const expected = run.egress.get(assignment.slot);
            if (!expected || ip !== expected.ip) {
              this.fail(run, "Выходной IP изменился перед открытием трансляции"); throw stopped();
            }
            run.egress.set(assignment.slot, { slot: assignment.slot, ip, checkedAt: this.now() });
            run.contexts.set(assignment.slot, context);
          } catch (error) {
            if (!run.abort.signal.aborted) this.fail(run, "Не удалось повторно проверить IP перед открытием трансляции");
            throw error;
          }
        },
      });
      this.assertAlive(run);
      run.pool.start({ url: run.request.url, count: run.request.assignments.length });
      this.monitor(run); this.scheduleRecheck(run);
    } catch {
      if (!run.abort.signal.aborted) this.fail(run, "Не удалось запустить видеоплееры worker");
    }
    return this.state();
  }

  private match(runId: string): Run {
    if (!workerRunId.safeParse(runId).success) throw new PlaybackError(400, "Неверный идентификатор запуска");
    if (!this.run || this.run.request.runId !== runId) throw new PlaybackError(409, "Запуск не найден на этом worker");
    return this.run;
  }
  async renew(runId: string, leaseUntil: number): Promise<PlaybackWorkerState> {
    const run = this.match(runId); this.assertAlive(run); this.assertLease(leaseUntil);
    run.request.leaseUntil = Math.max(run.request.leaseUntil, leaseUntil); this.armLease(run);
    return this.state();
  }

  private monitor(run: Run) {
    clearTimeout(run.monitorTimer);
    if (!this.alive(run) || !run.pool) return;
    const state = run.pool.state();
    if (state.failed || (!state.running && state.operation !== "starting")) { this.fail(run, "Worker потерял одну или несколько видеосессий"); return; }
    if (!state.operation && state.opened === run.request.assignments.length) run.phase = "running";
    run.monitorTimer = setTimeout(() => this.monitor(run), 250); run.monitorTimer.unref();
  }
  private scheduleRecheck(run: Run) {
    clearTimeout(run.recheckTimer);
    if (!this.alive(run)) return;
    run.recheckTimer = setTimeout(() => {
      if (!this.alive(run)) return;
      run.rechecking = this.recheck(run).finally(() => { run.rechecking = undefined; this.scheduleRecheck(run); });
    }, this.recheckInterval);
    run.recheckTimer.unref();
  }
  private async recheck(run: Run) {
    const contexts = [...run.contexts]; let next = 0;
    await Promise.all(Array.from({ length: Math.min(contexts.length, this.concurrency) }, async () => {
      while (this.alive(run)) {
        const item = contexts[next++]; if (!item) return;
        const [slot, context] = item;
        try {
          const ip = normalizeEgressIP(await this.contextIP(context)); this.assertAlive(run);
          if (ip !== run.egress.get(slot)?.ip) { this.fail(run, "Выходной IP изменился во время воспроизведения"); return; }
          run.egress.set(slot, { slot, ip, checkedAt: this.now() });
        } catch {
          if (!run.abort.signal.aborted) this.fail(run, "Не удалось подтвердить выходной IP во время воспроизведения");
          return;
        }
      }
    }));
  }

  private fail(run: Run, message: string) {
    if (this.run !== run || run.abort.signal.aborted) return;
    run.error = message; run.phase = "failed"; run.abort.abort();
    // Defer cleanup so prepareRun can assign its promise before cleanup awaits it.
    queueMicrotask(() => { void this.cleanup(run).catch(() => undefined); });
  }
  private cleanup(run: Run): Promise<void> {
    if (run.cleanup) return run.cleanup;
    clearTimeout(run.leaseTimer); clearTimeout(run.monitorTimer); clearTimeout(run.recheckTimer);
    run.abort.abort();
    run.cleanup = (async () => {
      let closeFailed = false;
      await run.pool?.close().catch(() => undefined);
      await this.closeProbes(run).catch(() => undefined);
      await run.preparing;
      await run.rechecking;
      await this.closeProbes(run);
      await run.pool?.close().catch(() => { closeFailed = true; });
      if (run.pool) run.lastPlayback = run.pool.state();
      if (closeFailed || run.lastPlayback?.running || run.lastPlayback?.contexts || run.lastPlayback?.browsers) {
        throw new Error("Не удалось подтвердить остановку видеосессий worker");
      }
      run.contexts.clear(); run.probeContexts.clear(); run.probeBrowser = undefined;
      run.pool = undefined;
    })().catch(() => {
      run.phase = "failed"; run.error = "Не удалось подтвердить остановку видеосессий worker";
      run.cleanup = undefined;
      throw new PlaybackError(503, run.error);
    });
    return run.cleanup;
  }

  async stop(runId: string): Promise<PlaybackWorkerState> {
    if (!workerRunId.safeParse(runId).success) throw new PlaybackError(400, "Неверный идентификатор запуска");
    this.remember(runId);
    const run = this.run;
    if (!run || run.request.runId !== runId) {
      if (!run || run.phase === "idle") { this.run = null; this.lastRunId = runId; }
      return this.state();
    }
    run.phase = "stopping"; run.abort.abort();
    await this.cleanup(run);
    if (this.run === run) {
      run.phase = "idle"; run.error = null; run.egress.clear(); run.request.assignments = [];
      run.fingerprint = ""; run.request.url = "";
    }
    return this.state();
  }
  async close(): Promise<void> {
    this.closed = true;
    const run = this.run;
    if (run) {
      run.abort.abort(); run.phase = "stopping"; await this.cleanup(run);
      run.phase = "idle"; run.request.assignments = []; run.egress.clear(); run.fingerprint = ""; run.request.url = "";
    }
  }
}
