import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { chromium, type LaunchOptions } from "playwright-core";
import { PlaybackCluster } from "../src/lib/playback-cluster.js";
import { PlaybackWorker } from "../src/lib/playback-worker.js";
import { playbackWorkerRoutes } from "../src/routes/playback-worker.js";
import type { PlaybackWorkerConfig } from "../src/lib/playback-cluster-types.js";
import { createPlaybackFixture } from "../src/local/playback-fixture.js";
import { createLocalTestProxy } from "../src/local/test-proxy.js";

async function eventually(label: string, condition: () => boolean | Promise<boolean>, timeout = 75_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await condition()) return; await delay(350); }
  throw new Error(label);
}

/** A real 2-worker HTTP check, with actual loopback source addresses, not public IPs. */
export async function checkPlaybackCluster() {
  const directory = await mkdtemp(join(tmpdir(), "playback-cluster-"));
  const cleanup: (() => Promise<unknown>)[] = [() => rm(directory, { recursive: true, force: true })];
  const previousEndpoint = process.env.IP_CHECK_URL;
  const startedAt = Date.now();
  try {
    const fixture = await createPlaybackFixture(resolve(process.env.PLAYBACK_MEDIA_DIR || "../.local/playback-media"), { quality: "360p" });
    const targetIPs = new Set<string>();
    let visits = 0;
    fixture.app.addHook("onRequest", async request => { if (request.url.startsWith("/watch")) { visits++; targetIPs.add(request.ip); } });
    fixture.app.get("/api/egress", async request => ({ ip: request.ip }));
    const origin = await fixture.app.listen({ host: "127.0.0.1", port: 0 });
    cleanup.push(() => fixture.app.close());
    process.env.IP_CHECK_URL = `${origin}/api/egress`;
    const proxies = [] as Awaited<ReturnType<typeof createLocalTestProxy>>[];
    for (let i = 0; i < 4; i++) {
      const proxy = await createLocalTestProxy({ targetOrigin: origin, username: `local-${i}`, password: randomBytes(24).toString("base64url"), exitIP: "192.0.2.1", sourceIP: `127.0.0.${i + 2}` });
      proxies.push(proxy); cleanup.push(() => proxy.close());
    }
    const launch = (options: LaunchOptions) => chromium.launch({ ...options,
      executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(),
      args: [...(options.args ?? []), "--no-sandbox", "--disable-background-networking"],
    });
    const configurations: PlaybackWorkerConfig[] = [];
    for (let i = 0; i < 2; i++) {
      const id = `local-${i + 1}`, token = randomBytes(32).toString("base64url");
      const worker = new PlaybackWorker({ workerId: id, capacity: 2, allowedOrigins: [origin], stateFile: join(directory, `${id}.json`), launch, perBrowser: 2, concurrency: 2 });
      const app = Fastify({ logger: false });
      await app.register(playbackWorkerRoutes(worker, token));
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      cleanup.push(() => app.close());
      configurations.push({ id, origin: address, token, capacity: 2 });
    }
    const cluster = new PlaybackCluster({ workers: configurations, proxies: proxies.map(item => item.proxy), allowedOrigins: [origin],
      journalPath: join(directory, "coordinator.json"), pollIntervalMs: 500 });
    cleanup.push(() => cluster.close());
    await cluster.ready();
    await cluster.start({ url: `${origin}/watch`, count: 4 });
    const audience = async () => {
      const response = await fetch(`${origin}/api/audience`);
      assert.equal(response.status, 200); return await response.json() as { active: number; uniqueIPs: number };
    };
    await eventually("Four sessions must play and reach the own site's counter", async () => {
      const state = cluster.state();
      if (state.phase === "failed") throw new Error(`Cluster failed: ${state.errors.join("; ")}`);
      const count = await audience();
      return state.playing === 4 && state.uniqueIPs === 4 && count.active === 4 && count.uniqueIPs === 4;
    });
    const active = cluster.state();
    assert.equal(active.workers.length, 2);
    assert.deepEqual(active.workers.map(item => item.assigned), [2, 2]);
    assert.equal(active.uncertainSessions, 0);
    assert.deepEqual([...targetIPs].sort(), ["127.0.0.2", "127.0.0.3", "127.0.0.4", "127.0.0.5"]);
    const activeAudience = await audience();
    await cluster.stop();
    await eventually("All browser contexts and the own site's counter must stop", async () =>
      cluster.state().contexts === 0 && (await audience()).active === 0, 25_000);
    const stopped = cluster.state();
    await cluster.close();
    // A different proxy endpoint can still have the same actual egress address.
    const duplicate = await createLocalTestProxy({ targetOrigin: origin, username: "duplicate", password: randomBytes(24).toString("base64url"), exitIP: "192.0.2.1", sourceIP: "127.0.0.2" });
    cleanup.push(() => duplicate.close());
    const rejected = new PlaybackCluster({ workers: configurations, proxies: [proxies[0].proxy, duplicate.proxy], allowedOrigins: [origin],
      journalPath: join(directory, "duplicate-coordinator.json"), pollIntervalMs: 500 });
    cleanup.push(() => rejected.close());
    await rejected.ready();
    const before = visits;
    await rejected.start({ url: `${origin}/watch`, count: 2 });
    await eventually("Duplicate actual IPs must fail before target navigation", () => rejected.state().phase === "failed");
    assert.equal(visits, before, "Duplicate IP preparation must not open the stream");
    await rejected.stop();
    const result = {
      checkedAt: new Date().toISOString(), durationSeconds: (Date.now() - startedAt) / 1000,
      scope: "2 worker HTTP endpoints on one host; 4 real Chromium sessions; actual loopback source addresses; no external IPs or 500-session browser load",
      active: { target: active.target, playing: active.playing, uniqueIPs: active.uniqueIPs, contexts: active.contexts,
        workers: active.workers.map(item => ({ id: item.id, assigned: item.assigned, playing: item.playing })), audience: activeAudience, observedTargetIPs: [...targetIPs].sort() },
      stopped: { contexts: stopped.contexts, browsers: stopped.browsers, audience: await audience() },
      duplicateIPRejectedBeforeNavigation: visits === before,
    };
    console.log(JSON.stringify(result, null, 2));
    const report = resolve(process.env.CLUSTER_CHECK_REPORT || "../.local/playback-cluster-check.json");
    await mkdir(dirname(report), { recursive: true });
    await writeFile(report, JSON.stringify(result, null, 2) + "\n");
    return result;
  } finally {
    if (previousEndpoint === undefined) delete process.env.IP_CHECK_URL; else process.env.IP_CHECK_URL = previousEndpoint;
    const errors: unknown[] = [];
    for (const close of cleanup.reverse()) { try { await close(); } catch (error) { errors.push(error); } }
    if (errors.length) throw new AggregateError(errors, "Cluster verification cleanup failed");
  }
}

await checkPlaybackCluster();
