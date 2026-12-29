import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, stat, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { PlaybackCluster, readPlaybackWorkers, type PlaybackClusterOptions } from "../src/lib/playback-cluster.js";
import type { PlaybackWorkerConfig, PlaybackWorkerState } from "../src/lib/playback-cluster-types.js";
import type { PlaybackState } from "../src/lib/playback-viewers.js";

const origin = "https://owned.example";
const playback = (count: number, running = true): PlaybackState => ({
  enabled: true, running, operation: null, url: null, target: count, opened: running ? count : 0,
  playing: running ? count : 0, stalled: 0, failed: 0, browsers: running ? 1 : 0,
  contexts: running ? count : 0, networkBytes: count * 1000, framesDecoded: count * 100,
  framesDropped: 0, sampledAt: "2026-01-01T00:00:00.000Z", errors: [], allowedOrigins: [],
  durationSeconds: 0, videoSizes: running ? { "640x360": count } : {}, proxyMode: "per-session", assignedProxies: count,
});
const deferred = () => {
  let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve };
};
class FakeWorkers {
  now = Date.parse("2026-01-01T00:00:00Z");
  configs: PlaybackWorkerConfig[];
  states = new Map<string, PlaybackWorkerState>();
  calls: { id: string; path: string; body: any }[] = [];
  fenced = new Set<string>();
  offline = new Set<string>();
  authFailure = new Set<string>();
  dropPrepareReply = new Set<string>();
  dropCommitReply = new Set<string>();
  failCommit = new Set<string>();
  loseStopReplies = false;
  preparePhase: "preparing" | "prepared" = "prepared";
  holdPrepare?: Promise<void>;
  beforePrepare?: () => Promise<void>;
  ip = (slot: number) => `198.18.${Math.floor(slot / 256)}.${slot % 256}`;
  constructor(capacities = [100, 100, 100, 100, 100]) {
    this.configs = capacities.map((capacity, index) => ({ id: `worker${index + 1}`, origin: `https://worker${index + 1}.example`, token: `secret-worker-${index + 1}-${"x".repeat(32)}`, capacity }));
    for (const config of this.configs) this.states.set(config.id, {
      protocolVersion: 1, workerId: config.id, capacity: config.capacity, runId: null, phase: "idle",
      leaseUntil: null, assignedSlots: [], prepared: 0, egress: [], playback: null, error: null,
    });
  }
  fetch: typeof fetch = async (request, init) => {
    const url = new URL(String(request)), config = this.configs.find(item => item.origin === url.origin)!;
    assert.ok(config); assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${config.token}`);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    this.calls.push({ id: config.id, path: url.pathname, body });
    if (this.offline.has(config.id)) throw new Error("http://secret-user:secret-pass@private-proxy.example");
    if (this.authFailure.has(config.id)) return new Response("private credentials", { status: 401 });
    const state = this.states.get(config.id)!;
    if (url.pathname === "/worker/prepare") {
      await this.beforePrepare?.(); await this.holdPrepare;
      if (this.fenced.has(body.runId)) return new Response("fenced", { status: 409 });
      Object.assign(state, {
        phase: this.preparePhase, runId: body.runId, leaseUntil: body.leaseUntil,
        assignedSlots: body.assignments.map((entry: any) => entry.slot), prepared: this.preparePhase === "prepared" ? body.assignments.length : 0,
        egress: this.preparePhase === "prepared" ? body.assignments.map((entry: any) => ({ slot: entry.slot, ip: this.ip(entry.slot), checkedAt: this.now })) : [], playback: null,
      });
      if (this.dropPrepareReply.delete(config.id)) throw new Error("lost prepare response");
    } else if (url.pathname === "/worker/commit") {
      if (this.failCommit.has(config.id)) { state.phase = "failed"; state.error = "http://secret-user:secret-pass@private-proxy.example"; }
      else { state.phase = "running"; state.playback = playback(state.assignedSlots.length); }
      if (this.dropCommitReply.delete(config.id)) throw new Error("lost commit response");
    } else if (url.pathname === "/worker/renew") state.leaseUntil = body.leaseUntil;
    else if (url.pathname === "/worker/stop") {
      this.fenced.add(body.runId);
      Object.assign(state, { phase: "idle", runId: body.runId, leaseUntil: null, assignedSlots: [], prepared: 0, egress: [], playback: null, error: null });
      if (this.loseStopReplies) throw new Error("lost stop response");
    }
    return Response.json(state);
  };
}
async function fixture(capacities?: number[], options: Partial<PlaybackClusterOptions> = {}) {
  const fake = new FakeWorkers(capacities), directory = await mkdtemp(join(tmpdir(), "playback-cluster-"));
  const config: PlaybackClusterOptions = {
    workers: fake.configs,
    proxies: Array.from({ length: 500 }, (_, index) => ({ server: `http://proxy-${index + 1}.example:8080`, username: `proxy-user-${index + 1}`, password: "private-proxy-password" })),
    allowedOrigins: [origin], journalPath: join(directory, "run.json"), fetch: fake.fetch, now: () => fake.now,
    autoPoll: false, requestTimeoutMs: 200, ...options,
  };
  const cluster = new PlaybackCluster(config); await cluster.ready();
  return { fake, config, cluster, directory, cleanup: async () => { await cluster.close(); await rm(directory, { recursive: true, force: true }); } };
}
async function until(cluster: PlaybackCluster, condition: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() >= deadline) assert.fail(`Timed out: ${JSON.stringify(cluster.state())}`);
    await delay(2); await cluster.tick();
  }
}

test("500 sessions balance across five workers; journal is durable before prepare and all IPs verified before commit", async () => {
  const f = await fixture();
  try {
    f.fake.beforePrepare = async () => {
      const journal = JSON.parse(await readFile(f.config.journalPath, "utf8"));
      assert.equal(journal.allocations.length, 5); assert.equal(journal.count, 500);
      assert.equal((await stat(f.config.journalPath)).mode & 0o777, 0o600);
      assert.equal(journal.url, `${origin}/live`); assert.ok(!JSON.stringify(journal).includes("private-proxy-password"));
    };
    const admitted = await f.cluster.start({ url: `${origin}/live?access=private-target-token`, count: 500 });
    assert.equal(admitted.phase, "preparing");
    await assert.rejects(f.cluster.start({ url: `${origin}/live`, count: 1 }), { status: 409 });
    await until(f.cluster, () => f.cluster.state().phase === "running");
    const state = f.cluster.state(); assert.equal(state.opened, 500); assert.equal(state.playing, 500);
    assert.equal(state.verifiedIPs, 500); assert.equal(state.uniqueIPs, 500); assert.equal(state.uncertainSessions, 0);
    assert.deepEqual(state.workers.map(worker => worker.assigned), [100, 100, 100, 100, 100]);
    const prepares = f.fake.calls.filter(call => call.path === "/worker/prepare");
    assert.equal(new Set(prepares.flatMap(call => call.body.assignments.map((entry: any) => entry.slot))).size, 500);
    assert.equal(new Set(prepares.flatMap(call => call.body.assignments.map((entry: any) => entry.proxy.server))).size, 500);
    const firstCommit = f.fake.calls.findIndex(call => call.path === "/worker/commit");
    assert.equal(f.fake.calls.slice(0, firstCommit).filter(call => call.path === "/worker/prepare").length, 5);
    const publicJSON = JSON.stringify(state);
    for (const secret of ["secret-worker", "private-proxy-password", "proxy-user", "worker1.example", "proxy-1.example", "private-target-token"]) assert.ok(!publicJSON.includes(secret));
    await f.cluster.stop(); assert.equal(f.cluster.state().phase, "idle");
    await assert.rejects(readFile(f.config.journalPath), { code: "ENOENT" });
  } finally { await f.cleanup(); }
});

test("allocation respects unequal configured capacities and uses available workers only", async () => {
  const f = await fixture([2, 4, 4]);
  try {
    f.fake.offline.add("worker3");
    await f.cluster.start({ url: `${origin}/live`, count: 6 });
    await until(f.cluster, () => f.cluster.state().phase === "running");
    assert.deepEqual(f.cluster.state().workers.map(worker => worker.assigned), [2, 4, 0]);
    assert.equal(f.cluster.state().uniqueIPs, 6);
  } finally { await f.cleanup(); }
});

test("duplicate actual IPs and IPv4-mapped equivalents abort every worker before any commit", async () => {
  for (const addresses of [["203.0.113.1", "203.0.113.1"], ["203.0.113.1", "::ffff:cb00:7101"], ["2001:db8::1", "2001:0db8:0:0:0:0:0:1"]]) {
    const f = await fixture([1, 1]);
    try {
      f.fake.ip = slot => addresses[slot - 1];
      await f.cluster.start({ url: `${origin}/live`, count: 2 });
      await until(f.cluster, () => f.cluster.state().phase === "failed");
      assert.equal(f.fake.calls.filter(call => call.path === "/worker/commit").length, 0);
      assert.equal(f.fake.calls.filter(call => call.path === "/worker/stop").length, 2);
      assert.match(f.cluster.state().errors.join(" "), /IP/);
    } finally { await f.cleanup(); }
  }
});

test("capacity, authentication and identity failures never prepare sessions", async () => {
  for (const failure of ["offline", "auth", "identity", "protocol", "capacity"]) {
    const f = await fixture([1, 1]);
    try {
      if (failure === "offline") f.fake.offline.add("worker2");
      if (failure === "auth") f.fake.authFailure.add("worker2");
      if (failure === "identity") f.fake.states.get("worker2")!.workerId = "wrong";
      if (failure === "protocol") (f.fake.states.get("worker2") as any).protocolVersion = 2;
      if (failure === "capacity") f.fake.states.get("worker2")!.capacity = 0;
      await f.cluster.start({ url: `${origin}/live`, count: 2 });
      await until(f.cluster, () => f.cluster.state().phase === "failed");
      assert.equal(f.fake.calls.filter(call => call.path === "/worker/prepare").length, 0);
      assert.equal(f.cluster.state().uncertainSessions, 0);
      assert.ok(!JSON.stringify(f.cluster.state()).includes("secret-pass"));
    } finally { await f.cleanup(); }
  }
});

test("lost prepare and commit responses reconcile without double allocation", async () => {
  const f = await fixture([2, 2]);
  try {
    f.fake.dropPrepareReply.add("worker1"); f.fake.dropCommitReply.add("worker2");
    await f.cluster.start({ url: `${origin}/live`, count: 4 });
    await until(f.cluster, () => f.cluster.state().phase === "running");
    assert.equal(f.cluster.state().uniqueIPs, 4);
    assert.equal(f.fake.calls.filter(call => call.path === "/worker/prepare").length, 2);
  } finally { await f.cleanup(); }
});

test("partial commit failure rolls back all servers and redacts remote error strings", async () => {
  const f = await fixture([1, 1]);
  try {
    f.fake.failCommit.add("worker2");
    await f.cluster.start({ url: `${origin}/live`, count: 2 });
    await until(f.cluster, () => f.cluster.state().phase === "failed");
    assert.equal(f.fake.states.get("worker1")!.phase, "idle");
    assert.ok(!JSON.stringify(f.cluster.state()).includes("secret-user"));
  } finally { await f.cleanup(); }
});

test("unreachable worker removes confirmed counts, stops its peers and blocks reuse until stop acknowledgement", async () => {
  const f = await fixture([2, 2]);
  try {
    await f.cluster.start({ url: `${origin}/live`, count: 4 });
    await until(f.cluster, () => f.cluster.state().phase === "running");
    f.fake.offline.add("worker2"); await f.cluster.tick();
    assert.equal(f.cluster.state().phase, "stopping"); assert.equal(f.cluster.state().playing, 0);
    assert.equal(f.cluster.state().uniqueIPs, null); assert.equal(f.cluster.state().uncertainSessions, 2);
    f.fake.now += 100_000; await f.cluster.tick();
    await assert.rejects(f.cluster.start({ url: `${origin}/live`, count: 1 }), { status: 409 });
    assert.equal(f.cluster.state().uncertainSessions, 2);
    f.fake.offline.clear(); await f.cluster.tick(); assert.equal(f.cluster.state().phase, "failed");
    await f.cluster.start({ url: `${origin}/live`, count: 1 });
    await until(f.cluster, () => f.cluster.state().phase === "running");
  } finally { await f.cleanup(); }
});

test("leases renew in preparation and playback; expired or restarted worker fails the whole run", async () => {
  for (const fault of ["expired", "restart"]) {
    const f = await fixture([2]);
    try {
      await f.cluster.start({ url: `${origin}/live`, count: 2 });
      await until(f.cluster, () => f.cluster.state().phase === "running");
      const oldLease = f.fake.states.get("worker1")!.leaseUntil!;
      f.fake.now += 10_001; await f.cluster.tick();
      assert.ok(f.fake.states.get("worker1")!.leaseUntil! > oldLease);
      if (fault === "expired") f.fake.now += 46_000;
      else Object.assign(f.fake.states.get("worker1")!, { runId: null, phase: "idle", assignedSlots: [], prepared: 0, egress: [], playback: null });
      await f.cluster.tick(); assert.equal(f.cluster.state().phase, "failed");
    } finally { await f.cleanup(); }
  }
});

test("stop fences a delayed prepare, and a second start cannot revive that old run", async () => {
  const f = await fixture([2], { requestTimeoutMs: 30 }); const gate = deferred();
  try {
    f.fake.holdPrepare = gate.promise;
    const first = await f.cluster.start({ url: `${origin}/live`, count: 2 });
    await until(f.cluster, () => f.fake.calls.some(call => call.path === "/worker/prepare"));
    await f.cluster.stop(); assert.equal(f.cluster.state().phase, "idle");
    gate.resolve(); await delay(5); await f.cluster.tick();
    assert.equal(f.cluster.state().phase, "idle"); assert.ok(f.fake.fenced.has(first.runId!));
    assert.equal(f.fake.calls.filter(call => call.path === "/worker/commit").length, 0);
    f.fake.holdPrepare = undefined;
    await f.cluster.start({ url: `${origin}/live`, count: 2 });
    await until(f.cluster, () => f.cluster.state().phase === "running");
  } finally { gate.resolve(); await f.cleanup(); }
});

test("restart recovers the durable journal by stopping prior workers and blocks until acknowledgement", async () => {
  const f = await fixture([2]); let recovered: PlaybackCluster | undefined;
  try {
    await f.cluster.start({ url: `${origin}/live`, count: 2 }); await until(f.cluster, () => f.cluster.state().phase === "running");
    const runId = f.cluster.state().runId; f.fake.offline.add("worker1"); await f.cluster.close();
    assert.ok((await readFile(f.config.journalPath, "utf8")).includes(runId!));
    recovered = new PlaybackCluster(f.config); await recovered.ready();
    assert.equal(recovered.state().phase, "recovering"); assert.equal(recovered.state().uncertainSessions, 2);
    await assert.rejects(recovered.start({ url: `${origin}/live`, count: 1 }), { status: 409 });
    f.fake.offline.clear(); await recovered.tick();
    assert.equal(recovered.state().phase, "idle"); assert.ok(f.fake.fenced.has(runId!));
    assert.equal(f.fake.calls.filter(call => call.path === "/worker/commit").length, 1);
  } finally { await recovered?.close(); await f.cleanup(); }
});

test("damaged journal fails closed without exposing its contents", async () => {
  const f = await fixture([1]);
  try {
    await f.cluster.close(); await writeFile(f.config.journalPath, '{"password":"secret-password"');
    const recovered = new PlaybackCluster(f.config); await recovered.ready();
    assert.equal(recovered.state().phase, "recovering"); assert.equal(recovered.state().enabled, false);
    assert.ok(!JSON.stringify(recovered.state()).includes("secret-password"));
    await assert.rejects(recovered.start({ url: `${origin}/live`, count: 1 }), { status: 409 }); await recovered.close();
  } finally { await f.cleanup(); }
});

test("configuration rejects duplicate normalized proxies, insecure origins and excessive requests", async () => {
  const f = await fixture([1]);
  try {
    assert.throws(() => new PlaybackCluster({ ...f.config, proxies: [{ server: "http://PROXY.example:80" }, { server: "http://proxy.example" }] }), /разных HTTP-прокси/);
    assert.throws(() => new PlaybackCluster({ ...f.config, proxies: [] }), /HTTP-прокси/);
    assert.throws(() => new PlaybackCluster({ ...f.config, workers: [{ ...f.fake.configs[0], origin: "http://remote.example" }] }), /HTTPS/);
    assert.throws(() => new PlaybackCluster({ ...f.config, workers: [{ ...f.fake.configs[0], capacity: 101 }] }), /100/);
    assert.throws(() => new PlaybackCluster({ ...f.config, workers: [f.fake.configs[0], f.fake.configs[0]] }), /уникальными/);
    await assert.rejects(f.cluster.start({ url: `${origin}/live`, count: 2 }), { status: 400 });
    await assert.rejects(f.cluster.start({ url: "https://elsewhere.example/live", count: 1 }), { status: 403 });
    const file = join(f.directory, "workers.json"); await writeFile(file, JSON.stringify(f.fake.configs));
    assert.deepEqual(readPlaybackWorkers(file), f.fake.configs);
    await writeFile(file, '{"token":"secret-token"}'); assert.throws(() => readPlaybackWorkers(file), error => !String(error).includes("secret-token"));
  } finally { await f.cleanup(); }
});

test("responses are size bounded, nonredirecting and network timeouts do not hang admission", async () => {
  for (const transport of [
    async () => new Response("x".repeat(256 * 1024 + 1)),
    async () => new Response(null, { status: 302, headers: { location: "https://secret.example" } }),
    async () => new Promise<Response>(() => {}),
  ]) {
    const f = await fixture([1], { fetch: transport as typeof fetch, requestTimeoutMs: 10 });
    try {
      await f.cluster.start({ url: `${origin}/live`, count: 1 });
      await until(f.cluster, () => f.cluster.state().phase === "failed");
      assert.ok(!JSON.stringify(f.cluster.state()).includes("secret.example"));
    } finally { await f.cleanup(); }
  }
});

test("idle polling reports workers before launch without creating sessions", async () => {
  const f = await fixture([1, 1]);
  try {
    f.fake.offline.add("worker2"); await f.cluster.tick();
    assert.equal(f.cluster.state().workers[0].phase, "idle");
    assert.equal(f.cluster.state().workers[1].phase, "offline");
    assert.equal(f.cluster.state().running, false);
    assert.equal(f.fake.calls.filter(call => call.path !== "/worker/state").length, 0);
  } finally { await f.cleanup(); }
});

test("preparation can last longer than one lease while periodic renewals keep it alive", async () => {
  const f = await fixture([2]);
  try {
    f.fake.preparePhase = "preparing";
    await f.cluster.start({ url: `${origin}/live`, count: 2 });
    await until(f.cluster, () => f.fake.states.get("worker1")?.phase === "preparing");
    for (let index = 0; index < 6; index++) {
      f.fake.now += 10_001; await f.cluster.tick();
      assert.equal(f.cluster.state().phase, "preparing");
      assert.ok(f.fake.states.get("worker1")!.leaseUntil! > f.fake.now);
    }
    const state = f.fake.states.get("worker1")!;
    state.phase = "prepared"; state.prepared = 2;
    state.egress = state.assignedSlots.map(slot => ({ slot, ip: f.fake.ip(slot), checkedAt: f.fake.now }));
    await until(f.cluster, () => f.cluster.state().phase === "running");
    assert.equal(f.cluster.state().uniqueIPs, 2);
  } finally { await f.cleanup(); }
});

test("idle GET after lost stop response does not clear uncertainty until run fencing is acknowledged", async () => {
  const f = await fixture([1]);
  try {
    await f.cluster.start({ url: `${origin}/live`, count: 1 });
    await until(f.cluster, () => f.cluster.state().phase === "running");
    f.fake.loseStopReplies = true; await f.cluster.stop();
    assert.equal(f.cluster.state().phase, "stopping");
    assert.equal(f.cluster.state().uncertainSessions, 1);
    f.fake.now += 100_000; await f.cluster.tick();
    await assert.rejects(f.cluster.start({ url: `${origin}/live`, count: 1 }), { status: 409 });
    f.fake.loseStopReplies = false; await f.cluster.tick();
    assert.equal(f.cluster.state().phase, "idle"); assert.equal(f.cluster.state().uncertainSessions, 0);
  } finally { f.fake.loseStopReplies = false; await f.cleanup(); }
});

test("recovery refuses to contact a changed worker address or forget its unresolved sessions", async () => {
  const f = await fixture([1]); let recovered: PlaybackCluster | undefined;
  try {
    await f.cluster.start({ url: `${origin}/live`, count: 1 });
    await until(f.cluster, () => f.cluster.state().phase === "running");
    f.fake.offline.add("worker1"); await f.cluster.close();
    const before = f.fake.calls.length;
    recovered = new PlaybackCluster({ ...f.config, workers: [{ ...f.fake.configs[0], origin: "https://changed.example" }] });
    await recovered.ready(); await recovered.tick();
    assert.equal(f.fake.calls.length, before);
    assert.equal(recovered.state().phase, "recovering"); assert.equal(recovered.state().uncertainSessions, 1);
    await assert.rejects(recovered.start({ url: `${origin}/live`, count: 1 }), { status: 409 });
  } finally { await recovered?.close(); f.fake.offline.clear(); await f.cleanup(); }
});

test("timing options cannot make requests outlive the worker lease", async () => {
  const f = await fixture([1]);
  try {
    assert.throws(() => new PlaybackCluster({ ...f.config, leaseMs: 45_001 }), /45 секунд/);
    assert.throws(() => new PlaybackCluster({ ...f.config, requestTimeoutMs: 45_000 }), /45 секунд/);
    assert.throws(() => new PlaybackCluster({ ...f.config, renewalIntervalMs: 44_000 }), /45 секунд/);
  } finally { await f.cleanup(); }
});
