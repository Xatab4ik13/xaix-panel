import assert from "node:assert/strict";
import test from "node:test";
import type { PlaybackControl } from "../src/lib/playback-cluster-types.js";
import type { PlaybackState } from "../src/lib/playback-viewers.js";

process.env["BOT_SECRET"] ??= "00".repeat(32);
process.env["JWT_SECRET"] ??= "playback-service-test-only";
process.env["DATABASE_URL"] ??= "postgres://test:test@127.0.0.1:1/test";
const { OwnedPlaybackControl, stopPlaybackAndConfirm } = await import("../src/lib/playback-service.js");

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
const empty: PlaybackState = {
  enabled: true, running: false, operation: null, url: null, target: 0,
  opened: 0, playing: 0, stalled: 0, failed: 0, browsers: 0, contexts: 0,
  networkBytes: 0, framesDecoded: 0, framesDropped: 0, sampledAt: null,
  errors: [], allowedOrigins: [], durationSeconds: 0, videoSizes: {},
  proxyMode: "direct", assignedProxies: 0,
};
const request = { url: "https://stream.example/live", count: 100 };

class FakeLease {
  acquires = 0;
  releases = 0;
  held = false;
  lost: () => void = () => {};
  constructor(private wait: Promise<void> = Promise.resolve(), private conflict = false) {}
  async acquire(onLost: () => void) {
    this.acquires++;
    this.lost = onLost;
    await this.wait;
    if (this.conflict) throw new Error("Другой API уже удерживает управление");
    this.held = true;
  }
  async release() {
    if (!this.held) return;
    this.held = false;
    this.releases++;
  }
}
class FakeControl implements PlaybackControl {
  starts: { url: string; count: number }[] = [];
  stops = 0;
  closes = 0;
  current = { ...empty };
  closeResult = () => Promise.resolve();
  state() { return this.current; }
  start(input: { url: string; count: number }) {
    this.starts.push(input);
    return this.current;
  }
  async stop() { this.stops++; return this.current; }
  async close() { this.closes++; await this.closeResult(); }
}

test("playback service constructs and starts a controller only after acquiring leadership", async () => {
  const acquired = deferred(), lease = new FakeLease(acquired.promise);
  const controller = new FakeControl(), fallback = new FakeControl();
  let created = 0;
  const service = new OwnedPlaybackControl(lease, () => { created++; return controller; }, fallback);
  await assert.rejects(service.start(request), /не готово/);
  assert.equal(lease.acquires, 0);
  assert.equal(created, 0);
  assert.deepEqual(fallback.starts, []);
  const initialization = service.initialize();
  assert.equal(service.initialize(), initialization);
  const start = service.start(request);
  await tick();
  assert.equal(lease.acquires, 1);
  assert.equal(created, 0);
  assert.deepEqual(controller.starts, []);
  acquired.resolve();
  await initialization;
  await start;
  assert.equal(created, 1);
  assert.deepEqual(controller.starts, [request]);
  assert.deepEqual(fallback.starts, []);
  await service.close();
  assert.equal(lease.releases, 1);
});

test("a rejected second owner never constructs a controller or runs recovery", async () => {
  const lease = new FakeLease(Promise.resolve(), true), fallback = new FakeControl();
  let created = 0;
  const service = new OwnedPlaybackControl(lease, () => { created++; return new FakeControl(); }, fallback);
  await assert.rejects(service.initialize(), /Другой API/);
  await assert.rejects(service.start(request), /Другой API/);
  assert.equal(created, 0);
  assert.deepEqual(fallback.starts, []);
  await service.close();
  assert.equal(lease.held, false);
  assert.equal(fallback.closes, 1);
});

test("lease loss blocks new launches immediately and initiates controller cleanup", async () => {
  const lease = new FakeLease(), controller = new FakeControl(), fallback = new FakeControl();
  const closing = deferred();
  controller.closeResult = () => closing.promise;
  const service = new OwnedPlaybackControl(lease, () => controller, fallback);
  await service.initialize();
  await service.start(request);
  lease.lost();
  assert.equal(controller.closes, 1);
  await assert.rejects(service.start(request), /не готово|потеряно/);
  assert.equal(controller.starts.length, 1);
  assert.equal(service.state().enabled, false);
  assert.match(service.state().errors.join(" "), /Потеряно право управления/);
  // Stop remains available to retry cleanup of the current run after lease loss.
  await service.stop();
  assert.equal(controller.stops, 1);
  closing.resolve();
  await service.close();
  assert.equal(lease.releases, 1);
  assert.equal(fallback.closes, 0);
});

test("leadership lost while acquisition finishes cannot construct or launch a controller", async () => {
  const acquired = deferred(), lease = new FakeLease(acquired.promise), fallback = new FakeControl();
  let created = 0;
  const service = new OwnedPlaybackControl(lease, () => { created++; return new FakeControl(); }, fallback);
  const initialization = assert.rejects(service.initialize(), /потеряно/);
  const start = assert.rejects(service.start(request), /потеряно/);
  lease.lost();
  acquired.resolve();
  await initialization;
  await start;
  assert.equal(created, 0);
  assert.equal(lease.releases, 1);
  assert.deepEqual(fallback.starts, []);
  await service.close();
  assert.equal(lease.releases, 1);
});

test("close during pending acquisition fences initialization and releases the acquired lease", async () => {
  const acquired = deferred(), lease = new FakeLease(acquired.promise), fallback = new FakeControl();
  let created = 0;
  const service = new OwnedPlaybackControl(lease, () => { created++; return new FakeControl(); }, fallback);
  const initialization = assert.rejects(service.initialize(), /потеряно/);
  const close = service.close();
  assert.equal(service.close(), close);
  await assert.rejects(service.start(request), /не готово|потеряно/);
  await tick();
  assert.equal(created, 0);
  assert.equal(fallback.closes, 0);
  acquired.resolve();
  await initialization;
  await close;
  assert.equal(created, 0);
  assert.equal(fallback.closes, 1);
  assert.equal(lease.held, false);
  assert.equal(lease.releases, 1);
});

test("controller construction failure releases ownership without admitting a start", async () => {
  const lease = new FakeLease(), fallback = new FakeControl();
  let created = 0;
  const service = new OwnedPlaybackControl(lease, () => {
    created++;
    throw new Error("Журнал недоступен");
  }, fallback);
  await assert.rejects(service.initialize(), /Журнал недоступен/);
  await assert.rejects(service.start(request), /Журнал недоступен/);
  assert.equal(created, 1);
  assert.equal(lease.releases, 1);
  assert.equal(lease.held, false);
  assert.deepEqual(fallback.starts, []);
  await service.close();
});

test("cleanup is idempotent and releases ownership even when controller shutdown fails", async () => {
  const lease = new FakeLease(), controller = new FakeControl();
  controller.closeResult = async () => { throw new Error("Удалённый сервер не ответил"); };
  const service = new OwnedPlaybackControl(lease, () => controller, new FakeControl());
  await service.initialize();
  const close = service.close();
  assert.equal(service.close(), close);
  await assert.rejects(close, /не ответил/);
  await assert.rejects(service.close(), /не ответил/);
  await assert.rejects(service.start(request), /не готово|потеряно/);
  assert.equal(controller.closes, 1);
  assert.equal(lease.held, false);
  assert.equal(lease.releases, 1);
});

test("closing before initialization prevents later controller creation", async () => {
  const lease = new FakeLease(), fallback = new FakeControl();
  let created = 0;
  const service = new OwnedPlaybackControl(lease, () => { created++; return new FakeControl(); }, fallback);
  await service.close();
  await assert.rejects(service.initialize(), /потеряно/);
  await assert.rejects(service.start(request), /не готово|потеряно/);
  assert.equal(created, 0);
  assert.equal(lease.held, false);
  assert.equal(fallback.closes, 1);
});

test("global Stop cannot confirm success until remote sessions are confirmed stopped", async () => {
  const controller = new FakeControl();
  controller.current = { ...empty, running: true, operation: "stopping" };
  await assert.rejects(stopPlaybackAndConfirm(controller), /не подтверждена/);
  assert.equal(controller.stops, 1);
  controller.current = { ...empty };
  await stopPlaybackAndConfirm(controller);
  assert.equal(controller.stops, 2);
});
