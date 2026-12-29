import assert from "node:assert/strict";
import test from "node:test";
import { StreamAnalysis } from "../src/lib/stream-analysis.js";
import { ServerStreamCapture, type CaptureSource } from "../src/lib/server-stream-capture.js";
import type { MediaCapture, MediaSample } from "../src/adapter/browser-media.js";

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

function fixture(ready = true) {
  let clock = 1_000_000, frames = 0, clips = 0, invalidations = 0, stopped = 0;
  let selected: CaptureSource | null = null;
  let sample: MediaSample = { frame: { bytes: jpeg, ageMs: 0 }, audioAvailable: false, error: null };
  const media: MediaCapture = { async poll() { return sample; }, async stop() { stopped++; } };
  const source = (botId: number): CaptureSource => ({ botId, session: { async createMediaCapture() { return media; } } });
  const analysis = new StreamAnalysis({
    visionReady: ready, speechReady: ready,
    async describeFrame() { frames++; return "Локальный тестовый кадр"; },
    async transcribe() { clips++; return "Тестовая расшифровка провайдера-заглушки"; },
  }, () => clock);
  const capture = new ServerStreamCapture(analysis, () => selected, () => {}, () => { invalidations++; }, () => clock);
  return { capture, analysis, source, setSource(value: CaptureSource | null) { selected = value; }, setSample(value: MediaSample) { sample = value; },
    advance(ms: number) { clock += ms; }, counts: () => ({ frames, clips, invalidations, stopped }),
    dispose() { capture.dispose(); analysis.dispose(); } };
}

test("server capture without keys refuses before opening media or invoking providers", t => {
  const f = fixture(false); t.after(() => f.dispose());
  f.setSource(f.source(1));
  assert.throws(() => f.capture.start(true), /не настроен/);
  assert.equal(f.capture.state().enabled, false);
  assert.deepEqual(f.counts(), { frames: 0, clips: 0, invalidations: 0, stopped: 0 });
});

test("server mode waits for one online account, captures frames without an audio track, and keeps its lease alive", async t => {
  const f = fixture(); t.after(() => f.dispose());
  f.capture.start(true); await settle();
  assert.equal(f.capture.state().status, "waiting"); assert.equal(f.analysis.state().active, false);
  f.setSource(f.source(4)); await f.capture.tick(); await settle();
  assert.equal(f.capture.state().botId, 4); assert.equal(f.capture.state().audioAvailable, false);
  assert.equal(f.counts().frames, 1); assert.equal(f.counts().clips, 0);
  assert.equal(f.analysis.context()?.visual?.text, "Локальный тестовый кадр");
  f.setSample({ audioAvailable: false, error: "Нет видео" });
  for (let n = 0; n < 50; n++) { f.advance(1000); await f.capture.tick(); }
  assert.equal(f.analysis.state().active, true); assert.equal(f.analysis.context(), null);
  assert.equal(f.capture.state().error, "Нет видео"); assert.equal(f.counts().frames, 1);
});

test("source replacement invalidates old context synchronously and starts the next online account", async t => {
  const f = fixture(); t.after(() => f.dispose());
  f.setSource(f.source(1)); f.capture.start(false); await settle();
  const previousId = f.analysis.context()?.captureId; assert.ok(previousId);
  f.setSource(f.source(2)); f.capture.refreshSource();
  assert.equal(f.analysis.context(), null); assert.equal(f.counts().invalidations, 1);
  await settle();
  assert.equal(f.capture.state().botId, 2); assert.notEqual(f.analysis.context()?.captureId, previousId);
  assert.equal(f.counts().stopped, 1);
});

test("stop fences a pending media start and returns without waiting for recorder shutdown", async t => {
  const f = fixture(); t.after(() => f.dispose());
  let resolve!: (capture: MediaCapture) => void, mediaStopped = false;
  f.setSource({ botId: 7, session: { createMediaCapture: () => new Promise(done => { resolve = done; }) } });
  f.capture.start(false); assert.equal(f.capture.state().status, "starting");
  assert.deepEqual(f.capture.stop(), { ok: true }); assert.equal(f.analysis.state().active, false);
  resolve({ async poll() { throw new Error("late capture must not poll"); }, async stop() { mediaStopped = true; } });
  await settle();
  assert.equal(mediaStopped, true); assert.equal(f.counts().frames, 0); assert.equal(f.capture.state().status, "off");
});

test("bounded channels discard excess clips while a previous provider request is outstanding", async t => {
  let resolve!: (text: string) => void, frames = 0, clips = 0;
  const analysis = new StreamAnalysis({ visionReady: true, speechReady: true,
    describeFrame: () => { frames++; return new Promise(done => { resolve = done; }); },
    async transcribe() { clips++; return ""; } });
  const audio = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]);
  const media: MediaCapture = { async stop() {}, async poll(frame) { return { ...(frame ? { frame: { bytes: jpeg, ageMs: 0 } } : {}), audio: { bytes: audio, mimeType: "audio/webm", ageMs: 0 }, audioAvailable: true, error: null }; } };
  const source = { botId: 1, session: { async createMediaCapture() { return media; } } };
  const capture = new ServerStreamCapture(analysis, () => source, () => {}, () => {});
  t.after(() => { capture.dispose(); analysis.dispose(); });
  capture.start(true); await settle();
  await capture.tick(); await capture.tick();
  assert.equal(frames, 1); assert.equal(clips, 1);
  capture.stop(); resolve("Late observation"); await settle();
  assert.equal(analysis.context(), null);
});

test("media errors clear context and retry after backoff, not a tight loop", async t => {
  const f = fixture(); t.after(() => f.dispose());
  let attempts = 0;
  f.setSource({ botId: 1, session: { async createMediaCapture() { attempts++; throw new Error("Target page closed"); } } });
  f.capture.start(false); await settle();
  assert.equal(f.capture.state().status, "error"); assert.equal(f.analysis.context(), null);
  await f.capture.tick(); assert.equal(attempts, 1);
  f.advance(5000); await f.capture.tick(); assert.equal(attempts, 2);
});
