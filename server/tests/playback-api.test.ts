import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { PlaybackError, type PlaybackViewerPool } from "../src/lib/playback-viewers.js";
import type { PlaybackControl } from "../src/lib/playback-cluster-types.js";

process.env.BOT_SECRET = "56".repeat(32);
process.env.JWT_SECRET = "playback-route-tests-only";
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/test";
const { createPlaybackRoutes } = await import("../src/routes/playback.js");
const { playbackViewers } = await import("../src/lib/playback-service.js");
const { signSession } = await import("../src/lib/auth.js");
const authorization = `Bearer ${await signSession({ id: 1, login: "owner", role: "owner" })}`;

test("the local service exposes guest status rows only to authenticated panel requests", async t => {
  const app = Fastify(); t.after(() => app.close());
  await app.register(createPlaybackRoutes(playbackViewers));
  assert.equal((await app.inject({ url: "/playback/state" })).statusCode, 401);
  const response = await app.inject({ url: "/playback/state", headers: { authorization } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().mode, "local");
  assert.deepEqual(response.json().guests, []);
  assert.deepEqual(response.json().screenshots, { runId: null, items: [] });
});

test("only owners can request a retained or new screenshot for a numbered guest", async t => {
  const app = Fastify();
  t.after(() => app.close());
  const runId = "0dc26e45-585d-44fd-b7fc-3fd6af35fe71";
  const entry = { botId: 2, capturedAt: "2026-11-03T13:44:23.000Z", kind: "entry" as const };
  const url = `/playback/screenshots/${runId}/2`;
  const headers = { authorization };
  const mod = { authorization: `Bearer ${await signSession({ id: 2, login: "mod", role: "moderator" })}` };
  const calls: Array<[string, number, boolean]> = [];
  let failure = false;
  const ctl: PlaybackControl = {
    ...playbackViewers,
    state: () => ({ ...playbackViewers.state(), maxSessions: 5 }),
    screenshotState: () => ({ runId, items: [entry] }),
    screenshot: async (id, slot, refresh) => {
      calls.push([id, slot, refresh]);
      if (failure) throw new Error("private-browser-error");
      return { ...entry, kind: refresh ? "manual" : "entry", jpegBase64: "dGVzdA==" };
    },
    close: async () => undefined,
  };
  await app.register(createPlaybackRoutes(ctl));
  const state = (await app.inject({ url: "/playback/state", headers })).json();
  assert.deepEqual(state.screenshots, { runId, items: [entry] });
  assert.doesNotMatch(JSON.stringify(state), /jpegBase64|dGVzdA==/);
  assert.ok(!("screenshots" in (await app.inject({ url: "/playback/state", headers: mod })).json()));
  for (const method of ["GET", "POST"] as const) {
    assert.equal((await app.inject({ method, url })).statusCode, 401);
    assert.equal((await app.inject({ method, url, headers: mod })).statusCode, 403);
    for (const suffix of ["oops/2", runId + "/0", runId + "/6", runId + "/2.5"]) {
      assert.equal((await app.inject({ method, url: "/playback/screenshots/" + suffix, headers })).statusCode, 400);
    }
  }
  assert.equal((await app.inject({ method: "POST", url, headers, payload: { url: "https://other.test/" } })).statusCode, 400);
  assert.deepEqual(calls, []);
  for (const method of ["GET", "POST"] as const) {
    const res = await app.inject({ method, url, headers, ...(method === "POST" && { payload: {} }) });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers["cache-control"]), /private, no-store/);
    assert.equal(res.json().kind, method === "GET" ? "entry" : "manual");
    assert.equal(res.json().jpegBase64, "dGVzdA==");
  }
  assert.deepEqual(calls, [[runId, 2, false], [runId, 2, true]]);
  failure = true;
  const res = await app.inject({ method: "GET", url, headers });
  assert.equal(res.statusCode, 500);
  assert.doesNotMatch(res.body, /private-browser-error/);
});

test("playback API authenticates before parsing, admits asynchronous starts, validates limit and closes pool", async () => {
  let calls = 0, closed = false, failure: Error | null = null;
  const app = Fastify();
  await app.register(createPlaybackRoutes({
    state: () => { if (failure) throw failure; return { enabled: true }; },
    start: ({ url, count }: Parameters<PlaybackControl["start"]>[0]) => { calls++; return { operation: "starting", url, target: count }; },
    stop: async () => { calls++; return { running: false }; },
    close: async () => { closed = true; },
  } as unknown as PlaybackViewerPool));
  for (const url of ["/playback/state", "/playback/start", "/playback/stop"]) {
    const response = await app.inject({ method: url.endsWith("state") ? "GET" : "POST", url });
    assert.equal(response.statusCode, 401);
  }
  assert.equal((await app.inject({ method: "POST", url: "/playback/start", headers: { "content-type": "application/json" }, payload: "not-json" })).statusCode, 401);
  for (const count of [0, 101, -1, "100", 1.5]) {
    assert.equal((await app.inject({ method: "POST", url: "/playback/start", headers: { authorization }, payload: { url: "https://owned.test/stream", count } })).statusCode, 400);
  }
  assert.equal(calls, 0);
  const start = await app.inject({ method: "POST", url: "/playback/start", headers: { authorization }, payload: { url: "https://owned.test/stream", count: 100 } });
  assert.equal(start.statusCode, 202); assert.equal(start.json().target, 100); assert.equal(start.json().operation, "starting");
  failure = new Error("private-access-key");
  const error = await app.inject({ url: "/playback/state", headers: { authorization } });
  assert.equal(error.statusCode, 500); assert.doesNotMatch(error.body, /private-access-key/);
  failure = new PlaybackError(409, "Пул занят");
  assert.equal((await app.inject({ url: "/playback/state", headers: { authorization } })).statusCode, 409);
  assert.equal((await app.inject({ method: "POST", url: "/playback/stop", headers: { authorization }, payload: {} })).statusCode, 200);
  await app.close(); assert.equal(closed, true);
});

test("cluster API accepts 500, waits for asynchronous admission, and returns asynchronous conflicts", async t => {
  let fail = false, admitted = 0;
  const app = Fastify(); t.after(() => app.close());
  await app.register(createPlaybackRoutes({
    state: () => ({ enabled: true, mode: "cluster", maxSessions: 500 }),
    start: async ({ count }: Parameters<PlaybackControl["start"]>[0]) => {
      await Promise.resolve();
      if (fail) throw new PlaybackError(409, "Предыдущий запуск ещё останавливается");
      admitted += count; return { operation: "starting", phase: "preparing", target: count };
    },
    stop: async () => ({ running: false }), close: async () => undefined,
  } as unknown as PlaybackControl));
  const response = await app.inject({ method: "POST", url: "/playback/start", headers: { authorization }, payload: { url: "https://owned.test/watch", count: 500 } });
  assert.equal(response.statusCode, 202); assert.equal(response.json().phase, "preparing"); assert.equal(admitted, 500);
  assert.equal((await app.inject({ method: "POST", url: "/playback/start", headers: { authorization }, payload: { url: "https://owned.test/watch", count: 501 } })).statusCode, 400);
  fail = true;
  const conflict = await app.inject({ method: "POST", url: "/playback/start", headers: { authorization }, payload: { url: "https://owned.test/watch", count: 1 } });
  assert.equal(conflict.statusCode, 409); assert.equal(admitted, 500);
});
