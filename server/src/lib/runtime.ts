import type { Browser } from "playwright-core";

export class RuntimeBusyError extends Error { name = "RuntimeBusyError"; }

export class SerialGate {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const job = this.tail.then(fn, fn);
    this.tail = job.catch(() => undefined);
    return job;
  }
}

/** Ограниченная очередь; snapshot.joining включает уже зарезервированные слоты. */
export class JoinQueue {
  private pending: number[] = [];
  private active = new Map<number, number>();
  private stopped = false;
  private generation = 0;
  private scheduled: object | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private lastStart = 0;
  constructor(private concurrency: number, private delay: number,
    private capacity: () => boolean, private task: (id: number) => Promise<void>,
    private error: (e: unknown) => void = () => {}) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError("concurrency must be a positive integer");
    if (!Number.isFinite(delay) || delay < 0) throw new RangeError("delay must be nonnegative");
  }
  get snapshot() { return { queued: this.pending.length, joining: this.active.size }; }
  enqueue(id: number, repeatAfterActive = false) {
    if ((!repeatAfterActive && this.active.get(id) === this.generation) || this.pending.includes(id)) return;
    this.pending.push(id);
    this.wake();
  }
  remove(id: number) { this.pending = this.pending.filter(n => n !== id); }
  pause() { this.stopped = true; clearTimeout(this.timer); this.timer = undefined; }
  resume() { this.stopped = false; this.wake(); }
  clear() {
    this.generation++; this.pending = []; this.scheduled = null;
    this.lastStart = 0; this.pause();
  }
  private report(error: unknown) { try { this.error(error); } catch { /* reporter must not stall the queue */ } }
  wake() {
    if (this.stopped || this.timer || this.scheduled) return;
    const token = {};
    const generation = this.generation;
    this.scheduled = token;
    queueMicrotask(() => {
      if (this.scheduled !== token) return;
      this.scheduled = null;
      if (generation !== this.generation || this.stopped) return;
      this.drain();
    });
  }
  private drain() {
    while (!this.stopped && !this.timer && this.active.size < this.concurrency) {
      const index = this.pending.findIndex(id => !this.active.has(id));
      if (index < 0) return;
      try { if (!this.capacity()) return; } catch (error) { this.report(error); return; }
      const wait = Math.max(0, this.lastStart + this.delay - Date.now());
      if (wait) {
        this.timer = setTimeout(() => { this.timer = undefined; this.wake(); }, wait);
        return;
      }
      const id = this.pending.splice(index, 1)[0]!;
      const generation = this.generation;
      // Слот резервируется до вызова task и до следующего capacity().
      this.active.set(id, generation); this.lastStart = Date.now();
      let work: Promise<void>;
      try { work = Promise.resolve(this.task(id)); }
      catch (error) { work = Promise.reject(error); }
      void work.then(() => this.finished(id, generation), error => {
        if (generation === this.generation) this.report(error);
        this.finished(id, generation);
      });
    }
  }
  private finished(id: number, generation: number) {
    if (this.active.get(id) === generation) this.active.delete(id);
    // Старое завершение только освобождает слот; оно не возвращает старый ID в очередь.
    this.wake();
  }
}

type Worker = { browser: Browser; bots: Set<number>; epoch: number };
export class BrowserPool {
  private workers = new Set<Worker>();
  private gate = new SerialGate();
  private epoch = 0;
  private versions = new Map<number, number>();
  constructor(private maxBrowsers: number, private perBrowser: number,
    private launch: () => Promise<Browser>, private lost: (ids: number[]) => void) {
    if (![maxBrowsers, perBrowser].every(n => Number.isSafeInteger(n) && n > 0)) throw new RangeError("Browser capacity must be positive integers");
  }
  get snapshot() {
    return { browsers: this.workers.size, contexts: [...this.workers].reduce((n,w) => n+w.bots.size,0), maxBrowsers: this.maxBrowsers, perBrowser: this.perBrowser };
  }
  async acquire(id: number): Promise<Browser> {
    const epoch = this.epoch, version = this.versions.get(id) ?? 0;
    const cancelled = () => epoch !== this.epoch || version !== (this.versions.get(id) ?? 0);
    return this.gate.run(async () => {
      if (cancelled()) throw new Error("Запуск отменён");
      // Удаляем отключённые воркеры даже если событие disconnected запаздывает.
      for (const candidate of [...this.workers]) if (!candidate.browser.isConnected()) this.disconnected(candidate);
      if (cancelled()) throw new Error("Запуск отменён");
      let worker = [...this.workers].find(w => w.bots.has(id));
      if (worker) return worker.browser;
      worker = [...this.workers].find(w => w.bots.size < this.perBrowser);
      if (!worker) {
        if (this.workers.size >= this.maxBrowsers) throw new Error("Достигнут лимит браузерных контекстов");
        const browser = await this.launch();
        if (cancelled() || !browser.isConnected()) {
          await browser.close().catch(() => undefined);
          throw new Error(cancelled() ? "Запуск отменён" : "Браузер отключён");
        }
        worker = { browser, bots: new Set(), epoch };
        const captured = worker;
        this.workers.add(worker);
        browser.on("disconnected", () => this.disconnected(captured));
      }
      if (cancelled() || !this.workers.has(worker) || !worker.browser.isConnected()) throw new Error("Запуск отменён или браузер отключён");
      worker.bots.add(id);
      return worker.browser;
    });
  }
  private disconnected(worker: Worker) {
    if (!this.workers.delete(worker) || worker.epoch !== this.epoch) return;
    const ids = [...worker.bots]; worker.bots.clear();
    if (ids.length) this.lost(ids);
  }
  /** browser защищает новое назначение от запоздалого release старого воркера. */
  release(id: number, browser?: Browser) {
    if (!browser) this.versions.set(id, (this.versions.get(id) ?? 0) + 1);
    for (const worker of this.workers) if (!browser || worker.browser === browser) worker.bots.delete(id);
  }
  async close() {
    this.epoch++;
    const old = [...this.workers]; this.workers.clear(); this.versions.clear();
    // Не ждём незавершённый launch: его результат будет закрыт по проверке epoch.
    await Promise.all(old.map(worker => worker.browser.close().catch(() => undefined)));
  }
}

export function envInt(name: string, fallback: number, min: number, max: number) {
  const n = Number(process.env[name] ?? fallback);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback;
}
