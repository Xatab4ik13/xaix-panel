import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Fastify from "fastify";

process.env.BOT_SECRET = randomBytes(32).toString("hex");
process.env.JWT_SECRET = "main-analysis-integration-tests-only";
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/test";
const { Manager, manager: singleton } = await import("../src/manager.js");
const { StreamAnalysis, AnalysisError } = await import("../src/lib/stream-analysis.js");
const { createAnalysisRoutes } = await import("../src/routes/analysis.js");
const { signSession } = await import("../src/lib/auth.js");
const { pool } = await import("../src/lib/db.js");
const { pushChat } = await import("../src/lib/chat.js");
const authorization = `Bearer ${await signSession({ id: 1, login: "test-owner", role: "owner" })}`;
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9]);
const audio = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(12)]);

type Reply = (system: string, user: string) => Promise<string>;
type FakeSession = { close(): Promise<void>; startReading(): Promise<void>; health(): Promise<{ ok: boolean }>; send(text: string): Promise<{ confirmed: boolean }> };
type TestEntry = { id: number; name: string; status: "online"; session: FakeSession; attempts: number; healthFailures: number };
type Internals = { entries: Map<number, TestEntry>; autoTick(): Promise<void>; lifecycle: { run<T>(fn: () => Promise<T>): Promise<T> } };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

/** Real Manager lifecycle, analysis, JWT and HTTP routes; only external DB,
 * browser transport and paid model providers are replaced with local fakes. */
async function fixture(t: test.TestContext, reply: Reply) {
  const calls: string[] = [], sent: string[] = [];
  let frameText = "На экране карта парка и мост", speechText = "Пойдём через парк к мосту";
  let streamUrl = "http://127.0.0.1:4100/owned-test-stream";
  const clock = 1_000_000;
  let logId = 0, lostLease = () => {};
  const analysis = new StreamAnalysis({
    visionReady: true, speechReady: true,
    async describeFrame(bytes) { assert.deepEqual(bytes, jpeg); calls.push("vision"); return frameText; },
    async transcribe(bytes, mime) { assert.deepEqual(bytes, audio); assert.equal(mime, "audio/webm"); calls.push("speech"); return speechText; },
  }, () => clock);
  const manager = new Manager({ analysis, complete: reply, aiReady: () => true, now: () => clock, random: () => 0, sleep: async () => {} });
  Object.assign(manager, { lease: { async acquire(onLost: () => void) { lostLease = onLost; }, async release() {} } });
  const originalQuery = pool.query;
  pool.query = (async (sql: string) => {
    if (sql.includes("key = 'stream'")) return { rows: [{ value: streamUrl }] };
    if (sql.includes("key='proxy_source'")) return { rows: [{ value: "database" }] };
    if (sql === "select * from bot_proxies") return { rows: [{ bot_id: 7, server: "http://127.0.0.1:1", username: "", password_enc: "" }] };
    if (sql.includes("key = 'selectors'")) return { rows: [] };
    if (sql === "select name, login from bots" || sql === "select id, name, status from bots order by position, id") return { rows: [] };
    if (sql.includes("key = 'auto'")) return { rows: [{ value: { on: true } }] };
    if (sql.includes("where grp = 'auto' and status = 'online'")) return { rows: [{ id: 7, name: "test-ai-bot", trait: "спокойный", activity: 100, length: "short", delay_min: 0, delay_max: 0 }] };
    if (sql.startsWith("insert into log")) return { rows: [{ id: ++logId, at: new Date() }], rowCount: 1 };
    if (sql.startsWith("update bots set status = 'offline'")) return { rows: [], rowCount: 1 };
    throw new Error(`Unexpected fixture SQL: ${sql}`);
  }) as typeof pool.query;
  const app = Fastify({ logger: false });
  await app.register(createAnalysisRoutes(manager));
  t.after(async () => { await app.close(); await manager.dispose(); pool.query = originalQuery; });
  await manager.start();
  const internal = manager as unknown as Internals;
  const attach = () => internal.entries.set(7, {
    id: 7, name: "test-ai-bot", status: "online", attempts: 0, healthFailures: 0,
    session: { async close() {}, async startReading() {}, async health() { return { ok: true }; }, async send(text) { sent.push(text); return { confirmed: true }; } },
  });
  attach();
  const post = (path: string, payload: object) => app.inject({ method: "POST", url: `/analysis/${path}`, headers: { authorization }, payload });
  async function capture() {
    const started = await post("start", { audio: true, streamVersion: manager.analysisState().streamVersion });
    assert.equal(started.statusCode, 200, started.body);
    const { sessionId } = started.json();
    const frame = await post("frame", { sessionId, sequence: 1, data: jpeg.toString("base64") });
    assert.equal(frame.statusCode, 200, frame.body);
    const speech = await post("audio", { sessionId, sequence: 1, mimeType: "audio/webm", data: audio.toString("base64") });
    assert.equal(speech.statusCode, 200, speech.body);
    return sessionId as string;
  }
  return { app, manager, analysis, internal, sent, calls, post, capture, attach,
    changeStream: (url: string) => { streamUrl = url; },
    changeContext: (frame: string, speech: string) => { frameText = frame; speechText = speech; },
    loseLease: () => lostLease(),
  };
}

test.after(async () => { await singleton.dispose(); await pool.end(); });

test("authenticated main uploads feed actual Manager auto replies and BrowserSession.send without a human chat prerequisite", { timeout: 5000 }, async t => {
  let prompt: { frame: string; speech: string[]; chat: unknown[] } | undefined;
  pushChat("old-stream-viewer", "СТАРЫЙ ЧАТ ДРУГОЙ ТРАНСЛЯЦИИ", false);
  const f = await fixture(t, async (system, user) => {
    assert.match(system, /обозначенный ИИ-бот/);
    prompt = JSON.parse(user);
    return "Через парк до моста, понял маршрут.";
  });
  const denied = await f.app.inject({ method: "POST", url: "/analysis/frame", payload: { data: jpeg.toString("base64") } });
  assert.equal(denied.statusCode, 401);
  assert.deepEqual(f.calls, []);
  await f.internal.autoTick();
  assert.equal(prompt, undefined);
  assert.equal(f.manager.analysisState().waitingForContext, true);
  await f.capture();
  const state = await f.app.inject({ url: "/analysis/state", headers: { authorization } });
  assert.equal(state.statusCode, 200);
  assert.equal(state.json().waitingForContext, false);
  assert.equal(state.json().streamUrl, "http://127.0.0.1:4100/owned-test-stream");
  await f.internal.autoTick();
  assert.deepEqual(f.calls, ["vision", "speech"]);
  assert.deepEqual(prompt, { frame: "На экране карта парка и мост", speech: ["Пойдём через парк к мосту"], chat: [], previousReplies: [] });
  assert.deepEqual(f.sent, ["Через парк до моста, понял маршрут."]);
});

test("stopping the capture through authenticated API fences a pending reply, and a replacement capture supplies new context", { timeout: 5000 }, async t => {
  const started = deferred<void>(), pending = deferred<string>();
  let completions = 0;
  const f = await fixture(t, async (_system, user) => {
    completions++;
    if (completions === 1) { started.resolve(); return pending.promise; }
    const context = JSON.parse(user);
    assert.equal(context.frame, "На экране финишная прямая");
    assert.deepEqual(context.speech, ["Мы почти у финиша"]);
    return "До финиша совсем немного!";
  });
  const oldCapture = await f.capture();
  const tick = f.internal.autoTick();
  await started.promise;
  const stopped = await f.post("stop", { sessionId: oldCapture });
  assert.equal(stopped.statusCode, 200);
  assert.equal(f.analysis.context(), null);
  f.changeContext("На экране финишная прямая", "Мы почти у финиша");
  const newCapture = await f.capture();
  assert.notEqual(newCapture, oldCapture);
  pending.resolve("Запоздалый ответ о старом мосте");
  await tick;
  assert.deepEqual(f.sent, []);
  const staleUpload = await f.post("frame", { sessionId: oldCapture, sequence: 2, data: jpeg.toString("base64") });
  assert.equal(staleUpload.statusCode, 409);
  await f.internal.autoTick();
  assert.deepEqual(f.sent, ["До финиша совсем немного!"]);
});

test("a stream switch rejects stale panel versions and old uploads before providers run", { timeout: 5000 }, async t => {
  const f = await fixture(t, async () => "Новая реплика");
  const sessionId = await f.capture();
  const oldVersion = f.manager.analysisState().streamVersion;
  f.changeStream("http://127.0.0.1:4100/owned-second-stream");
  await f.manager.switchUrl();
  assert.equal(f.manager.analysisState().active, false);
  assert.equal(f.manager.analysisState().waitingForContext, true);
  const staleStart = await f.post("start", { audio: true, streamVersion: oldVersion });
  assert.equal(staleStart.statusCode, 409);
  const oldFrame = await f.post("frame", { sessionId, sequence: 2, data: jpeg.toString("base64") });
  assert.equal(oldFrame.statusCode, 409);
  assert.deepEqual(f.calls, ["vision", "speech"]);
  await f.internal.autoTick();
  assert.deepEqual(f.sent, []);
  f.attach();
  await f.capture();
  f.loseLease();
  const afterLoss = await f.post("start", { audio: true, streamVersion: f.manager.analysisState().streamVersion });
  assert.equal(afterLoss.statusCode, 409);
  await f.internal.autoTick();
  assert.deepEqual(f.sent, []);
  assert.equal(f.analysis.context(), null);
});

test("a capture queued before a stream switch cannot restart analysis while lifecycle cleanup waits", { timeout: 5000 }, async t => {
  const f = await fixture(t, async () => "Новая реплика");
  const sessionId = await f.capture();
  const version = f.manager.analysisState().streamVersion;
  const entered = deferred<void>(), release = deferred<void>();
  const blocked = f.internal.lifecycle.run(async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  const queuedStart = f.manager.startAnalysis(true, version);
  const rejected = assert.rejects(queuedStart, (error: unknown) => error instanceof AnalysisError && error.status === 409);
  f.changeStream("http://127.0.0.1:4100/owned-next-stream");
  const switching = f.manager.switchUrl();
  try {
    const frame = await f.post("frame", { sessionId, sequence: 2, data: jpeg.toString("base64") });
    assert.equal(frame.statusCode, 409);
    assert.equal(f.analysis.state().active, false);
  } finally { release.resolve(); }
  await blocked;
  await rejected;
  await switching;
  assert.equal(f.analysis.state().active, false);
  assert.deepEqual(f.calls, ["vision", "speech"]);
  assert.equal(f.manager.analysisState().streamUrl, "http://127.0.0.1:4100/owned-next-stream");
  const current = await f.post("start", { audio: true, streamVersion: f.manager.analysisState().streamVersion });
  assert.equal(current.statusCode, 200, current.body);
});
