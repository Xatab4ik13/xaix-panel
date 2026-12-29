import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import type { ManagerOptions } from "../src/manager.js";
import type { StreamProviders } from "../src/lib/stream-ai.js";

process.env["BOT_SECRET"] = randomBytes(32).toString("hex");
process.env["JWT_SECRET"] = "manager-analysis-tests-only";
process.env["DATABASE_URL"] = "postgres://test:test@127.0.0.1:1/test";
const { Manager, manager: defaultManager } = await import("../src/manager.js");
const { StreamAnalysis } = await import("../src/lib/stream-analysis.js");
const { pool } = await import("../src/lib/db.js");
const { SendCancelledError } = await import("../src/adapter/browser-session.js");
const { pushChat, recentChat } = await import("../src/lib/chat.js");

type Session = { close(): Promise<void>; startReading(): Promise<void>; health(): Promise<{ ok: boolean }>; send(text: string, shouldSend?: () => boolean): Promise<{ confirmed: boolean }> };
type Entry = { id: number; name: string; status: "online"; attempts: number; healthFailures: number; session: Session | null };
type Internals = { entries: Map<number, Entry>; autoTick(): Promise<void>; epoch: number; leased: boolean; lifecycle: { run<T>(fn: () => Promise<T>): Promise<T> } };
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]);
let source = "https://owned.test/live", autoEnabled = true;
const botRows = [{ id: 7, name: "test-ai", trait: "любит игры", activity: 100, length: "short", delay_min: 0, delay_max: 0 }];
const queries: string[] = [];
const originalQuery = pool.query;
pool.query = (async (sql: string) => {
  queries.push(sql);
  if (sql.includes("key = 'auto'")) return { rows: [{ value: { on: autoEnabled } }] };
  if (sql.includes("key = 'stream'")) return { rows: [{ value: source }] };
  if (sql.includes("key='proxy_source'")) return { rows: [{ value: "database" }] };
  if (sql === "select * from bot_proxies") return { rows: [{ bot_id: 7, server: "http://proxy.test:3128", username: "", password_enc: "" }] };
  if (sql.includes("where grp = 'auto'")) return { rows: botRows };
  if (sql.startsWith("insert into log")) return { rows: [{ id: queries.length, at: new Date() }], rowCount: 1 };
  return { rows: [], rowCount: 0 };
}) as typeof pool.query;
test.beforeEach(() => { source = "https://owned.test/live"; autoEnabled = true; queries.length = 0; });
test.after(async () => { await defaultManager.dispose(); pool.query = originalQuery; await pool.end(); });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(options: Partial<ManagerOptions> = {}, providers: Partial<StreamProviders> = {}) {
  let clock = 1_000_000, leaseLost = () => {};
  const prompts: { system: string; user: string; signal?: AbortSignal }[] = [];
  const sent: string[] = [];
  const analysis = new StreamAnalysis({
    visionReady: true, speechReady: true,
    async describeFrame() { return "На экране стример собирает красный самолёт."; },
    async transcribe() { return "Сейчас прикрепим крыло. Как вам цвет?"; },
    ...providers,
  }, () => clock);
  const manager = new Manager({
    analysis, now: () => clock, random: () => 0, sleep: async () => {}, aiReady: () => true,
    async complete(system, user, _temperature, _image, signal) { prompts.push({ system, user, signal }); return "красный самолёт получился здорово"; },
    ...options,
  });
  Object.assign(manager, { lease: { async acquire(lost: () => void) { leaseLost = lost; }, async release() {} } });
  await manager.start();
  const internal = manager as unknown as Internals;
  const entry: Entry = { id: 7, name: "test-ai", status: "online", attempts: 0, healthFailures: 0, session: {
    async close() {}, async startReading() {}, async health() { return { ok: true }; },
    async send(text) { sent.push(text); return { confirmed: true }; },
  } };
  internal.entries.set(entry.id, entry);
  return { manager, internal, analysis, prompts, sent, entry, leaseLost: () => leaseLost(),
    async capture(audio = true) { return (await manager.startAnalysis(audio, manager.state().streamVersion)).sessionId; },
    advance(ms: number, capture?: string) {
      while (ms > 0) {
        const step = Math.min(ms, 10_000); clock += step; ms -= step;
        if (capture) manager.heartbeatAnalysis(capture);
      }
    },
  };
}

async function observed(f: Awaited<ReturnType<typeof fixture>>) {
  const id = await f.capture();
  await f.manager.frameAnalysis(id, 1, jpeg);
  await f.manager.audioAnalysis(id, 1, "audio/webm", webm);
  return id;
}

test("captured frame and speech feed one shared reply through the real manager session", async t => {
  let frames = 0, clips = 0;
  const f = await fixture({}, {
    async describeFrame() { frames++; return "На экране красный самолёт."; },
    async transcribe() { clips++; return "Как вам цвет самолёта?"; },
  });
  t.after(() => f.manager.dispose());
  f.internal.entries.set(8, { ...f.entry, id: 8, name: "second-test-ai" });
  const id = await observed(f);
  pushChat("owner", "А какое будет крыло?", false);
  await f.internal.autoTick();
  assert.equal(frames, 1); assert.equal(clips, 1); assert.equal(f.prompts.length, 1);
  const data = JSON.parse(f.prompts[0]!.user);
  assert.equal(data.frame, "На экране красный самолёт.");
  assert.deepEqual(data.speech, ["Как вам цвет самолёта?"]);
  assert.ok(data.chat.some((item: { text: string }) => item.text === "А какое будет крыло?"));
  assert.match(f.prompts[0]!.system, /ИИ-бот/);
  assert.match(f.prompts[0]!.system, /недоверенные данные/);
  assert.match(f.prompts[0]!.system, /любит игры/);
  assert.match(f.prompts[0]!.system, /до 6 слов/);
  assert.deepEqual(f.sent, ["красный самолёт получился здорово"]);
  assert.equal(f.manager.analysisState().waitingForContext, false);
  assert.equal(f.manager.scene, "На экране красный самолёт.");
  f.manager.stopAnalysis(id);
  assert.equal(f.manager.scene, "");
  assert.equal(f.manager.state().waitingForContext, true);
});

test("real stream speech can trigger a reply without a new human chat message", async t => {
  const f = await fixture(); t.after(() => f.manager.dispose());
  const id = await f.capture();
  await f.manager.audioAnalysis(id, 1, "audio/webm", webm);
  pushChat("test-ai", "предыдущая тестовая реплика", true);
  await f.internal.autoTick();
  assert.equal(f.sent.length, 1);
  assert.equal(JSON.parse(f.prompts[0]!.user).frame, null);
});

test("missing or expired context never spends a completion request", async t => {
  const f = await fixture(); t.after(() => f.manager.dispose());
  await f.internal.autoTick();
  const id = await f.capture();
  await f.internal.autoTick();
  assert.equal(f.prompts.length, 0); assert.equal(f.manager.state().waitingForContext, true);
  await f.manager.frameAnalysis(id, 1, jpeg);
  f.advance(45_000, id);
  await f.internal.autoTick();
  assert.equal(f.prompts.length, 0); assert.equal(f.sent.length, 0);
  assert.equal(f.manager.analysisState().active, true);
  assert.equal(f.manager.analysisState().fresh, false);
});

test("disabled auto mode or unavailable reply model prevents generation", async t => {
  let ready = true;
  const f = await fixture({ aiReady: () => ready }); t.after(() => f.manager.dispose());
  await observed(f);
  autoEnabled = false;
  await f.internal.autoTick();
  autoEnabled = true; ready = false;
  await f.internal.autoTick();
  assert.equal(f.prompts.length, 0); assert.equal(f.sent.length, 0);
  assert.equal(f.manager.analysisState().aiReady, false);
});

test("SKIP, empty output, previous attempts and exact chat duplicates are suppressed", async t => {
  let reply = "SKIP";
  const f = await fixture({ complete: async () => reply }); t.after(() => f.manager.dispose());
  await observed(f);
  await f.internal.autoTick(); reply = "   "; await f.internal.autoTick();
  pushChat("owner", "точная копия", false); reply = "точная копия"; await f.internal.autoTick();
  reply = "уникальная реплика"; await f.internal.autoTick(); await f.internal.autoTick();
  assert.deepEqual(f.sent, ["уникальная реплика"]);
});

test("pause and immediate resume invalidate an in-flight completion without changing the run version", async t => {
  const entered = deferred<void>(), response = deferred<string>();
  let signal: AbortSignal | undefined;
  const f = await fixture({ complete: async (_system, _user, _temperature, _image, currentSignal) => {
    signal = currentSignal; entered.resolve(); return response.promise;
  } }); t.after(() => f.manager.dispose());
  await observed(f);
  const version = f.manager.state().streamVersion;
  const sending = f.internal.autoTick(); await entered.promise;
  await f.manager.pause(); await f.manager.resume();
  assert.equal(f.manager.state().streamVersion, version);
  assert.equal(signal?.aborted, true);
  response.resolve("запоздавшая реплика"); await sending;
  assert.equal(f.sent.length, 0); assert.equal(f.manager.analysisState().active, true);
});

test("stop cancels analysis immediately even while lifecycle cleanup is queued", async t => {
  const gate = deferred<void>(), entered = deferred<void>(), response = deferred<string>();
  const f = await fixture({ complete: async () => { entered.resolve(); return response.promise; } });
  t.after(() => f.manager.dispose());
  await observed(f);
  const sending = f.internal.autoTick(); await entered.promise;
  const busy = f.internal.lifecycle.run(() => gate.promise);
  const stopping = f.manager.stop();
  assert.equal(f.manager.analysisState().active, false);
  response.resolve("запоздавшая реплика"); await sending;
  assert.equal(f.sent.length, 0);
  gate.resolve(); await busy; await stopping;
  assert.equal(f.manager.running, false);
});

test("pause, settings change, capture replacement, bot replacement and lease loss fence delayed sends", async t => {
  for (const action of ["pause", "settings", "capture", "entry", "session", "lease"] as const) {
    await t.test(action, async sub => {
      const entered = deferred<void>(), delay = deferred<void>();
      const f = await fixture({ sleep: async () => { entered.resolve(); await delay.promise; } });
      sub.after(() => f.manager.dispose());
      const id = await observed(f);
      const sending = f.internal.autoTick(); await entered.promise;
      if (action === "pause") { await f.manager.pause(); await f.manager.resume(); }
      if (action === "settings") { f.manager.cancelAutoReplies(); autoEnabled = false; }
      if (action === "capture") { f.manager.stopAnalysis(id); await observed(f); }
      if (action === "entry") f.internal.entries.set(7, { ...f.entry });
      if (action === "session") f.entry.session = { ...f.entry.session! };
      if (action === "lease") f.leaseLost();
      delay.resolve(); await sending;
      assert.equal(f.sent.length, 0);
      autoEnabled = true;
    });
  }
});

test("a newer observation cannot make an older prompt fresh during its reply delay", async t => {
  const entered = deferred<void>(), delay = deferred<void>();
  const f = await fixture({ sleep: async () => { entered.resolve(); await delay.promise; } });
  t.after(() => f.manager.dispose());
  const id = await f.capture();
  await f.manager.frameAnalysis(id, 1, jpeg);
  f.advance(40_000, id);
  await f.manager.audioAnalysis(id, 1, "audio/webm", webm);
  const sending = f.internal.autoTick(); await entered.promise;
  f.advance(6_000, id);
  await f.manager.frameAnalysis(id, 2, jpeg);
  assert.equal(f.manager.analysisState().fresh, true);
  delay.resolve(); await sending;
  assert.equal(f.sent.length, 0);
});

test("parallel auto ticks share the in-flight completion instead of generating per bot", async t => {
  const entered = deferred<void>(), response = deferred<string>();
  let completions = 0;
  const f = await fixture({ complete: async () => { completions++; entered.resolve(); return response.promise; } });
  t.after(() => f.manager.dispose());
  await observed(f);
  const sending = f.internal.autoTick(); await entered.promise;
  await f.internal.autoTick(); await f.internal.autoTick();
  assert.equal(completions, 1);
  response.resolve("одна общая реакция"); await sending;
  assert.deepEqual(f.sent, ["одна общая реакция"]);
});

test("switching or removing the source drops old replies and old capture requests", async t => {
  for (const replacement of ["https://owned.test/next", "", "not-a-url"]) {
    await t.test(replacement || "clear", async sub => {
      source = "https://owned.test/live";
      const entered = deferred<void>(), response = deferred<string>();
      const f = await fixture({ complete: async () => { entered.resolve(); return response.promise; } });
      sub.after(() => f.manager.dispose());
      const id = await observed(f), version = f.manager.state().streamVersion;
      const sending = f.internal.autoTick(); await entered.promise;
      source = replacement; await f.manager.switchUrl();
      response.resolve("ответ на прошлую трансляцию"); await sending;
      assert.equal(f.sent.length, 0); assert.equal(f.manager.analysisState().active, false);
      assert.ok(f.manager.state().streamVersion > version);
      assert.throws(() => f.manager.heartbeatAnalysis(id));
      await assert.rejects(f.manager.startAnalysis(false, version));
      assert.equal(f.manager.running, replacement.startsWith("https://"));
    });
  }
});

test("chat from a previous run is excluded from the new capture prompt", async t => {
  pushChat("previous-owner", "секрет старой трансляции", false);
  const boundary = recentChat().at(-1)!.id;
  const f = await fixture(); t.after(() => f.manager.dispose());
  await observed(f);
  pushChat("current-owner", "актуальный вопрос", false);
  await f.internal.autoTick();
  const data = JSON.parse(f.prompts[0]!.user);
  assert.ok(data.chat.some((item: { text: string }) => item.text === "актуальный вопрос"));
  assert.ok(!data.chat.some((item: { text: string }) => item.text === "секрет старой трансляции"));
  assert.ok(recentChat().some(item => item.id === boundary), "history remains available for the moderator");
});

test("paused runs accept fresh capture data but reject auto replies, stopped and unleased runs reject capture", async t => {
  const f = await fixture(); t.after(() => f.manager.dispose());
  await f.manager.pause();
  const id = await observed(f);
  await f.internal.autoTick();
  assert.equal(f.sent.length, 0); assert.equal(f.manager.analysisState().paused, true);
  f.internal.leased = false;
  assert.throws(() => f.manager.heartbeatAnalysis(id), /запустите/);
  await assert.rejects(f.manager.frameAnalysis(id, 2, jpeg), /запустите/);
  await assert.rejects(f.manager.startAnalysis(false, f.manager.state().streamVersion), /запустите/);
  await f.manager.stop();
  assert.equal(f.manager.analysisState().active, false);
});


test("a reply cancelled inside the browser send queue does not mark its account disconnected", async t => {
  const entered = deferred<void>(), queued = deferred<void>();
  const f = await fixture(); t.after(() => f.manager.dispose());
  await observed(f);
  const session = f.entry.session!;
  session.send = async (text, shouldSend) => {
    entered.resolve(); await queued.promise;
    if (shouldSend && !shouldSend()) throw new SendCancelledError();
    f.sent.push(text); return { confirmed: true };
  };
  const sending = f.internal.autoTick(); await entered.promise;
  await f.manager.pause(); await f.manager.resume();
  queued.resolve(); await sending;
  assert.deepEqual(f.sent, []);
  assert.equal(f.entry.status, "online");
  assert.equal(f.entry.session, session);
});

test("the default response delay is cancelled promptly instead of blocking the next run", async t => {
  const f = await fixture({ sleep: undefined }); t.after(() => f.manager.dispose());
  await observed(f);
  botRows[0]!.delay_min = 3600; botRows[0]!.delay_max = 3600;
  try {
    const sending = f.internal.autoTick();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(f.prompts.length, 1);
    await f.manager.pause(); await f.manager.resume();
    await sending;
    assert.deepEqual(f.sent, []);
    botRows[0]!.delay_min = 0; botRows[0]!.delay_max = 0;
    let keepAlive = setTimeout(() => {}, 1000);
    try { await f.internal.autoTick(); } finally { clearTimeout(keepAlive); }
    assert.equal(f.prompts.length, 2);
    assert.equal(f.sent.length, 1);
  } finally { botRows[0]!.delay_min = 0; botRows[0]!.delay_max = 0; }
});

test("server analysis shares one real manager context and remains independent of panel heartbeats", async t => {
  const f = await fixture(); t.after(() => f.manager.dispose());
  let opened = 0, closed = 0;
  Object.assign(f.entry.session!, { async createMediaCapture() {
    opened++;
    return { async poll() { return { frame: { bytes: jpeg, ageMs: 0 }, audioAvailable: false, error: null }; }, async stop() { closed++; } };
  } });
  await f.manager.startServerAnalysis(false, f.manager.state().streamVersion);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.manager.analysisState().source, "server");
  assert.equal(f.manager.analysisState().server.botId, 7); assert.equal(f.manager.analysisState().server.status, "capturing");
  assert.equal(opened, 1); assert.equal(f.analysis.context()?.visual?.text, "На экране стример собирает красный самолёт.");
  await f.internal.autoTick(); assert.equal(f.sent.length, 1);
  assert.throws(() => f.manager.heartbeatAnalysis(f.analysis.context()!.captureId), /серверный источник/);
  f.manager.stopServerAnalysis();
  assert.equal(f.manager.analysisState().source, null); assert.equal(f.analysis.context(), null); assert.equal(closed, 1);
});

test("browser and server sources cannot replace each other without an explicit stop", async t => {
  const f = await fixture(); t.after(() => f.manager.dispose());
  const id = await f.capture(false);
  await assert.rejects(f.manager.startServerAnalysis(false, f.manager.state().streamVersion), /остановите текущий источник/);
  assert.equal(f.manager.analysisState().source, "browser");
  f.manager.stopAnalysis(id); f.internal.entries.clear();
  await f.manager.startServerAnalysis(false, f.manager.state().streamVersion);
  assert.equal(f.manager.analysisState().server.status, "waiting");
  assert.equal(f.manager.analysisState().source, "server");
  await assert.rejects(f.capture(false), /остановите серверный/);
  await f.manager.stop();
  assert.equal(f.manager.analysisState().server.enabled, false); assert.equal(f.manager.analysisState().source, null);
});

test("server analysis rejects a stale run and missing keys without affecting connected accounts", async t => {
  const f = await fixture({}, { visionReady: false, speechReady: false }); t.after(() => f.manager.dispose());
  await assert.rejects(f.manager.startServerAnalysis(false, f.manager.state().streamVersion + 1), /изменилась/);
  await assert.rejects(f.manager.startServerAnalysis(false, f.manager.state().streamVersion), /не настроен/);
  assert.equal(f.manager.analysisState().source, null); assert.equal(f.manager.analysisState().server.enabled, false);
  assert.equal(f.entry.status, "online"); assert.equal(f.manager.running, true);
});
