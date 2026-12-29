import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { LabViewersBridge, LabViewersError } from "../src/lib/lab-viewers.js";

process.env.BOT_SECRET = "45".repeat(32);
process.env.JWT_SECRET = "main-viewers-tests-only";
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/test";
const { createViewerRoutes } = await import("../src/routes/viewers.js");
const { signSession } = await import("../src/lib/auth.js");
const { createLabApp } = await import("../src/lab/app.js");
const authorization = `Bearer ${await signSession({ id: 1, login: "owner", role: "owner" })}`;
const origin = "http://127.0.0.1:4100";
const empty = { running: false, target: 0, connected: 0, errors: 0, lastError: null };
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

test("viewer bridge is disabled without an explicit local origin and rejects remote/credential/path configuration", async () => {
  let requests = 0;
  const disabled = new LabViewersBridge({ fetch: async () => { requests++; throw new Error(); } });
  assert.equal((await disabled.state()).enabled, false);
  await assert.rejects(disabled.start(1), error => error instanceof LabViewersError && error.status === 409);
  await disabled.stop(); await disabled.close(); assert.equal(requests, 0);
  for (const address of ["https://example.test", "http://127.0.0.1.evil.test", "http://user:password@localhost:4100", `${origin}/some-path`, `${origin}/?next=remote`, `${origin}/#target`, "file:///tmp/lab"]) {
    assert.throws(() => new LabViewersBridge({ origin: address }), /LOCAL_LAB_ORIGIN/);
  }
});

test("identity verification precedes mutations, disallows redirects and never forwards moderator tokens", async () => {
  const calls: { path: string; options?: RequestInit }[] = [];
  const bridge = new LabViewersBridge({ origin, fetch: async (url, options) => {
    calls.push({ path: String(url), options }); return json({ service: "some-other-service" });
  } });
  await assert.rejects(bridge.start(10), /не обнаружена наша тестовая площадка/);
  assert.deepEqual(calls.map(call => call.path), [`${origin}/api/health`]);
  assert.equal(calls[0].options?.redirect, "error");
  assert.equal(new Headers(calls[0].options?.headers).get("authorization"), null);
  await assert.rejects(bridge.start(0), /1–1000/);
  await assert.rejects(bridge.start(1001), /1–1000/);
  assert.equal(calls.length, 1);
});

test("stop queued during a pending start wins and leaves no late viewer pool running", async () => {
  const started = deferred<void>(), response = deferred<void>();
  const calls: string[] = []; let state = { ...empty };
  const bridge = new LabViewersBridge({ origin, fetch: async (url) => {
    const path = new URL(String(url)).pathname; calls.push(path);
    if (path === "/api/health") return json({ service: "first-page-local-lab" });
    if (path === "/lab/viewers/start") { started.resolve(); await response.promise; state = { ...empty, running: true, target: 10, connected: 10 }; return json({ viewers: state }); }
    if (path === "/lab/viewers/stop") { state = { ...empty }; return json({ viewers: state }); }
    if (path === "/lab/state") return json({ viewers: state });
    return json({ viewers: { total: state.connected, browser: 0, synthetic: state.connected }, chatOnline: 2 });
  } });
  const starting = assert.rejects(bridge.start(10), /отменён/);
  await started.promise;
  const stopping = bridge.stop();
  response.resolve(); await starting;
  const result = await stopping;
  assert.equal(result.viewers?.running, false); assert.equal(result.counter?.total, 0);
  assert.ok(calls.indexOf("/lab/viewers/start") < calls.indexOf("/lab/viewers/stop"));
  assert.equal(result.chatOnline, 2);
});

test("viewer routes authenticate before parsing, validate bounds and sanitize unexpected failures", async t => {
  let calls = 0, fail = false, closed = false;
  const app = Fastify();
  await app.register(createViewerRoutes({
    state: async () => { calls++; if (fail) throw new Error("private-token"); return { enabled: false }; },
    start: async () => { calls++; return {}; }, stop: async () => { calls++; return {}; }, close: async () => { closed = true; },
  } as unknown as LabViewersBridge));
  t.after(() => app.close());
  assert.equal((await app.inject({ url: "/viewers/state" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/viewers/start", headers: { "content-type": "application/json" }, payload: "invalid-json" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/viewers/stop" })).statusCode, 401);
  for (const count of [-1, 0, 1001, 1.2, "10"]) assert.equal((await app.inject({ method: "POST", url: "/viewers/start", headers: { authorization }, payload: { count } })).statusCode, 400);
  assert.equal((await app.inject({ method: "POST", url: "/viewers/start", headers: { authorization }, payload: { count: 10, url: "https://external.test" } })).statusCode, 400);
  assert.equal(calls, 0);
  fail = true;
  const error = await app.inject({ url: "/viewers/state", headers: { authorization } });
  assert.equal(error.statusCode, 500); assert.doesNotMatch(error.body, /private-token/);
  await app.close(); assert.equal(closed, true);
});

test("main authenticated API operates the real 1000-session lab pool independently of chat and stops it on close", { timeout: 15_000 }, async t => {
  const lab = createLabApp();
  await lab.app.listen({ host: "127.0.0.1", port: 0 });
  const address = lab.app.server.address(); assert.ok(address && typeof address !== "string");
  const localOrigin = `http://127.0.0.1:${address.port}`;
  const bridge = new LabViewersBridge({ origin: localOrigin });
  const app = Fastify(); await app.register(createViewerRoutes(bridge));
  t.after(async () => { await app.close(); lab.analysis.dispose(); await lab.runner.close(); await lab.app.close(); });
  const account = { username: "separate-chat-account", password: "test-chat-password" };
  await fetch(`${localOrigin}/api/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(account) });
  await fetch(`${localOrigin}/api/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(account) });
  const started = await app.inject({ method: "POST", url: "/viewers/start", headers: { authorization }, payload: { count: 1000 } });
  assert.equal(started.statusCode, 200, started.body);
  assert.deepEqual(started.json().counter, { total: 1000, browser: 0, synthetic: 1000 });
  assert.equal(started.json().chatOnline, 1);
  assert.equal(started.json().viewers.connected, 1000);
  const stopped = await app.inject({ method: "POST", url: "/viewers/stop", headers: { authorization }, payload: {} });
  assert.equal(stopped.json().counter.total, 0); assert.equal(stopped.json().chatOnline, 1);
  await app.inject({ method: "POST", url: "/viewers/start", headers: { authorization }, payload: { count: 20 } });
  await app.close();
  const remaining = await (await fetch(`${localOrigin}/api/state`)).json();
  assert.equal(remaining.viewers.total, 0); assert.equal(remaining.chatOnline, 1);
  await assert.rejects(bridge.start(1), /остановлено/);
});
