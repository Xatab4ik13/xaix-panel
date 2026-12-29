import { chromium, type Browser, type BrowserContext, type LaunchOptions, type Page } from "playwright-core";
import { readFileSync, statSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { BrowserPool } from "./runtime.js";
import { allowsAsset, guardPlaybackNavigation, openPlaybackAssetGate, type PlaybackAssetGate } from "./playback-assets.js";
import { acceptPlaybackCookies } from "./playback-cookies.js";
import { PlaybackScreenshots, type ScreenshotInfo, type ScreenshotResponse } from "./playback-screenshots.js";
import { CLOSED_PROXY, parseProxyConfig, type BotProxy } from "./proxies.js";

export class PlaybackError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export type PlaybackGuest = {
  botId: number;
  status: "queued" | "opening" | "waiting" | "playing" | "failed" | "stopped";
  reason?: string;
};
export type PlaybackState = {
  guests?: PlaybackGuest[];
  enabled: boolean; running: boolean; operation: "starting" | "stopping" | null;
  url: string | null; target: number; opened: number; playing: number; stalled: number; failed: number;
  browsers: number; contexts: number; networkBytes: number; framesDecoded: number; framesDropped: number;
  sampledAt: string | null; errors: string[]; allowedOrigins: string[]; durationSeconds: number;
  videoSizes: Record<string, number>;
  proxyMode: "direct" | "per-session"; assignedProxies: number;
};
export type PlaybackOptions = {
  screenshots?: boolean;
  publicAssets?: boolean;
  cookieConsent?: boolean;
  allowedOrigins?: string[]; assetOrigins?: string[]; maxSessions?: number; perBrowser?: number;
  managedOrigins?: ReadonlySet<string>;
  concurrency?: number; sampleIntervalMs?: number; navigationTimeoutMs?: number;
  executablePath?: string; launch?: (options: LaunchOptions) => Promise<Browser>;
  viewport?: { width: number; height: number };
  proxies?: readonly BotProxy[];
  resolveProxies?: (count: number) => readonly BotProxy[] | undefined;
  beforeNavigate?: (context: BrowserContext, entryId: number) => Promise<void>;
};
export type MediaSample = {
  currentTime: number; duration: number | null; paused: boolean; ended: boolean; readyState: number;
  loop: boolean; visible: boolean; source: string; totalFrames: number; droppedFrames: number;
  width?: number; height?: number;
};
type Entry = {
  gate?: PlaybackAssetGate;
  cookieWatch?: AbortController;
  id: number; state: "queued" | "opening" | "opened" | "failed";
  browser?: Browser; context?: BrowserContext; page?: Page; media?: MediaSample;
  playing: boolean; sampleErrors: number; pageReady?: boolean; failure?: Failure;
  lastManualAt?: number;
  refreshing?: boolean;
};

// Only these messages may be exposed to the panel. Browser errors can contain credentials.
type Failure =
  | "Не удалось подготовить плеер"
  | "Не удалось открыть страницу"
  | "Видео не появилось на странице"
  | "Не удалось запустить видео"
  | "Не удаётся подтвердить воспроизведение видео"
  | "Браузер отключился"
  | "Страница плеера завершилась с ошибкой"
  | "Страница плеера закрыта";

const loopback = (hostname: string) => ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
export function permittedUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new PlaybackError(400, "Нужна корректная ссылка на трансляцию"); }
  if (url.username || url.password || !(url.protocol === "https:" || (url.protocol === "http:" && loopback(url.hostname)))) {
    throw new PlaybackError(400, "Нужна HTTPS-ссылка без встроенного пароля; HTTP доступен только для localhost");
  }
  return url;
}
export function origins(values: string[]): Set<string> {
  return new Set(values.filter(Boolean).map(value => {
    const url = permittedUrl(value.trim());
    if (url.pathname !== "/" || url.search || url.hash) throw new PlaybackError(400, "В списке разрешённых площадок нужны только origin без пути и параметров");
    return url.origin;
  }));
}
function boundedInteger(value: number, min: number, max: number, field: string) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid playback ${field}`);
  return value;
}

/** A separate ordered proxy list for playback; chat-account assignments are never read. */
export function readPlaybackProxies(file?: string): readonly BotProxy[] | undefined {
  if (!file?.trim()) return undefined;
  try {
    if (statSync(file).size > 1024 * 1024) throw new Error();
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(value) || !value.length) throw new Error();
    return [...parseProxyConfig(Object.fromEntries(value.map((item, index) => [index + 1, item]))).values()];
  } catch {
    throw new PlaybackError(400, "Не удалось прочитать PLAYBACK_PROXY_FILE: нужен непустой JSON-массив разных HTTP-прокси");
  }
}
function validatedProxies(values: readonly BotProxy[] | undefined): readonly BotProxy[] | undefined {
  if (values === undefined) return undefined;
  try {
    if (!Array.isArray(values) || !values.length) throw new Error();
    const encoded = values.map(proxy => {
      if (!proxy || typeof proxy.server !== "string"
        || proxy.username !== undefined && typeof proxy.username !== "string"
        || proxy.password !== undefined && typeof proxy.password !== "string") throw new Error();
      const url = new URL(proxy.server);
      if (url.username || url.password) throw new Error();
      url.username = encodeURIComponent(proxy.username ?? ""); url.password = encodeURIComponent(proxy.password ?? "");
      return url.href;
    });
    return [...parseProxyConfig(Object.fromEntries(encoded.map((value, index) => [index + 1, value]))).values()];
  } catch {
    throw new PlaybackError(400, "Для видеосессий нужен непустой список разных HTTP-прокси");
  }
}

/** Playback is observed from two real media samples, never inferred from a page opening. */
export function playbackDelta(previous: MediaSample | undefined, current: MediaSample) {
  if (!previous || previous.source !== current.source || current.totalFrames < previous.totalFrames) {
    return { playing: false, decoded: 0, dropped: 0 };
  }
  const total = Math.max(0, current.totalFrames - previous.totalFrames);
  const dropped = Math.max(0, current.droppedFrames - previous.droppedFrames);
  const decoded = Math.max(0, total - dropped);
  let progress = current.currentTime - previous.currentTime;
  if (progress < 0 && current.loop && current.duration && previous.currentTime <= current.duration) progress += current.duration;
  return {
    playing: current.visible && !current.paused && !current.ended && current.readyState >= 2 && progress > 0.01 && decoded > 0,
    decoded, dropped,
  };
}

async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Media sample timed out")), ms); })]);
  } finally { clearTimeout(timer); }
}

/** Browser playback workload for explicitly configured owned/authorized origins.
 * Does not create platform heartbeat reports, spoof identity, or inspect audience counters.
 */
export class PlaybackViewerPool {
  private readonly allowed: ReadonlySet<string>;
  private readonly assets: Set<string>;
  private readonly maxSessions: number;
  private readonly perBrowser: number;
  private readonly concurrency: number;
  private readonly interval: number;
  private readonly navigationTimeout: number;
  private proxies: readonly BotProxy[] | undefined;
  private pool: BrowserPool | null = null;
  private entries: Entry[] = [];
  private stoppedGuests: PlaybackGuest[] = [];
  private readonly screenshots?: PlaybackScreenshots;
  private manualCaptures = 0;
  private epoch = 0;
  private running = false;
  private closed = false;
  private operation: PlaybackState["operation"] = null;
  private displayUrl: string | null = null;
  private target = 0;
  private startedAt = 0;
  private endedAt = 0;
  private networkBytes = 0;
  private framesDecoded = 0;
  private framesDropped = 0;
  private sampledAt: string | null = null;
  private lastSampleAt = 0;
  private errors: string[] = [];
  private work: Promise<void> = Promise.resolve();
  private sampling: Promise<PlaybackState> | null = null;
  private stopping: Promise<PlaybackState> | null = null;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private options: PlaybackOptions = {}) {
    this.allowed = options.managedOrigins ?? origins(options.allowedOrigins ?? []);
    if (options.screenshots) this.screenshots = new PlaybackScreenshots(this.allowed);
    this.assets = origins(options.assetOrigins ?? []);
    this.maxSessions = boundedInteger(options.maxSessions ?? 100, 1, 100, "maxSessions");
    this.perBrowser = boundedInteger(options.perBrowser ?? 10, 1, 20, "perBrowser");
    this.concurrency = boundedInteger(options.concurrency ?? 3, 1, 4, "concurrency");
    this.interval = boundedInteger(options.sampleIntervalMs ?? 2000, 250, 60_000, "sampleIntervalMs");
    this.navigationTimeout = boundedInteger(options.navigationTimeoutMs ?? 30_000, 100, 60_000, "navigationTimeoutMs");
    this.proxies = validatedProxies(options.proxies);
    if (options.viewport) {
      boundedInteger(options.viewport.width, 320, 1920, "viewport width");
      boundedInteger(options.viewport.height, 240, 1080, "viewport height");
    }
  }

  screenshotState() {
    return this.screenshots?.state() ?? { runId: null, items: [] };
  }

  private capture(entry: Entry, kind: ScreenshotInfo["kind"], epoch: number) {
    const page = entry.page;
    if (!page || !this.screenshots) return Promise.resolve(false);
    return this.screenshots.capture(page, entry.id, kind, () =>
      this.current(epoch) && entry.page === page && (kind === "error" || entry.state !== "failed"));
  }

  private async watchCookies(entry: Entry, page: Page, epoch: number) {
    const watch = new AbortController();
    entry.cookieWatch = watch;
    const clicked = await acceptPlaybackCookies(page, this.allowed, watch.signal, this.navigationTimeout);
    if (clicked && this.screenshots) {
      // Let the banner fade out without holding up the player.
      await delay(300, undefined, { signal: watch.signal, ref: false }).catch(() => undefined);
      if (this.entryCurrent(entry, epoch) && entry.lastManualAt === undefined) {
        await this.capture(entry, "entry", epoch);
      }
    }
    entry.cookieWatch = undefined;
  }

  async screenshot(runId: string, botId: number, refresh: boolean): Promise<ScreenshotResponse> {
    const shots = this.screenshots;
    if (!shots || !shots.matches(runId)) throw new PlaybackError(409, "Запуск изменился. Обнови список гостей.");
    if (refresh) {
      const entry = this.entries[botId - 1];
      if (!this.running || !entry?.pageReady || !entry.page || entry.page.isClosed() || entry.state === "failed") {
        throw new PlaybackError(409, "Страница гостя уже закрыта или ещё не открылась.");
      }
      if (entry.refreshing || this.manualCaptures >= 2 ||
          (entry.lastManualAt !== undefined && Date.now() - entry.lastManualAt < 1_000)) {
        throw new PlaybackError(429, "Дождись завершения съёмки и повтори через секунду.");
      }
      entry.lastManualAt = Date.now();
      entry.refreshing = true;
      this.manualCaptures++;
      try {
        const saved = await this.capture(entry, "manual", this.epoch);
        if (!shots.matches(runId) || !this.running || entry.failure) {
          throw new PlaybackError(409, "Состояние гостя изменилось. Обнови список гостей.");
        }
        if (!saved) throw new PlaybackError(503, "Не удалось обновить снимок. Попробуй ещё раз.");
      } finally {
        this.manualCaptures--;
        entry.refreshing = false;
      }
    }
    const frame = shots.read(botId);
    if (!frame) throw new PlaybackError(404, "У этого гостя пока нет снимка.");
    return frame;
  }

  /** Only the local controller has a one-to-one mapping between entries and guest numbers. */
  guestStates(): PlaybackGuest[] {
    if (!this.entries.length) return this.stoppedGuests.map(guest => ({ ...guest }));
    return this.entries.map((entry): PlaybackGuest => {
      const botId = entry.id;
      if (entry.state === "failed") return { botId, status: "failed", reason: entry.failure };
      if (!this.running) return { botId, status: "stopped" };
      if (entry.state === "queued") return { botId, status: "queued" };
      if (entry.state === "opening") return { botId, status: entry.pageReady ? "waiting" : "opening" };
      if (!entry.page || entry.page.isClosed()) return { botId, status: "failed", reason: "Страница плеера закрыта" };
      return { botId, status: entry.playing ? "playing" : "waiting" };
    });
  }

  state(): PlaybackState {
    const opened = this.entries.filter(entry => entry.state === "opened" && entry.page && !entry.page.isClosed());
    const playing = opened.filter(entry => entry.playing).length;
    const videoSizes: Record<string, number> = {};
    for (const entry of opened) if (entry.media?.width && entry.media.height) {
      const key = `${entry.media.width}x${entry.media.height}`; videoSizes[key] = (videoSizes[key] ?? 0) + 1;
    }
    return {
      enabled: this.allowed.size > 0, running: this.running, operation: this.operation, url: this.displayUrl,
      target: this.target, opened: opened.length, playing, stalled: opened.length - playing,
      failed: this.entries.filter(entry => entry.state === "failed").length,
      browsers: this.pool?.snapshot.browsers ?? 0,
      contexts: this.entries.filter(entry => entry.context).length,
      networkBytes: this.networkBytes, framesDecoded: this.framesDecoded, framesDropped: this.framesDropped,
      sampledAt: this.sampledAt, errors: [...this.errors], allowedOrigins: [...this.allowed],
      videoSizes,
      proxyMode: this.proxies ? "per-session" : "direct", assignedProxies: this.proxies ? this.target : 0,
      durationSeconds: this.startedAt ? Math.max(0, ((this.running ? Date.now() : this.endedAt) - this.startedAt) / 1000) : 0,
    };
  }

  start(input: { url: string; count: number }): PlaybackState {
    if (this.closed) throw new PlaybackError(409, "Управление видеоплеерами остановлено");
    if (!this.allowed.size) throw new PlaybackError(409, "Сначала добавьте разрешённую площадку.");
    if (this.running || this.operation) throw new PlaybackError(409, "Сначала остановите текущие видеоплееры");
    if (!Number.isSafeInteger(input.count) || input.count < 1 || input.count > this.maxSessions) throw new PlaybackError(400, `Укажите от 1 до ${this.maxSessions} видеоплееров`);
    const url = permittedUrl(input.url);
    if (!this.allowed.has(url.origin)) throw new PlaybackError(400, "Этой площадки нет в списке разрешённых.");
    if (this.options.resolveProxies) this.proxies = validatedProxies(this.options.resolveProxies(input.count));
    if (this.proxies && this.proxies.length < input.count) throw new PlaybackError(400, `Для ${input.count} видеосессий нужно столько же назначений прокси; в списке ${this.proxies.length}`);
    const epoch = ++this.epoch;
    this.screenshots?.reset(true);
    this.stoppedGuests = [];
    this.entries = Array.from({ length: input.count }, (_, index) => ({ id: index + 1, state: "queued", playing: false, sampleErrors: 0 }));
    this.running = true; this.operation = "starting"; this.target = input.count;
    this.displayUrl = url.origin + url.pathname;
    this.startedAt = Date.now(); this.endedAt = 0; this.sampledAt = null; this.lastSampleAt = 0;
    this.networkBytes = this.framesDecoded = this.framesDropped = 0; this.errors = [];
    const publicAssets = this.options.publicAssets === true && url.protocol === "https:";
    const launch = this.options.launch ?? (launchOptions => chromium.launch(launchOptions));
    const pool = this.pool = new BrowserPool(Math.ceil(this.maxSessions / this.perBrowser), this.perBrowser, () => launch({
      headless: true, timeout: this.navigationTimeout,
      args: ["--mute-audio", ...(publicAssets ? ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"] : [])],
      ...(this.proxies || publicAssets ? { proxy: { ...CLOSED_PROXY } } : {}),
      ...(this.options.executablePath ? { executablePath: this.options.executablePath } : {}),
    }), ids => {
      if (epoch !== this.epoch) return;
      for (const id of ids) { const entry = this.entries.find(item => item.id === id); if (entry) void this.fail(entry, "Браузер отключился", epoch); }
    });
    let next = 0;
    this.work = Promise.all(Array.from({ length: this.concurrency }, async () => {
      while (epoch === this.epoch && this.running) {
        const entry = this.entries[next++]; if (!entry) break;
        await this.open(entry, url.href, pool, epoch, publicAssets);
      }
    })).then(() => {
      if (epoch === this.epoch && this.running) this.operation = null;
    }).catch(() => {
      if (epoch === this.epoch) { this.errors.push("Не удалось завершить очередь запуска"); this.operation = null; }
    });
    this.schedule(epoch);
    return this.state();
  }

  private current(epoch: number) { return epoch === this.epoch && this.running; }
  private entryCurrent(entry: Entry, epoch: number) { return this.current(epoch) && entry.state !== "failed"; }
  private async release(entry: Entry, pool = this.pool) {
    entry.cookieWatch?.abort();
    const context = entry.context; entry.context = undefined; entry.page = undefined; entry.playing = false;
    const gate = entry.gate; entry.gate = undefined;
    await Promise.all([context?.close().catch(() => undefined), gate?.close()]);
    if (entry.browser) pool?.release(entry.id, entry.browser);
    entry.browser = undefined;
  }
  private async fail(entry: Entry, message: Failure, epoch: number) {
    if (!this.current(epoch) || entry.state === "failed") return;
    entry.state = "failed"; entry.playing = false; entry.failure = message;
    entry.cookieWatch?.abort();
    if (this.errors.length < 20) this.errors.push(`Плеер ${entry.id}: ${message}`);
    if (this.screenshots) await this.capture(entry, "error", epoch);
    await this.release(entry);
  }

  private async open(entry: Entry, url: string, pool: BrowserPool, epoch: number, publicAssets: boolean) {
    entry.state = "opening";
    let failure: Failure = "Не удалось подготовить плеер";
    try {
      entry.browser = await pool.acquire(entry.id);
      if (!this.entryCurrent(entry, epoch)) return;
      const upstream = this.proxies?.[entry.id - 1];
      if (publicAssets) {
        entry.gate = await openPlaybackAssetGate(this.allowed, this.assets, upstream);
        if (!this.entryCurrent(entry, epoch)) return;
      }
      // For the local gate, only our CDP handler may answer its challenge.
      // Playwright's general HTTP credentials could also be offered to a site.
      const proxy = entry.gate ? { server: entry.gate.proxy.server } : upstream;
      entry.context = await entry.browser.newContext({
        viewport: this.options.viewport ?? { width: 800, height: 600 }, serviceWorkers: "block", acceptDownloads: false,
        ...(proxy ? { proxy: { ...proxy, bypass: "<-loopback>" } } : {}),
      });
      if (!this.entryCurrent(entry, epoch)) return;
      const context = entry.context;
      await this.options.beforeNavigate?.(context, entry.id);
      if (!this.entryCurrent(entry, epoch)) return;
      if (!publicAssets) await context.route("**/*", async route => {
        let allowed = false;
        try {
          const request = route.request(), parsed = permittedUrl(request.url());
          const mainNavigation = request.isNavigationRequest() && request.frame().parentFrame() === null;
          allowed = this.allowed.has(parsed.origin) || (!mainNavigation && this.assets.has(parsed.origin));
        } catch { /* Invalid schemes and unsupported requests are denied. */ }
        if (allowed && this.current(epoch)) await route.continue().catch(() => undefined);
        else await route.abort("blockedbyclient").catch(() => undefined);
      });
      await context.routeWebSocket("**/*", socket => {
        try {
          const parsed = new URL(socket.url());
          parsed.protocol = parsed.protocol === "wss:" ? "https:" : parsed.protocol === "ws:" ? "http:" : parsed.protocol;
          const target = permittedUrl(parsed.href);
          const allowed = publicAssets ? allowsAsset(target, this.allowed, this.assets)
            : this.allowed.has(target.origin) || this.assets.has(target.origin);
          if (this.current(epoch) && allowed) { socket.connectToServer(); return; }
        } catch { /* Block unsupported WebSocket origins. */ }
        void socket.close({ code: 1008, reason: "Origin not allowed" });
      });
      // tsx/esbuild can emit this helper into serialized browser functions.
      await context.addInitScript("window.__name = window.__name || ((value) => value)");
      if (!this.entryCurrent(entry, epoch)) return;
      entry.page = await context.newPage();
      const page = entry.page;
      page.on("popup", popup => { void popup.close().catch(() => undefined); });
      page.on("crash", () => { void this.fail(entry, "Страница плеера завершилась с ошибкой", epoch); });
      page.on("close", () => { if (this.current(epoch) && entry.state !== "failed") void this.fail(entry, "Страница плеера закрыта", epoch); });
      const cdp = await context.newCDPSession(page);
      if (publicAssets) {
        if (!entry.gate || !this.entryCurrent(entry, epoch)) return;
        await guardPlaybackNavigation(cdp, this.allowed, this.assets, entry.gate, () => this.entryCurrent(entry, epoch));
      }
      await cdp.send("Network.enable");
      await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
      cdp.on("Network.loadingFinished", event => {
        if (this.current(epoch) && Number.isFinite(event.encodedDataLength)) this.networkBytes += Math.max(0, event.encodedDataLength);
      });
      if (!this.entryCurrent(entry, epoch)) return;
      failure = "Не удалось открыть страницу";
      const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: this.navigationTimeout });
      if (response && !response.ok()) throw new Error("Navigation response failed");
      entry.pageReady = true;
      if (this.screenshots) await this.capture(entry, "entry", epoch);
      if (!this.entryCurrent(entry, epoch)) return;
      if (this.options.cookieConsent) void this.watchCookies(entry, page, epoch);
      failure = "Видео не появилось на странице";
      await page.locator("video").first().waitFor({ state: "visible", timeout: this.navigationTimeout });
      failure = "Не удалось запустить видео";
      await within(page.evaluate(async () => {
        const videos = Array.from(document.querySelectorAll("video"));
        const video = videos.find(item => { const box = item.getBoundingClientRect(); return box.width > 0 && box.height > 0; });
        if (!video) throw new Error("Visible video missing");
        if (video.paused) {
          try { await video.play(); }
          catch { video.muted = true; await video.play(); }
        }
      }), this.navigationTimeout);
      if (!this.entryCurrent(entry, epoch)) return;
      entry.state = "opened";
    } catch {
      await this.fail(entry, failure, epoch);
    } finally {
      if (!this.entryCurrent(entry, epoch)) await this.release(entry, pool);
    }
  }

  private schedule(epoch: number) {
    clearTimeout(this.timer);
    if (!this.current(epoch)) return;
    this.timer = setTimeout(() => { void this.sample().finally(() => this.schedule(epoch)); }, this.interval);
    this.timer.unref();
  }

  sample(): Promise<PlaybackState> {
    if (this.sampling) return this.sampling;
    // A caller and the background timer can arrive almost together. Do not turn
    // a healthy player into a stall just because only a few ms have elapsed.
    if (Date.now() - this.lastSampleAt < 250) return Promise.resolve(this.state());
    const epoch = this.epoch;
    this.sampling = this.sampleNow(epoch).finally(() => { this.sampling = null; });
    return this.sampling;
  }
  private async sampleNow(epoch: number): Promise<PlaybackState> {
    if (!this.current(epoch)) return this.state();
    await Promise.all(this.entries.filter(entry => entry.state === "opened" && entry.page).map(async entry => {
      try {
        const media = await within(entry.page!.evaluate(() => {
          const video = Array.from(document.querySelectorAll("video")).find(item => { const box = item.getBoundingClientRect(); return box.width > 0 && box.height > 0; });
          if (!video) throw new Error("Visible video missing");
          const quality = video.getVideoPlaybackQuality();
          const box = video.getBoundingClientRect();
          const style = getComputedStyle(video);
          return {
            currentTime: video.currentTime, duration: Number.isFinite(video.duration) ? video.duration : null,
            paused: video.paused, ended: video.ended, readyState: video.readyState, loop: video.loop,
            visible: box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none",
            source: video.currentSrc, totalFrames: quality.totalVideoFrames, droppedFrames: quality.droppedVideoFrames,
            width: video.videoWidth, height: video.videoHeight,
          };
        }), 5000);
        if (!this.current(epoch) || entry.state !== "opened") return;
        const delta = playbackDelta(entry.media, media);
        this.framesDecoded += delta.decoded; this.framesDropped += delta.dropped;
        entry.media = media; entry.playing = delta.playing; entry.sampleErrors = 0;
      } catch {
        if (!this.current(epoch)) return;
        entry.playing = false;
        if (++entry.sampleErrors >= 3) await this.fail(entry, "Не удаётся подтвердить воспроизведение видео", epoch);
      }
    }));
    if (this.current(epoch)) { this.lastSampleAt = Date.now(); this.sampledAt = new Date(this.lastSampleAt).toISOString(); }
    return this.state();
  }

  stop(): Promise<PlaybackState> {
    if (this.stopping) return this.stopping;
    this.epoch++; this.running = false; this.operation = "stopping"; this.endedAt = Date.now();
    clearTimeout(this.timer);
    const pool = this.pool;
    this.stopping = (async () => {
      await Promise.all([pool?.close(), ...this.entries.map(entry => this.release(entry, pool))]);
      await this.work; await this.sampling;
      // A context/launch completing after the first close is fenced and released by open().
      await pool?.close();
      if (this.entries.length) this.stoppedGuests = this.guestStates();
      this.entries = []; this.pool = null; this.target = 0; this.operation = null;
      return this.state();
    })().finally(() => { this.stopping = null; });
    return this.stopping;
  }
  async close() { this.closed = true; await this.stop(); this.screenshots?.reset(); }
}
