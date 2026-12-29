import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { Browser, Page, PageScreenshotOptions } from "playwright-core";
import { PlaybackScreenshots } from "../src/lib/playback-screenshots.js";
import { PlaybackError, PlaybackViewerPool } from "../src/lib/playback-viewers.js";

const origin = "https://owned.test";
const url = origin + "/watch?private=hidden";
const jpeg = (label: string) => Buffer.concat([Buffer.from([255, 216, 255]), Buffer.from(label), Buffer.from([255, 217])]);
const status = (code: number) => (error: unknown) => error instanceof PlaybackError && error.status === code;

class TestPage extends EventEmitter {
  address = "about:blank";
  closed = false;
  captures: PageScreenshotOptions[] = [];
  hasVideo = true;
  capture = async (): Promise<Buffer> => jpeg("frame-" + this.captures.length);
  url() { return this.address; }
  isClosed() { return this.closed; }
  async goto(target: string) { this.address = target; return { ok: () => true }; }
  locator(selector: string) {
    return { selector, first: () => ({ waitFor: async () => {
      if (!this.hasVideo) throw new Error("No video on " + url);
    } }) };
  }
  async evaluate() {}
  async screenshot(options: PageScreenshotOptions) {
    if (this.closed) throw new Error("page closed");
    this.captures.push(options);
    return this.capture();
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }
}

// No Chromium, networking or filesystem access. The only source of pixels is TestPage.
function harness(configure: (page: TestPage, index: number) => void = () => {}, enabled = true) {
  const pages: TestPage[] = [];
  const allowed = new Set([origin]);
  const pool = new PlaybackViewerPool({
    managedOrigins: allowed, screenshots: enabled, sampleIntervalMs: 60_000, concurrency: 1,
    launch: async () => {
      const active: TestPage[] = [];
      return Object.assign(new EventEmitter(), {
        isConnected: () => true,
        async newContext() {
          const page = new TestPage();
          configure(page, pages.length);
          pages.push(page);
          active.push(page);
          return {
            async route() {}, async routeWebSocket() {}, async addInitScript() {},
            newPage: async () => page,
            newCDPSession: async () => Object.assign(new EventEmitter(), { async send() {} }),
            close: () => page.close(),
          };
        },
        async close() { await Promise.all(active.map(page => page.close())); },
      }) as unknown as Browser;
    },
  });
  const start = async (count = 1) => {
    pool.start({ url, count });
    for (let i = 0; i < 100 && pool.state().operation; i++) await tick();
    assert.equal(pool.state().operation, null);
    const { runId } = pool.screenshotState();
    assert.ok(runId);
    return runId;
  };
  return { pool, pages, start, allowed };
}

test("captures are opt-in and absent from worker playback metrics", async t => {
  const { pool, pages } = harness(undefined, false);
  t.after(() => pool.close());
  pool.start({ url, count: 1 });
  await tick();
  assert.equal(pool.state().opened, 1);
  assert.equal(pages[0].captures.length, 0);
  assert.ok(!("screenshots" in pool.state()));
});

test("the view exposes metadata only, reads are passive and refresh replaces just one guest's JPEG", async t => {
  const { pool, pages, start } = harness();
  t.after(() => pool.close());
  assert.deepEqual(pool.screenshotState(), { runId: null, items: [] });
  const run = await start(2);
  const entry = await pool.screenshot(run, 1, false);
  const other = await pool.screenshot(run, 2, false);
  assert.equal(entry.kind, "entry");
  assert.equal(entry.botId, 1);
  assert.equal(other.botId, 2);
  assert.equal(entry.jpegBase64, jpeg("frame-1").toString("base64"));
  assert.equal(pages[0].captures.length, 1);
  const options = pages[0].captures[0];
  assert.equal(options.type, "jpeg");
  assert.ok(!options.fullPage && !options.path);
  assert.ok(options.mask?.length);
  assert.ok(Number.isFinite(Date.parse(entry.capturedAt)));
  assert.doesNotMatch(JSON.stringify([pool.state(), pool.guestStates(), pool.screenshotState()]), /jpegBase64|hidden/);
  const manual = await pool.screenshot(run, 1, true);
  assert.equal(manual.kind, "manual");
  assert.equal(manual.jpegBase64, jpeg("frame-2").toString("base64"));
  assert.deepEqual(await pool.screenshot(run, 1, false), manual);
  assert.deepEqual(await pool.screenshot(run, 2, false), other);
  assert.equal(pool.screenshotState().items.length, 2);
  assert.deepEqual(pool.screenshotState().items.find(row => row.botId === 1),
    { botId: 1, kind: "manual", capturedAt: manual.capturedAt });
  assert.deepEqual(pages.map(page => page.captures.length), [2, 1]);
});

test("a late cookie refresh can replace only the entry frame", async () => {
  const shots = new PlaybackScreenshots(new Set([origin]));
  const page = new TestPage();
  await page.goto(url);
  shots.reset(true);
  const capture = (kind: "entry" | "manual" | "error") =>
    shots.capture(page as unknown as Page, 1, kind, () => true);
  assert.ok(await capture("entry"));
  assert.ok(await capture("entry"));
  assert.equal(shots.read(1)?.jpegBase64, jpeg("frame-2").toString("base64"));
  for (const kind of ["manual", "error"] as const) {
    assert.ok(await capture(kind));
    const previous = shots.read(1);
    assert.equal(await capture("entry"), false);
    assert.deepEqual(shots.read(1), previous);
  }
});

test("missing video saves a final image before teardown; stop keeps it until the next run", async t => {
  const { pool, pages, start } = harness((page, index) => { page.hasVideo = index !== 0; });
  t.after(() => pool.close());
  const run = await start();
  assert.equal(pool.state().failed, 1);
  assert.equal(pages[0].closed, true);
  const image = await pool.screenshot(run, 1, false);
  assert.equal(image.kind, "error");
  assert.equal(image.jpegBase64, jpeg("frame-2").toString("base64"));
  assert.doesNotMatch(JSON.stringify([image, pool.guestStates()]), /hidden/);
  await assert.rejects(pool.screenshot(run, 1, true), status(409));
  await pool.stop();
  assert.equal(pool.screenshotState().runId, run);
  assert.deepEqual(await pool.screenshot(run, 1, false), image);
  await assert.rejects(pool.screenshot(run, 1, true), status(409));
  const next = await start();
  assert.notEqual(next, run);
  await assert.rejects(pool.screenshot(run, 1, false), status(409));
  await assert.rejects(pool.screenshot(run, 1, true), status(409));
  assert.equal((await pool.screenshot(next, 1, false)).kind, "entry");
  assert.equal(pages[1].captures.length, 1);
});

test("capture failures do not interrupt playback or disclose raw browser errors", async t => {
  const { pool, pages, start } = harness(page => {
    page.capture = async () => { throw new Error("screenshot failed on " + url); };
  });
  t.after(() => pool.close());
  const run = await start();
  assert.equal(pool.state().opened, 1);
  assert.deepEqual(pool.screenshotState().items, []);
  await assert.rejects(pool.screenshot(run, 1, false), status(404));
  await assert.rejects(pool.screenshot(run, 1, true),
    error => error instanceof PlaybackError && !error.message.includes("hidden"));
  assert.equal(pool.state().failed, 0);
  assert.equal(pages[0].closed, false);
  assert.doesNotMatch(JSON.stringify([pool.state(), pool.guestStates()]), /hidden/);
});

test("a failed error capture preserves the last good image with its original label", async t => {
  const { pool, start } = harness(page => {
    page.hasVideo = false;
    page.capture = async () => {
      if (page.captures.length > 1) throw new Error("gone");
      return jpeg("entry");
    };
  });
  t.after(() => pool.close());
  const run = await start();
  assert.equal(pool.state().failed, 1);
  const retained = await pool.screenshot(run, 1, false);
  assert.equal(retained.kind, "entry");
  assert.equal(retained.jpegBase64, jpeg("entry").toString("base64"));
});

test("a page outside the allowlist is never captured, including a redirect during capture", async t => {
  const { pool, pages, start } = harness();
  t.after(() => pool.close());
  const run = await start(2);
  pages[0].address = "https://other.test/";
  await assert.rejects(pool.screenshot(run, 1, true), PlaybackError);
  assert.equal(pages[0].captures.length, 1);
  const page = pages[1];
  const good = await pool.screenshot(run, 2, false);
  page.capture = async () => { page.address = "https://other.test/"; return jpeg("wrong-origin"); };
  await assert.rejects(pool.screenshot(run, 2, true), PlaybackError);
  assert.equal(page.captures.length, 2);
  assert.deepEqual(await pool.screenshot(run, 2, false), good);
});

test("a manual capture finishing after stop begins cannot replace the last valid image", async t => {
  const { pool, pages, start } = harness();
  let finish!: (image: Buffer) => void;
  const pending = new Promise<Buffer>(resolve => { finish = resolve; });
  t.after(async () => { finish(jpeg("late")); await pool.close(); });
  const run = await start();
  const good = await pool.screenshot(run, 1, false);
  pages[0].capture = () => pending;
  const rejected = assert.rejects(pool.screenshot(run, 1, true), PlaybackError);
  await tick();
  await assert.rejects(pool.screenshot(run, 1, true), status(429));
  assert.equal(pages[0].captures.length, 2);
  const stopped = pool.stop();
  finish(jpeg("late"));
  await Promise.all([stopped, rejected]);
  assert.deepEqual(await pool.screenshot(run, 1, false), good);
});

test("removing the allowed origin also revokes access to its retained screenshots", async t => {
  const { pool, start, allowed } = harness();
  t.after(() => pool.close());
  const run = await start();
  await pool.stop();
  assert.equal(pool.screenshotState().items.length, 1);
  allowed.delete(origin);
  await assert.rejects(pool.screenshot(run, 1, false), status(404));
  assert.deepEqual(pool.screenshotState().items, []);
  allowed.add(origin);
  await assert.rejects(pool.screenshot(run, 1, false), status(404));
});

test("oversized frames cannot replace a valid capture and shutdown clears retained images", async t => {
  const { pool, pages, start } = harness();
  t.after(() => pool.close());
  const run = await start();
  const good = await pool.screenshot(run, 1, false);
  pages[0].capture = async () => Buffer.alloc(512 * 1024 + 1);
  await assert.rejects(pool.screenshot(run, 1, true), status(503));
  assert.deepEqual(await pool.screenshot(run, 1, false), good);
  await pool.close();
  assert.deepEqual(pool.screenshotState(), { runId: null, items: [] });
  await assert.rejects(pool.screenshot(run, 1, false), status(409));
});
