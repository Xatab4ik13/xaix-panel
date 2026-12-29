import test from "node:test";
import assert from "node:assert/strict";
import { StreamAnalysis, AnalysisError, registerAnalysisRoutes } from "../src/lab/analysis.js";
import { createLabPlatform } from "../src/lab/platform.js";
import type { StreamProviders } from "../src/lib/stream-ai.js";

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9]);
const audio = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(12)]);
const providers = (override: Partial<StreamProviders> = {}): StreamProviders => ({
  visionReady: true, speechReady: true,
  describeFrame: async () => "На экране человек показывает карту",
  transcribe: async () => "Сейчас объясню следующий маршрут",
  ...override,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
const status = (code: number) => (error: unknown) => error instanceof AnalysisError && error.status === code;

test("analysis combines actual frame and speech observations, independently expires each channel", async t => {
  let clock = 1000;
  const analysis = new StreamAnalysis(providers(), () => clock);
  t.after(() => analysis.dispose());
  const { sessionId } = analysis.start(true);
  assert.equal(analysis.context(), null);
  await analysis.frame(sessionId, 1, jpeg);
  clock += 5000;
  await analysis.audio(sessionId, 1, "audio/webm", audio);
  assert.equal(analysis.context()?.visual?.text, "На экране человек показывает карту");
  assert.equal(analysis.context()?.transcript[0].text, "Сейчас объясню следующий маршрут");
  const returned = analysis.context()!;
  returned.transcript[0].text = "changed by caller";
  assert.notEqual(analysis.context()?.transcript[0].text, "changed by caller");
  for (let i = 0; i < 4; i++) { clock += 10000; analysis.heartbeat(sessionId); }
  assert.equal(analysis.context()?.visual, null);
  assert.equal(analysis.context()?.transcript.length, 1);
  clock += 5001;
  analysis.heartbeat(sessionId);
  assert.equal(analysis.context(), null);
  assert.equal(analysis.state().active, true);
  assert.equal(analysis.state().fresh, false);
});

test("capture lease expires and aborts pending analysis; late response cannot repopulate a new capture", async t => {
  let clock = 0;
  const pending = deferred<string>();
  let signal: AbortSignal | undefined;
  const analysis = new StreamAnalysis(providers({ describeFrame: async (_jpeg, supplied) => { signal = supplied; return pending.promise; } }), () => clock);
  t.after(() => analysis.dispose());
  const old = analysis.start(true);
  const work = analysis.frame(old.sessionId, 1, jpeg);
  clock = 20000;
  assert.equal(analysis.state().active, false);
  assert.equal(signal?.aborted, true);
  const current = analysis.start(false);
  pending.resolve("Старый кадр");
  await assert.rejects(work, status(409));
  assert.notEqual(current.sessionId, old.sessionId);
  assert.equal(analysis.context(), null);
  assert.equal(analysis.state().busy.vision, false);
});

test("one in-flight request per channel, rate limits and sequence checks bound analysis work", async t => {
  let clock = 0;
  const pending = deferred<string>();
  let calls = 0;
  const analysis = new StreamAnalysis(providers({ describeFrame: async () => { calls++; return pending.promise; } }), () => clock);
  t.after(() => analysis.dispose());
  const { sessionId } = analysis.start(true);
  const first = analysis.frame(sessionId, 1, jpeg);
  await assert.rejects(analysis.frame(sessionId, 2, jpeg), status(429));
  await analysis.audio(sessionId, 1, "audio/webm", audio);
  pending.resolve("Первый кадр");
  await first;
  await assert.rejects(analysis.frame(sessionId, 1, jpeg), status(409));
  await assert.rejects(analysis.frame(sessionId, 2, jpeg), status(429));
  clock += 3000;
  await analysis.frame(sessionId, 2, jpeg);
  assert.equal(calls, 2);
});

test("a vision outage does not block speech, and silence does not invent a transcript", async t => {
  let fail = true;
  let speech = "На улице идёт дождь";
  let clock = 0;
  const analysis = new StreamAnalysis(providers({
    describeFrame: async () => { if (fail) throw new Error("Провайдер кадров недоступен"); return "Мокрая дорога"; },
    transcribe: async () => speech,
  }), () => clock);
  t.after(() => analysis.dispose());
  const { sessionId } = analysis.start(true);
  await assert.rejects(analysis.frame(sessionId, 1, jpeg), status(502));
  await analysis.audio(sessionId, 1, "audio/webm", audio);
  assert.equal(analysis.context()?.visual, null);
  assert.equal(analysis.context()?.transcript.length, 1);
  assert.match(analysis.state().errors.vision!, /недоступен/);
  clock += 4000; fail = false; speech = "";
  await analysis.frame(sessionId, 2, jpeg);
  await analysis.audio(sessionId, 2, "audio/webm", audio);
  assert.equal(analysis.context()?.transcript.length, 1);
  assert.equal(analysis.state().errors.vision, null);
});

test("start validates configured channels, stop fences tokens and transcript storage is bounded", async t => {
  const missing = new StreamAnalysis(providers({ visionReady: false }));
  t.after(() => missing.dispose());
  assert.throws(() => missing.start(false), status(409));
  const silent = new StreamAnalysis(providers({ speechReady: false }));
  t.after(() => silent.dispose());
  assert.throws(() => silent.start(true), status(409));
  const noAudio = silent.start(false);
  await assert.rejects(silent.audio(noAudio.sessionId, 1, "audio/webm", audio), status(409));
  assert.throws(() => silent.start(false), status(409));
  silent.stop(noAudio.sessionId);
  assert.throws(() => silent.heartbeat(noAudio.sessionId), status(409));
  let clock = 0;
  const analysis = new StreamAnalysis(providers({ transcribe: async () => "Я".repeat(4000) }), () => clock);
  t.after(() => analysis.dispose());
  const { sessionId } = analysis.start(true);
  for (let sequence = 1; sequence <= 12; sequence++) { clock += 6000; await analysis.audio(sessionId, sequence, "audio/webm", audio); }
  assert.equal(analysis.state().transcript.length, 3);
  assert.ok(analysis.state().transcript.reduce((n, line) => n + line.text.length, 0) <= 12000);
  analysis.stopAll();
  assert.equal(analysis.context(), null);
  assert.equal(analysis.state().transcript.length, 0);
  assert.equal(analysis.state().active, false);
  analysis.dispose();
  assert.throws(() => analysis.start(true), status(409));
});

test("analysis HTTP routes validate payloads and formats before any paid request", async t => {
  let calls = 0;
  const analysis = new StreamAnalysis(providers({ describeFrame: async () => { calls++; return "кадр"; } }));
  const app = createLabPlatform({ pageHtml: "test", media: Buffer.alloc(1) });
  registerAnalysisRoutes(app, analysis);
  t.after(() => app.close());
  const post = (url: string, payload: unknown) => app.inject({ method: "POST", url, payload: payload as object });
  assert.equal((await post("/lab/analysis/start", {})).statusCode, 400);
  const { sessionId } = (await post("/lab/analysis/start", { audio: true })).json();
  const frame = { sessionId, sequence: 1, data: jpeg.toString("base64") };
  for (const payload of [{ ...frame, sequence: 0 }, { ...frame, data: "not base64" }, { ...frame, data: Buffer.from("bad jpeg").toString("base64") }, { ...frame, data: Buffer.alloc(385 * 1024).toString("base64") }]) {
    assert.equal((await post("/lab/analysis/frame", payload)).statusCode, 400);
  }
  assert.equal(calls, 0);
  assert.equal((await post("/lab/analysis/audio", { sessionId, sequence: 1, mimeType: "audio/webm", data: Buffer.from("not standalone audio").toString("base64") })).statusCode, 400);
  assert.equal((await post("/lab/analysis/frame", frame)).statusCode, 200);
  assert.equal(calls, 1);
  assert.equal((await post("/lab/analysis/audio", { sessionId, sequence: 1, mimeType: "audio/webm", data: audio.toString("base64") })).statusCode, 200);
  const response = await app.inject({ method: "POST", url: "/lab/analysis/stop", headers: { origin: "https://unrelated.invalid" }, payload: { sessionId } });
  assert.equal(response.statusCode, 403);
  assert.equal(analysis.state().active, true);
  assert.equal((await post("/lab/analysis/stop", { sessionId })).statusCode, 200);
  assert.equal((await post("/lab/analysis/heartbeat", { sessionId })).statusCode, 409);
});

test("queue age is retained in observation time instead of making old media appear fresh", async t => {
  let clock = 30000;
  const analysis = new StreamAnalysis(providers(), () => clock);
  t.after(() => analysis.dispose());
  const { sessionId } = analysis.start(true);
  await analysis.audio(sessionId, 1, "audio/webm", audio, 15000);
  assert.equal(analysis.context()?.observedAt, 15000);
  for (let i = 0; i < 3; i++) { clock += 10000; analysis.heartbeat(sessionId); }
  assert.equal(analysis.context(), null);
  await assert.rejects(analysis.audio(sessionId, 2, "audio/webm", audio, -1), status(400));
});
