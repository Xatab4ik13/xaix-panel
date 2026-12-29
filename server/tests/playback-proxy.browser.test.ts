import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { chromium, type LaunchOptions } from "playwright-core";
import { demoMedia } from "../src/lab/media.js";
import { PlaybackViewerPool } from "../src/lib/playback-viewers.js";
import type { BotProxy } from "../src/lib/proxies.js";
import { createLocalTestProxy } from "../src/local/test-proxy.js";

async function eventually(description: string, check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 20_000;
  do {
    if (await check()) return;
    await delay(300);
  } while (Date.now() < deadline);
  assert.fail(description);
}

test("real playback contexts route page and media through their own proxies and never fall back to direct", {
  timeout: 90_000,
}, async t => {
  const executablePath = process.env.CHROMIUM_PATH || chromium.executablePath();
  try { await access(executablePath); }
  catch {
    if (process.env.REQUIRE_BROWSER_TESTS === "1") throw new Error("Install Chromium or set CHROMIUM_PATH");
    t.skip("Chromium executable is unavailable; install with playwright-core or set CHROMIUM_PATH");
    return;
  }

  const cleanup: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Playback proxy test cleanup failed");
  });

  // A silent, already-generated owned clip. No media generation or external requests.
  const app = Fastify({ logger: false });
  const targetRequests: string[] = [];
  let pageNumber = 0;
  app.addHook("onRequest", async request => { targetRequests.push(request.url); });
  app.get("/watch", async (_request, reply) => {
    const session = ++pageNumber;
    return reply.header("cache-control", "no-store").type("text/html; charset=utf-8").send(
      `<!doctype html><html><head><title>Owned playback proxy test</title></head><body>`
      + `<video width="320" height="180" autoplay muted loop playsinline src="/media/demo.webm?session=${session}"></video>`
      + `</body></html>`,
    );
  });
  app.get("/media/demo.webm", async (_request, reply) => reply
    .header("cache-control", "no-store")
    .header("content-length", demoMedia.length)
    .type("video/webm")
    .send(demoMedia));
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  cleanup.push(() => app.close());

  const first = await createLocalTestProxy({
    targetOrigin: origin, username: "playback-one", password: "local-playback-password-one", exitIP: "192.0.2.31",
  });
  cleanup.push(() => first.close());
  const second = await createLocalTestProxy({
    targetOrigin: origin, username: "playback-two", password: "local-playback-password-two", exitIP: "192.0.2.32",
  });
  cleanup.push(() => second.close());

  let launchError: unknown;
  const launch = async (options: LaunchOptions) => {
    try {
      return await chromium.launch({
        ...options,
        executablePath,
        args: [...(options.args ?? []), "--no-sandbox", "--disable-background-networking"],
      });
    } catch (error) { launchError = error; throw error; }
  };
  const createPool = (proxies: readonly BotProxy[]) => {
    const pool = new PlaybackViewerPool({
      allowedOrigins: [origin], proxies, launch, maxSessions: 2, perBrowser: 2, concurrency: 2,
      navigationTimeoutMs: 8000, sampleIntervalMs: 60_000,
    });
    cleanup.push(() => pool.close());
    return pool;
  };

  const healthy = createPool([first.proxy, second.proxy]);
  healthy.start({ url: `${origin}/watch?case=healthy`, count: 2 });
  await eventually("Both proxied playback contexts must finish opening", () => healthy.state().operation === null);
  if (launchError !== undefined) {
    if (process.env.REQUIRE_BROWSER_TESTS !== "1" && launchError instanceof Error
      && /socket\(\) failed: Operation not permitted/.test(launchError.message)) {
      t.skip("Runtime forbids Chromium's process singleton socket; playback proxy test not executed");
      return;
    }
    throw launchError;
  }
  await eventually("Both proxy-routed videos must advance playback time and presented frames", async () => {
    const state = await healthy.sample();
    return state.opened === 2 && state.playing === 2;
  });
  const state = healthy.state();
  assert.equal(state.failed, 0);
  assert.equal(state.contexts, 2);
  assert.equal(state.browsers, 1, "The two independent proxy assignments must work within one browser");
  assert.equal(state.proxyMode, "per-session");
  assert.equal(state.assignedProxies, 2);
  assert.ok(state.framesDecoded > 0);
  assert.ok(state.networkBytes > demoMedia.length);

  const mediaSessions = [first, second].map((proxy, index) => {
    const requests = proxy.requests.filter(row => row.method === "GET").map(row => new URL(row.url));
    assert.equal(requests.filter(url => url.pathname === "/watch").length, 1, `Proxy ${index + 1} must carry its own page navigation`);
    const media = requests.filter(url => url.pathname === "/media/demo.webm");
    assert.ok(media.length > 0, `Proxy ${index + 1} must carry its own video bytes`);
    const sessions = new Set(media.map(url => url.searchParams.get("session")));
    assert.equal(sessions.size, 1, `Proxy ${index + 1} must not carry the other context's media`);
    const session = [...sessions][0];
    assert.ok(session);
    return session;
  });
  assert.equal(new Set(mediaSessions).size, 2);
  assert.equal(targetRequests.filter(url => new URL(url, origin).pathname === "/watch").length, 2);
  const stopped = await healthy.stop();
  assert.equal(stopped.contexts, 0);
  assert.equal(stopped.browsers, 0);

  await first.close();
  const failures = [
    { name: "closed-proxy", proxy: first.proxy },
    { name: "wrong-password", proxy: { ...second.proxy, password: "incorrect-local-playback-password" } },
  ];
  for (const scenario of failures) {
    const before = targetRequests.length;
    const forwardedBefore = second.requests.length;
    const pool = createPool([scenario.proxy]);
    pool.start({ url: `${origin}/watch?case=${scenario.name}`, count: 1 });
    await eventually(`${scenario.name} must finish with a failed session`, () => pool.state().operation === null);
    assert.equal(launchError, undefined, `${scenario.name} must test proxy failure after a successful browser launch`);
    const failed = pool.state();
    assert.equal(failed.failed, 1, scenario.name);
    assert.equal(failed.opened, 0, scenario.name);
    assert.equal(failed.playing, 0, scenario.name);
    assert.equal(failed.contexts, 0, scenario.name);
    await pool.stop();
    assert.equal(targetRequests.length, before, `${scenario.name} must never reach the target directly`);
    assert.equal(second.requests.length, forwardedBefore, `${scenario.name} must not forward an authenticated request`);
  }
  t.diagnostic("Two real contexts carried page and video traffic through separate authenticated loopback proxies; closed/wrong-password proxies could not reach the target. No public egress identity or external audience count was tested.");
});
