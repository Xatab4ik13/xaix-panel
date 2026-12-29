import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { existsSync } from "node:fs";
import { chromium, type Page } from "playwright-core";
import { BrowserMediaCapture } from "../src/adapter/browser-media.js";
import { createLabPlatform } from "../src/lab/platform.js";
import { demoMedia } from "../src/lab/media.js";

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

test("a timed-out media installation queues cleanup and never returns a live handle", async () => {
  const calls: unknown[] = [];
  let release!: () => void, installed = false;
  const installation = new Promise<void>(resolve => { release = () => { installed = true; resolve(); }; });
  const page = { evaluate(_fn: unknown, args: unknown) {
    calls.push(args);
    // Chromium executes the queued stop after the late synchronous installation.
    return calls.length === 1 ? installation : installation.then(() => { installed = false; });
  } } as unknown as Page;
  const capture = new BrowserMediaCapture(page, 15);
  await assert.rejects(capture.start(true), /Плеер не отвечает/);
  assert.equal(calls.length, 2);
  assert.equal(calls[1], (calls[0] as { id: string }).id);
  release(); await settle(); assert.equal(installed, false);
  await assert.rejects(capture.poll(true), /остановлен/);
});

test("recording existing audio uses audio-only tracks, complete bounded clips, and immediate recorder cleanup", async () => {
  let timerId = 0, stoppedVideo = false, stoppedAudio = false, recordings = 0;
  const timers = new Map<number, () => void>();
  const videoTrack = { kind: "video", readyState: "live", stop() { stoppedVideo = true; } };
  const audioTrack = { kind: "audio", readyState: "live", stop() { stoppedAudio = true; } };
  let tracks = [videoTrack, audioTrack];
  const stream = { getTracks: () => tracks, getVideoTracks: () => tracks.filter(track => track.kind === "video"), getAudioTracks: () => tracks.filter(track => track.kind === "audio"), removeTrack(track: unknown) { tracks = tracks.filter(item => item !== track); } };
  class Recorder {
    static isTypeSupported(type: string) { return type === "audio/webm;codecs=opus"; }
    state = "inactive";
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(received: typeof stream) { assert.deepEqual(received.getTracks(), [audioTrack]); recordings++; }
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      // An opaque fake MediaRecorder result; no audio waveform or playable sound is created.
      this.ondataavailable?.({ data: new Blob(["fake-existing-track-container"]) }); this.onstop?.();
    }
  }
  const video = { clientWidth: 320, clientHeight: 180, videoWidth: 320, videoHeight: 180, readyState: 4,
    paused: false, ended: false, currentTime: 1, getBoundingClientRect: () => ({ width: 320, height: 180 }), captureStream: () => stream };
  const context = vm.createContext({
    window: {}, document: { querySelectorAll: () => [video] }, MediaRecorder: Recorder, Blob, Uint8Array, btoa,
    __name: <T>(value: T) => value,
    setTimeout(fn: () => void) { timers.set(++timerId, fn); return timerId; }, clearTimeout(id: number) { timers.delete(id); },
  });
  const page = { evaluate(fn: Function, arg: unknown) { context.__arg = arg; return Promise.resolve(vm.runInContext(`(${fn.toString()})(__arg)`, context)); } } as unknown as Page;
  const capture = await new BrowserMediaCapture(page).start(true);
  const first = await capture.poll(false);
  assert.equal(first.audioAvailable, true); assert.equal(first.audio, undefined); assert.equal(stoppedVideo, true);
  const [id, finish] = [...timers][0]!; timers.delete(id); finish(); await settle();
  const complete = await capture.poll(false);
  assert.equal(complete.audio?.bytes.toString(), "fake-existing-track-container"); assert.equal(complete.audio?.mimeType, "audio/webm");
  assert.equal(recordings, 2); // Each segment has a fresh container, not a headerless timeslice.
  assert.equal((await capture.poll(false)).audio, undefined); // One pending clip, consumed once.
  await capture.stop();
  assert.equal(stoppedAudio, true); assert.equal(timers.size, 0);
});

test("real Chromium reads the owned silent video and reports no audio; pause and page close cannot invent media", { timeout: 30000 }, async t => {
  const executablePath = process.env.CHROMIUM_PATH || chromium.executablePath();
  if (!existsSync(executablePath)) {
    if (process.env.REQUIRE_BROWSER_TESTS === "1") throw new Error("Install Chromium or set CHROMIUM_PATH");
    t.skip("Chromium is not installed; set CHROMIUM_PATH to run actual media capture"); return;
  }
  const app = createLabPlatform({ pageHtml: "<h1>Owned local media</h1>", media: demoMedia, browserTest: { controlToken: "media-capture-test-control" } });
  await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const address = app.server.address(); assert.ok(address && typeof address !== "string");
  const browser = await chromium.launch({ executablePath, headless: true, args: ["--no-sandbox", "--mute-audio"] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript("window.__name = window.__name || ((f) => f)");
  await page.goto(`http://127.0.0.1:${address.port}/test/stream`);
  await page.waitForFunction(() => { const video = document.querySelector("video"); return video && video.readyState >= 2 && !video.paused && video.currentTime > 0; });
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  const capture = await new BrowserMediaCapture(page).start(true);
  const sample = await capture.poll(true);
  assert.ok(sample.frame && sample.frame.bytes.length > 1000); assert.equal(sample.frame.bytes[0], 0xff); assert.equal(sample.frame.bytes[1], 0xd8);
  assert.equal(sample.error, null); assert.equal(sample.audioAvailable, false); assert.equal(sample.audio, undefined);
  await page.evaluate(() => document.querySelector("video")!.pause());
  const paused = await capture.poll(true);
  assert.equal(paused.frame, undefined); assert.equal(paused.audio, undefined); assert.match(paused.error ?? "", /Нет воспроизводимого видео/);
  await capture.stop(); await page.close();
  await capture.stop(); assert.deepEqual(errors, []);
});
