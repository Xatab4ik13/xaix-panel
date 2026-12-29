import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Browser, BrowserContext } from "playwright-core";
import { PlaybackWorker, type PlaybackWorkerOptions } from "../src/lib/playback-worker.js";
import { PlaybackError, PlaybackViewerPool, type PlaybackOptions, type PlaybackState } from "../src/lib/playback-viewers.js";
import type { WorkerPrepare } from "../src/lib/playback-cluster-types.js";
import { normalizeEgressIP } from "../src/lib/playback-egress.js";

const origin = "http://127.0.0.1:4100";
const runId = "worker-run-0001";
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
async function until(check: () => boolean) { for (let i = 0; i < 200; i++) { if (check()) return; await delay(5); } assert.fail("Condition not reached"); }
const conflict = (error: unknown) => error instanceof PlaybackError && error.status === 409;

class Pool {
  running = false; opened = 0; operation: PlaybackState["operation"] = null; closes = 0; starts = 0;
  contexts: Array<{ ip: string; closed: boolean; close(): Promise<void> }> = [];
  work: Promise<void> = Promise.resolve();
  constructor(readonly options: PlaybackOptions) {}
  start(input: { count: number }) {
    this.running = true; this.operation = "starting"; this.starts++;
    this.contexts = Array.from({ length: input.count }, (_, i) => ({
      ip: `192.0.2.${Number(new URL(this.options.proxies![i].server).port) - 8000}`, closed: false,
      async close() { this.closed = true; },
    }));
    this.work = Promise.all(this.contexts.map(async (context, i) => {
      try { await this.options.beforeNavigate?.(context as unknown as BrowserContext, i + 1); if (this.running) this.opened++; }
      catch { /* Real pool reports this failure; worker hook already fails the run. */ }
    })).then(() => { this.operation = null; });
    return this.state();
  }
  state(): PlaybackState {
    return { enabled: true, running: this.running, operation: this.operation, url: origin,
      target: this.running ? this.contexts.length : 0, opened: this.opened, playing: this.opened, stalled: 0, failed: 0,
      browsers: this.running ? 1 : 0, contexts: this.contexts.filter(item => !item.closed).length,
      networkBytes: 0, framesDecoded: 0, framesDropped: 0, sampledAt: null, errors: [], allowedOrigins: [origin],
      durationSeconds: 0, videoSizes: {}, proxyMode: "per-session", assignedProxies: this.running ? this.contexts.length : 0 };
  }
  async close() { this.closes++; this.running = false; this.opened = 0; await Promise.all(this.contexts.map(item => item.close())); await this.work; }
}

async function harness(t: TestContext, overrides: Partial<PlaybackWorkerOptions> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "playback-worker-"));
  const pools: Pool[] = [], clock = { now: 1_000_000_000 };
  const options: PlaybackWorkerOptions = { workerId: "worker-test", capacity: 5, allowedOrigins: [origin],
    stateFile: join(directory, "state.json"), now: () => clock.now,
    probe: async proxy => `192.0.2.${Number(new URL(proxy.server).port) - 8000}`,
    checkIP: async context => (context as unknown as { ip: string }).ip,
    poolFactory: options => { const pool = new Pool(options); pools.push(pool); return pool; }, ...overrides };
  const worker = new PlaybackWorker(options);
  t.after(async () => { await worker.close(); await rm(directory, { recursive: true, force: true }); });
  const request = (count = 2, id = runId): WorkerPrepare => ({ runId: id, url: `${origin}/stream?private=stream-token`, leaseUntil: clock.now + 45_000,
    assignments: Array.from({ length: count }, (_, i) => ({ slot: i + 1, proxy: { server: `http://proxy.test:${8001 + i}`, username: "proxy-user", password: "proxy-secret" } })) });
  return { worker, pools, options, clock, request, directory };
}

test("worker validates owned origins, capacity, slots and mandatory distinct proxies before probing", async t => {
  let calls = 0;
  const h = await harness(t, { probe: async () => { calls++; return "192.0.2.1"; } });
  const invalid: WorkerPrepare[] = [
    { ...h.request(), url: "https://external.invalid/stream" }, { ...h.request(), leaseUntil: h.clock.now },
    { ...h.request(), leaseUntil: h.clock.now + 45_001 }, h.request(6),
    { ...h.request(), assignments: [{ slot: 1, proxy: { server: "socks5://proxy.test:80" } }] },
    { ...h.request(), assignments: [h.request().assignments[0], h.request().assignments[0]] },
    { ...h.request(), assignments: h.request().assignments.map(item => ({ ...item, proxy: { server: "http://proxy.test:80" } })) },
  ];
  for (const input of invalid) await assert.rejects(h.worker.prepare(input), error => error instanceof PlaybackError && error.status === 400);
  assert.equal(calls, 0); assert.equal(h.worker.state().phase, "idle");
});

test("two-phase admission is idempotent, bounds probes, checks playback context before navigation and keeps state secret-free", async t => {
  let active = 0, peak = 0, probes = 0;
  const release = deferred<void>();
  const h = await harness(t, { probeConcurrency: 2, probe: async proxy => {
    probes++; peak = Math.max(peak, ++active); await release.promise; active--;
    return `192.0.2.${Number(new URL(proxy.server).port) - 8000}`;
  } });
  const pending = h.worker.prepare(h.request(3));
  await until(() => probes === 2);
  const repeated = h.worker.prepare({ ...h.request(3), leaseUntil: h.clock.now + 44_000 });
  assert.equal(h.pools.length, 0); assert.equal(h.worker.state().phase, "preparing");
  await assert.rejects(h.worker.prepare(h.request(2)), conflict);
  await assert.rejects(h.worker.prepare(h.request(1, "worker-run-other")), conflict);
  await assert.rejects(h.worker.commit(runId), conflict);
  release.resolve();
  assert.equal((await pending).phase, "prepared"); assert.equal((await repeated).prepared, 3);
  assert.equal(peak, 2); assert.equal(probes, 3);
  await h.worker.commit(runId); await h.worker.commit(runId);
  await h.pools[0].work;
  assert.equal(h.pools[0].starts, 1); assert.equal(h.pools[0].opened, 3);
  assert.equal(h.worker.state().leaseUntil, h.clock.now + 45_000);
  const state = JSON.stringify(h.worker.state()), journal = await readFile(h.options.stateFile, "utf8");
  for (const secret of ["proxy-user", "proxy-secret", "proxy.test", "stream-token"]) {
    assert.ok(!state.includes(secret)); assert.ok(!journal.includes(secret));
  }
  assert.ok(journal.includes(runId));
  const stopped = await h.worker.stop(runId);
  assert.equal(stopped.phase, "idle"); assert.equal(stopped.playback?.contexts, 0); assert.equal(stopped.playback?.running, false);
  await assert.rejects(h.worker.prepare(h.request()), conflict); await assert.rejects(h.worker.commit(runId), conflict);
});

test("duplicate egress fails preparation without creating playback contexts", async t => {
  const h = await harness(t, { probe: async () => "192.0.2.1" });
  const state = await h.worker.prepare(h.request());
  assert.equal(state.phase, "failed"); assert.match(state.error!, /одинаковый/);
  assert.equal(h.pools.length, 0); await assert.rejects(h.worker.commit(runId), conflict);
});

test("changed IP in the actual playback context fails closed before navigation", async t => {
  const h = await harness(t, { checkIP: async () => "192.0.2.200" });
  await h.worker.prepare(h.request()); await h.worker.commit(runId);
  await until(() => h.worker.state().phase === "failed" && h.worker.state().playback?.contexts === 0);
  assert.equal(h.pools[0].opened, 0); assert.equal(h.pools[0].running, false);
  assert.match(h.worker.state().error!, /IP изменился/);
});

test("stop-before-prepare and accepted jobs remain fenced across worker restart", async t => {
  const h = await harness(t);
  await h.worker.stop(runId);
  await assert.rejects(h.worker.prepare(h.request()), conflict);
  await h.worker.prepare(h.request(1, "worker-run-0002")); await h.worker.close();
  const restarted = new PlaybackWorker(h.options); t.after(() => restarted.close());
  assert.equal(restarted.state().phase, "idle");
  await assert.rejects(restarted.prepare(h.request()), conflict);
  await assert.rejects(restarted.prepare(h.request(1, "worker-run-0002")), conflict);
  assert.equal((await restarted.prepare(h.request(1, "worker-run-0003"))).phase, "prepared");
});

test("stop during a slow probe waits for cleanup and late results cannot resurrect or contaminate the next run", async t => {
  const release = deferred<string>(); let signal: AbortSignal | undefined;
  const h = await harness(t, { probe: async (_proxy, value) => { signal = value; return release.promise; } });
  const preparing = h.worker.prepare(h.request(1)); await until(() => !!signal);
  let stopped = false; const stopping = h.worker.stop(runId).then(value => { stopped = true; return value; });
  assert.equal(signal!.aborted, true); await settle(); assert.equal(stopped, false);
  await assert.rejects(h.worker.prepare(h.request(1, "worker-run-0002")), conflict);
  release.resolve("192.0.2.1"); await stopping; await preparing;
  assert.equal(h.worker.state().phase, "idle"); assert.equal(h.worker.state().prepared, 0);
  assert.equal((await h.worker.prepare(h.request(1, "worker-run-0002"))).phase, "prepared");
});

test("stop during Chromium launch closes its late result before opening any context", async t => {
  const launch = deferred<Browser>(); let launches = 0, contexts = 0, closed = 0;
  const browser = { async close() { closed++; }, isConnected: () => closed === 0, async newContext() { contexts++; throw new Error(); } } as unknown as Browser;
  const h = await harness(t, { probe: undefined, launch: async options => { launches++; assert.equal(options.proxy?.server, "http://127.0.0.1:1"); return launch.promise; } });
  const preparing = h.worker.prepare(h.request(1)); await until(() => launches === 1);
  const stopping = h.worker.stop(runId); launch.resolve(browser); await stopping; await preparing;
  assert.ok(closed > 0); assert.equal(contexts, 0); assert.equal(h.worker.state().phase, "idle");
});

test("expired leases cancel preparation and cannot be renewed or committed", async t => {
  const release = deferred<string>(); let signal: AbortSignal | undefined;
  const h = await harness(t, { probe: async (_proxy, value) => { signal = value; return release.promise; } });
  const preparing = h.worker.prepare(h.request(1)); await until(() => !!signal);
  h.clock.now += 45_001;
  await assert.rejects(h.worker.renew(runId, h.clock.now + 45_000), conflict);
  assert.equal(signal!.aborted, true); assert.equal(h.worker.state().phase, "failed");
  release.resolve("192.0.2.1"); await preparing;
  await assert.rejects(h.worker.commit(runId), conflict); await assert.rejects(h.worker.prepare(h.request(1)), conflict);
  assert.equal(h.worker.state().prepared, 0);
});

test("lease timer stops running players without a coordinator and renewal never shortens a lease", async t => {
  const h = await harness(t, { now: Date.now });
  await h.worker.prepare({ ...h.request(1), leaseUntil: Date.now() + 120 });
  await h.worker.commit(runId);
  const before = h.worker.state().leaseUntil!;
  await h.worker.renew(runId, Date.now() + 30);
  assert.equal(h.worker.state().leaseUntil, before);
  await until(() => h.worker.state().phase === "failed" && h.worker.state().playback?.contexts === 0);
  assert.equal(h.pools[0].running, false); assert.match(h.worker.state().error!, /аренды/);
});

test("periodic IP checks refresh observation timestamps and stop all sessions on egress change", async t => {
  const h = await harness(t, { recheckIntervalMs: 250 });
  await h.worker.prepare(h.request()); await h.worker.commit(runId); await h.pools[0].work;
  const original = h.worker.state().egress[0].checkedAt;
  h.clock.now += 1000;
  await until(() => h.worker.state().egress.every(item => item.checkedAt > original));
  h.pools[0].contexts[0].ip = "192.0.2.200";
  await until(() => h.worker.state().phase === "failed" && h.worker.state().playback?.contexts === 0);
  assert.match(h.worker.state().error!, /IP изменился/);
});

test("a stop for another run fences that ID without interrupting the active run", async t => {
  const h = await harness(t); await h.worker.prepare(h.request());
  const state = await h.worker.stop("worker-run-0002");
  assert.equal(state.runId, runId); assert.equal(state.phase, "prepared");
  await h.worker.stop(runId);
  await assert.rejects(h.worker.prepare(h.request(1, "worker-run-0002")), conflict);
});

test("corrupt or foreign journals block startup instead of forgetting fences", async t => {
  const h = await harness(t); await h.worker.close();
  await writeFile(h.options.stateFile, "{broken");
  assert.throws(() => new PlaybackWorker(h.options), /журнал/);
  await writeFile(h.options.stateFile, JSON.stringify({ version: 1, workerId: "another-worker", runs: [] }));
  assert.throws(() => new PlaybackWorker(h.options), /журнал/);
});

test("full journal refuses new IDs instead of evicting stopped jobs", async t => {
  const h = await harness(t); await h.worker.close();
  const ids = Array.from({ length: 4096 }, (_, index) => `old-run-${String(index).padStart(6, "0")}`);
  await writeFile(h.options.stateFile, JSON.stringify({ version: 1, workerId: h.options.workerId, runs: ids }));
  const restarted = new PlaybackWorker(h.options); t.after(() => restarted.close());
  await assert.rejects(restarted.prepare(h.request()), error => error instanceof PlaybackError && error.status === 503);
  await assert.rejects(restarted.prepare(h.request(1, ids[0])), conflict);
});

test("egress identities normalize IPv6 spellings and IPv4-mapped IPv6 before uniqueness checks", async t => {
  assert.equal(normalizeEgressIP("2001:0DB8:0:0:0:0:0:0001"), "2001:db8::1");
  assert.equal(normalizeEgressIP("::ffff:192.0.2.1"), "192.0.2.1");
  assert.equal(normalizeEgressIP("0:0:0:0:0:ffff:c000:201"), "192.0.2.1");
  assert.throws(() => normalizeEgressIP("fe80::1%eth0")); assert.throws(() => normalizeEgressIP("not-an-ip"));
  const h = await harness(t, { probe: async proxy => new URL(proxy.server).port === "8001" ? "192.0.2.1" : "::ffff:c000:201" });
  assert.equal((await h.worker.prepare(h.request())).phase, "failed");
});

test("cleanup failure remains visible and stop must not acknowledge idle until resources are gone", async t => {
  let failClose = true;
  const h = await harness(t, { poolFactory: options => {
    const pool = new Pool(options), originalClose = pool.close.bind(pool);
    pool.close = async () => { if (failClose) throw new Error("secret internal failure"); await originalClose(); };
    return pool;
  } });
  await h.worker.prepare(h.request(1)); await h.worker.commit(runId); await settle();
  await assert.rejects(h.worker.stop(runId), error => error instanceof PlaybackError && error.status === 503);
  assert.equal(h.worker.state().phase, "failed"); assert.equal(h.worker.state().playback?.contexts, 1);
  assert.ok(!h.worker.state().error!.includes("secret"));
  failClose = false;
  assert.equal((await h.worker.stop(runId)).phase, "idle"); assert.equal(h.worker.state().playback?.contexts, 0);
});

test("journal write failure never acknowledges a repeated unknown stop or permits a run", async t => {
  const h = await harness(t); await h.worker.close();
  const blocked = join(h.directory, "ordinary-file"); await writeFile(blocked, "not a directory");
  const worker = new PlaybackWorker({ ...h.options, stateFile: join(blocked, "state.json") }); t.after(() => worker.close());
  for (let i = 0; i < 2; i++) await assert.rejects(worker.stop(runId), error => error instanceof PlaybackError && error.status === 503);
  await assert.rejects(worker.prepare(h.request()), error => error instanceof PlaybackError && error.status === 503);
});

test("PlaybackViewerPool calls the pre-navigation hook before routes/pages and fences a stopped hook", async () => {
  const release = deferred<void>(), entered = deferred<void>(), events: string[] = [];
  let connected = true, contextClosed = false;
  const context = { async close() { contextClosed = true; }, async route() { events.push("route"); }, async routeWebSocket() { events.push("websocket"); },
    async addInitScript() {}, async newPage() { events.push("page"); throw new Error("Must not navigate"); } } as unknown as BrowserContext;
  const browser = Object.assign(new EventEmitter(), { isConnected: () => connected, async newContext() { return context; },
    async close() { connected = false; await context.close(); } });
  const pool = new PlaybackViewerPool({ allowedOrigins: [origin], launch: async () => browser as unknown as Browser,
    beforeNavigate: async (actual, entryId) => { assert.equal(actual, context); assert.equal(entryId, 1); events.push("hook"); entered.resolve(); await release.promise; } });
  pool.start({ url: origin, count: 1 }); await entered.promise;
  assert.deepEqual(events, ["hook"]);
  const stopping = pool.stop(); release.resolve(); await stopping;
  assert.deepEqual(events, ["hook"]); assert.equal(contextClosed, true); assert.equal(pool.state().contexts, 0);
  await pool.close();
});
