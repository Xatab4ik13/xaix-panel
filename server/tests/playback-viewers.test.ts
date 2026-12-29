import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Browser, BrowserContext, BrowserContextOptions, LaunchOptions, Page } from "playwright-core";
import { PlaybackError, PlaybackViewerPool, playbackDelta, readPlaybackProxies, type MediaSample } from "../src/lib/playback-viewers.js";

const origin = "http://127.0.0.1:4100";
const fixture = (): MediaSample => ({ currentTime: 1, duration: 10, paused: false, ended: false, readyState: 4, loop: true, visible: true, source: "blob:owned-video", totalFrames: 30, droppedFrames: 0 });
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
async function until(check: () => boolean) { for (let attempt = 0; attempt < 100; attempt++) { if (check()) return; await settle(); } assert.fail("Condition not reached"); }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

class FakePage extends EventEmitter {
  closed = false;
  media = fixture();
  gotoUrl: string | null = null;
  isClosed() { return this.closed; }
  async goto(url: string) { this.gotoUrl = url; return { ok: () => true }; }
  locator() { return { first: () => ({ waitFor: async () => undefined }) }; }
  async evaluate(fn: Function) { return fn.toString().includes("getVideoPlaybackQuality") ? { ...this.media } : undefined; }
  closeNow() { if (!this.closed) { this.closed = true; this.emit("close"); } }
}
class FakeContext {
  constructor(readonly options?: BrowserContextOptions) {}
  page = new FakePage();
  cdp = Object.assign(new EventEmitter(), { send: async (_method: string, _arg?: unknown) => undefined });
  closed = false;
  routeHandler: (route: unknown) => Promise<void> = async () => undefined;
  socketHandler: (socket: unknown) => void = () => undefined;
  async route(_pattern: string, handler: (route: unknown) => Promise<void>) { this.routeHandler = handler; }
  async routeWebSocket(_pattern: string, handler: (socket: unknown) => void) { this.socketHandler = handler; }
  async addInitScript() {}
  async newPage() { return this.page as unknown as Page; }
  async newCDPSession() { return this.cdp; }
  async close() { this.closed = true; this.page.closeNow(); }
}
class FakeBrowser extends EventEmitter {
  connected = true;
  contexts: FakeContext[] = [];
  isConnected() { return this.connected; }
  async newContext(options?: BrowserContextOptions) { const context = new FakeContext(options); this.contexts.push(context); return context as unknown as BrowserContext; }
  async close() { this.connected = false; await Promise.all(this.contexts.map(context => context.close())); this.emit("disconnected"); }
}
function harness(extra: ConstructorParameters<typeof PlaybackViewerPool>[0] = {}) {
  const browsers: FakeBrowser[] = [];
  const pool = new PlaybackViewerPool({ allowedOrigins: [origin], sampleIntervalMs: 60_000,
    launch: async () => { const browser = new FakeBrowser(); browsers.push(browser); return browser as unknown as Browser; }, ...extra });
  return { pool, browsers };
}

test("playback observation requires moving time and decoded frames, handles loops and source resets", () => {
  const initial = fixture();
  assert.equal(playbackDelta(undefined, initial).playing, false);
  assert.equal(playbackDelta(initial, initial).playing, false);
  assert.equal(playbackDelta(initial, { ...initial, currentTime: 2 }).playing, false);
  assert.equal(playbackDelta(initial, { ...initial, totalFrames: 60 }).playing, false);
  assert.deepEqual(playbackDelta(initial, { ...initial, currentTime: 2, totalFrames: 60, droppedFrames: 2 }), { playing: true, decoded: 28, dropped: 2 });
  assert.equal(playbackDelta({ ...initial, currentTime: 9.8 }, { ...initial, currentTime: 0.8, totalFrames: 60 }).playing, true);
  for (const change of [{ paused: true }, { visible: false }, { readyState: 1 }, { ended: true }, { source: "different" }]) {
    assert.equal(playbackDelta(initial, { ...initial, currentTime: 2, totalFrames: 60, ...change }).playing, false);
  }
  assert.equal(playbackDelta(initial, { ...initial, currentTime: 2, totalFrames: 10 }).playing, false);
  assert.equal(playbackDelta(initial, { ...initial, currentTime: 2, totalFrames: 60, droppedFrames: 30 }).playing, false);
});

test("disabled by default; only explicit origins, valid protocols and bounded counts are admitted", async () => {
  const disabled = new PlaybackViewerPool();
  assert.equal(disabled.state().enabled, false);
  assert.throws(() => disabled.start({ url: origin, count: 1 }), error => error instanceof PlaybackError && error.status === 409);
  await disabled.close();
  for (const value of ["http://example.test", "https://user:secret@example.test", "https://example.test/path", "https://example.test/?token=secret", "file:///tmp/video"]) {
    assert.throws(() => new PlaybackViewerPool({ allowedOrigins: [value] }));
  }
  const { pool, browsers } = harness();
  for (const url of ["https://external.test", "http://user:secret@127.0.0.1:4100", "http://127.0.0.1:4100.evil.test", "file:///tmp/video"]) assert.throws(() => pool.start({ url, count: 1 }));
  for (const count of [0, -1, 101, 1.5, NaN]) assert.throws(() => pool.start({ url: origin, count }));
  assert.equal(browsers.length, 0);
  await pool.close();
});

test("isolated contexts obey per-browser capacity; opened is not playing; media/network samples are reported", async t => {
  const { pool, browsers } = harness({ perBrowser: 2, concurrency: 2 }); t.after(() => pool.close());
  const admitted = pool.start({ url: `${origin}/stream?token=do-not-publish#test`, count: 5 });
  assert.equal(admitted.operation, "starting"); assert.equal(admitted.playing, 0);
  assert.equal(admitted.url, `${origin}/stream`);
  assert.throws(() => pool.start({ url: origin, count: 1 }), error => error instanceof PlaybackError && error.status === 409);
  await until(() => pool.state().operation === null);
  assert.deepEqual(browsers.map(browser => browser.contexts.length), [2, 2, 1]);
  assert.equal(pool.state().opened, 5); assert.equal(pool.state().contexts, 5); assert.equal(pool.state().playing, 0);
  await pool.sample();
  assert.equal(pool.state().playing, 0);
  assert.deepEqual(pool.guestStates().map(row => row.status), Array(5).fill("waiting"));
  const contexts = browsers.flatMap(browser => browser.contexts);
  for (const context of contexts) { context.page.media.currentTime = 2; context.page.media.totalFrames = 60; context.cdp.emit("Network.loadingFinished", { encodedDataLength: 1234 }); }
  await delay(260);
  const active = await pool.sample();
  assert.equal(active.playing, 5); assert.equal(active.stalled, 0); assert.equal(active.framesDecoded, 150); assert.equal(active.networkBytes, 6170);
  assert.deepEqual(pool.guestStates().map(row => row.status), Array(5).fill("playing"));
  assert.ok(!("guests" in active), "worker metrics retain their existing shape");
  assert.equal((await pool.sample()).playing, 5); // A simultaneous poll reuses observation, not a zero-time delta.
  contexts[0].page.media.paused = true;
  for (const context of contexts) { context.page.media.currentTime = 3; context.page.media.totalFrames = 90; }
  await delay(260);
  assert.equal((await pool.sample()).playing, 4);
  assert.equal(pool.guestStates().filter(row => row.status === "playing").length, 4);
  assert.equal(pool.guestStates().filter(row => row.status === "waiting").length, 1);
  const stopped = await pool.stop();
  assert.deepEqual(pool.guestStates().map(row => row.status), Array(5).fill("stopped"));
  assert.equal(stopped.target, 0); assert.equal(stopped.opened, 0); assert.equal(stopped.contexts, 0); assert.equal(stopped.browsers, 0);
  assert.ok(contexts.every(context => context.closed)); assert.ok(browsers.every(browser => !browser.connected));
  pool.start({ url: origin, count: 1 }); await until(() => pool.state().operation === null);
  assert.deepEqual(pool.guestStates(), [{ botId: 1, status: "waiting" }]);
  assert.equal(pool.state().contexts, 1); assert.equal(pool.state().framesDecoded, 0);
  contexts[0].cdp.emit("Network.loadingFinished", { encodedDataLength: 9999 });
  assert.equal(pool.state().networkBytes, 0); // Late events from the previous run are fenced.
});

test("local guest rows keep slot order, distinguish page and video failures, and omit private details", async t => {
  const waitingForVideo = deferred<void>();
  const { pool } = harness({
    concurrency: 1,
    beforeNavigate: async (context, slot) => {
      const page = (context as unknown as FakeContext).page;
      const cause = new Error("https://private.example/stream?key=private-password");
      if (slot === 1) page.goto = async () => { throw cause; };
      if (slot === 2) page.locator = () => ({ first: () => ({ waitFor: async () => {
        await waitingForVideo.promise; throw cause;
      } }) });
      if (slot === 3) page.evaluate = async () => { throw cause; };
    },
  });
  t.after(async () => { waitingForVideo.resolve(); await pool.close(); });
  assert.deepEqual(pool.guestStates(), []);
  pool.start({ url: origin, count: 4 });
  assert.deepEqual(pool.guestStates().map(row => row.status), ["opening", "queued", "queued", "queued"]);
  await until(() => pool.guestStates()[1].status === "waiting");
  assert.deepEqual(pool.guestStates().map(row => row.status), ["failed", "waiting", "queued", "queued"]);
  waitingForVideo.resolve();
  await until(() => pool.state().operation === null);
  const failures = [
    { botId: 1, status: "failed", reason: "Не удалось открыть страницу" },
    { botId: 2, status: "failed", reason: "Видео не появилось на странице" },
    { botId: 3, status: "failed", reason: "Не удалось запустить видео" },
  ];
  assert.deepEqual(pool.guestStates(), [...failures, { botId: 4, status: "waiting" }]);
  assert.doesNotMatch(JSON.stringify(pool.state().errors), /private-password|private\.example/);
  await pool.stop();
  assert.equal(pool.state().target, 0);
  const final = [...failures, { botId: 4, status: "stopped" }];
  assert.deepEqual(pool.guestStates(), final);
  pool.guestStates()[0].status = "playing";
  await pool.stop();
  assert.deepEqual(pool.guestStates(), final);
  pool.start({ url: origin, count: 1 });
  assert.deepEqual(pool.guestStates(), [{ botId: 1, status: "opening" }]);
});

test("stop cancels a pending browser launch and closes its late result; close disables admission", async () => {
  const launch = deferred<Browser>(), browser = new FakeBrowser();
  const { pool } = harness({ launch: () => launch.promise });
  pool.start({ url: origin, count: 100 });
  await settle();
  const stopping = pool.stop();
  assert.equal(pool.state().operation, "stopping");
  assert.throws(() => pool.start({ url: origin, count: 1 }), /остановите/);
  launch.resolve(browser as unknown as Browser);
  const stopped = await stopping;
  assert.equal(browser.connected, false); assert.equal(browser.contexts.length, 0);
  assert.equal(stopped.browsers, 0); assert.equal(stopped.contexts, 0);
  await pool.close();
  assert.throws(() => pool.start({ url: origin, count: 1 }), /остановлено/);
});

test("a context created after stop is closed before stop resolves", async () => {
  const browser = new FakeBrowser(), context = new FakeContext();
  const pending = deferred<BrowserContext>(), entered = deferred<void>();
  browser.newContext = async () => { entered.resolve(); return pending.promise; };
  const { pool } = harness({ launch: async () => browser as unknown as Browser });
  pool.start({ url: origin, count: 1 });
  await entered.promise;
  const stopping = pool.stop(); pending.resolve(context as unknown as BrowserContext);
  await stopping;
  assert.equal(context.closed, true); assert.equal(pool.state().contexts, 0);
  await pool.close();
});

test("network allowlist blocks other origins and asset-origin top navigation, including WebSocket redirects", async t => {
  const { pool, browsers } = harness({ assetOrigins: ["https://cdn.owned.test"] }); t.after(() => pool.close());
  pool.start({ url: origin, count: 1 }); await until(() => pool.state().operation === null);
  const context = browsers[0].contexts[0];
  const decisions: string[] = [];
  for (const [url, navigation] of [[`${origin}/stream`, true], ["https://cdn.owned.test/a.m4s", false], ["https://cdn.owned.test/stream", true], ["https://other.test/video", false], ["http://127.0.0.1:9999/private", false]] as const) {
    await context.routeHandler({ request: () => ({ url: () => url, isNavigationRequest: () => navigation, frame: () => ({ parentFrame: () => null }) }),
      continue: async () => { decisions.push("allow"); }, abort: async () => { decisions.push("deny"); } });
  }
  assert.deepEqual(decisions, ["allow", "allow", "deny", "deny", "deny"]);
  for (const url of ["wss://cdn.owned.test/socket", "wss://other.test/socket"]) {
    context.socketHandler({ url: () => url, connectToServer: () => { decisions.push("ws-allow"); }, close: async () => { decisions.push("ws-deny"); } });
  }
  assert.deepEqual(decisions.slice(-2), ["ws-allow", "ws-deny"]);
});

test("launch errors do not leak URLs or secrets; crashed pages become failed and release contexts", async () => {
  const denied = harness({ launch: async () => { throw new Error("https://secret.test/?api_key=private-password"); } }).pool;
  denied.start({ url: origin, count: 1 }); await until(() => denied.state().operation === null);
  assert.equal(denied.state().failed, 1); assert.doesNotMatch(JSON.stringify(denied.state()), /private-password|secret\.test/); await denied.close();
  const { pool, browsers } = harness();
  pool.start({ url: origin, count: 1 }); await until(() => pool.state().operation === null);
  browsers[0].contexts[0].page.emit("crash");
  await until(() => pool.state().contexts === 0);
  assert.equal(pool.state().failed, 1); assert.equal(pool.state().playing, 0);
  assert.deepEqual(pool.guestStates(), [{ botId: 1, status: "failed", reason: "Страница плеера завершилась с ошибкой" }]);
  await pool.close();
});

test("optional ordered proxies are isolated per context, never fall back to direct mode, and are not exposed in state", async () => {
  const browser = new FakeBrowser(), launches: LaunchOptions[] = [];
  const proxies = [
    { server: "http://127.0.0.1:8111", username: "tester-one", password: "secret-one" },
    { server: "http://127.0.0.1:8112", username: "tester-two", password: "secret-two" },
  ];
  const { pool } = harness({ proxies, launch: async options => { launches.push(options); return browser as unknown as Browser; } });
  proxies[0].password = "mutated-after-construction";
  const admitted = pool.start({ url: origin, count: 2 });
  assert.equal(admitted.proxyMode, "per-session"); assert.equal(admitted.assignedProxies, 2);
  await until(() => pool.state().operation === null);
  assert.deepEqual(launches[0].proxy, { server: "http://127.0.0.1:1" });
  assert.deepEqual(browser.contexts.map(context => context.options?.proxy), [
    { server: "http://127.0.0.1:8111", username: "tester-one", password: "secret-one", bypass: "<-loopback>" },
    { server: "http://127.0.0.1:8112", username: "tester-two", password: "secret-two", bypass: "<-loopback>" },
  ]);
  assert.doesNotMatch(JSON.stringify(pool.state()), /tester-one|secret-one|secret-two|8111|mutated-after-construction/);
  assert.deepEqual(pool.guestStates(), [{ botId: 1, status: "waiting" }, { botId: 2, status: "waiting" }]);
  const stopped = await pool.stop(); assert.equal(stopped.assignedProxies, 0);
  await pool.close();
  const direct = harness(); assert.equal(direct.pool.state().proxyMode, "direct"); assert.equal(direct.pool.state().assignedProxies, 0); await direct.pool.close();
});

test("missing proxy assignments and duplicates fail before any context opens", async () => {
  const proxy = { server: "http://127.0.0.1:8111", username: "tester", password: "private-password" };
  assert.throws(() => harness({ proxies: [proxy, { ...proxy }] }), error => error instanceof PlaybackError && !error.message.includes("private-password"));
  assert.throws(() => harness({ proxies: [] }), /непустой/);
  const { pool, browsers } = harness({ proxies: [proxy] });
  assert.throws(() => pool.start({ url: origin, count: 2 }), /в списке 1/);
  assert.equal(browsers.length, 0); assert.equal(pool.state().running, false); assert.equal(pool.state().contexts, 0);
  await pool.close();
});

test("playback proxy file is an independent JSON array and invalid files are reported without credentials", async t => {
  const directory = await mkdtemp(join(tmpdir(), "playback-proxy-test-")); t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "playback-proxies.json");
  assert.equal(readPlaybackProxies(), undefined); assert.equal(readPlaybackProxies(""), undefined);
  await writeFile(file, JSON.stringify(["http://one:private-password@127.0.0.1:8111", "http://two:another-password@127.0.0.1:8112"]));
  assert.deepEqual(readPlaybackProxies(file)?.map(proxy => proxy.server), ["http://127.0.0.1:8111", "http://127.0.0.1:8112"]);
  for (const value of [[], {}, ["http://one:private-password@127.0.0.1:8111", "http://one:private-password@127.0.0.1:8111"], ["socks5://private-password@127.0.0.1:8111"]]) {
    await writeFile(file, JSON.stringify(value));
    assert.throws(() => readPlaybackProxies(file), error => error instanceof PlaybackError && !/private-password|another-password|8111/.test(error.message));
  }
});
