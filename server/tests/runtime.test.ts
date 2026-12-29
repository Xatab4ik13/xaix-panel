import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { Browser } from "playwright-core";
import type { PoolClient } from "pg";
import { BrowserPool, JoinQueue, RuntimeBusyError, SerialGate } from "../src/lib/runtime.js";
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};
async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) { if (Date.now() > deadline) throw new Error("condition timed out"); await tick(); }
}
class FakeBrowser extends EventEmitter {
  connected = true; closed = 0;
  isConnected() { return this.connected; }
  async close() { this.closed++; this.connected = false; this.emit("disconnected"); }
  lose() { this.connected = false; this.emit("disconnected"); }
  asBrowser() { return this as unknown as Browser; }
}

test("SerialGate recovers after failure and never overlaps tasks", async () => {
  const gate = new SerialGate(); let active = 0, maximum = 0;
  const result = await Promise.allSettled(Array.from({ length: 20 }, (_, id) => gate.run(async () => {
    active++; maximum = Math.max(maximum, active); await tick(); active--;
    if (id === 3) throw new Error("expected"); return id;
  })));
  assert.equal(maximum, 1); assert.equal(result.filter(r => r.status === "fulfilled").length, 19);
});
test("1000 jobs reserve capacity synchronously and execute once", async () => {
  const seen = new Set<number>(); let simultaneous = 0, maximum = 0, completed = 0; let queue: JoinQueue;
  queue = new JoinQueue(12, 0, () => queue.snapshot.joining < 5, async id => {
    simultaneous++; maximum = Math.max(maximum, simultaneous); assert.ok(!seen.has(id)); seen.add(id);
    await tick(); simultaneous--; completed++;
  });
  for (let id = 0; id < 1000; id++) { queue.enqueue(id); queue.enqueue(id); }
  await until(() => completed === 1000 && queue.snapshot.joining === 0);
  assert.equal(maximum, 5); assert.equal(seen.size, 1000); assert.deepEqual(queue.snapshot, { queued: 0, joining: 0 });
});
test("capacity also sees external reservations made at task start", async () => {
  let reserved = 0, maximum = 0, complete = 0;
  const queue = new JoinQueue(20, 0, () => reserved < 3, async () => {
    reserved++; maximum = Math.max(maximum, reserved); await tick(); reserved--; complete++;
  });
  for (let i = 0; i < 100; i++) queue.enqueue(i);
  await until(() => complete === 100); assert.equal(maximum, 3);
});
test("duplicate active ID is ignored; remove/clear cancel dispatch microtasks", async () => {
  const running = deferred(); const seen: number[] = [];
  const queue = new JoinQueue(1, 0, () => true, async id => { seen.push(id); if (id === 1) await running.promise; });
  queue.enqueue(9); queue.remove(9); queue.enqueue(8); queue.clear(); queue.resume(); queue.enqueue(1);
  await until(() => seen.length === 1);
  queue.enqueue(1); queue.enqueue(1); queue.enqueue(2); queue.remove(2);
  running.resolve(); await until(() => queue.snapshot.joining === 0); assert.deepEqual(seen, [1]);
});
test("clear/restart fences stale queued jobs/errors and preserves same-ID exclusion", async () => {
  const old = deferred(); const seen: number[] = [], errors: unknown[] = []; let first = true;
  const queue = new JoinQueue(1, 0, () => true, async id => { seen.push(id); if (first) { first = false; await old.promise; } }, e => errors.push(e));
  queue.enqueue(1); queue.enqueue(2); await until(() => seen.length === 1);
  queue.clear(); queue.enqueue(1); queue.enqueue(3); queue.resume(); await tick(); assert.deepEqual(seen, [1]);
  old.reject(new Error("old run failed")); await until(() => seen.length === 3 && queue.snapshot.joining === 0);
  assert.deepEqual(seen, [1, 1, 3]); assert.deepEqual(errors, []);
});
test("pause blocks dispatch; throwing error reporter cannot stall queue", async () => {
  const seen: number[] = [];
  const queue = new JoinQueue(2, 0, () => true, async id => { seen.push(id); if (id === 1) throw new Error("job"); }, () => { throw new Error("reporter"); });
  queue.enqueue(1); queue.enqueue(2); queue.pause(); await tick(); assert.deepEqual(seen, []);
  queue.resume(); await until(() => seen.length === 2 && queue.snapshot.joining === 0); assert.deepEqual(seen, [1, 2]);
});
test("1000 browser reservations respect shard/context limits", async () => {
  const launched: FakeBrowser[] = [];
  const pool = new BrowserPool(4, 250, async () => { await tick(); const b = new FakeBrowser(); launched.push(b); return b.asBrowser(); }, () => {});
  const results = await Promise.all(Array.from({ length: 1000 }, (_, id) => pool.acquire(id)));
  assert.equal(new Set(results).size, 4); assert.equal(pool.snapshot.contexts, 1000); assert.equal(launched.length, 4);
  await assert.rejects(pool.acquire(1001), /лимит/); assert.equal(await pool.acquire(0), results[0]);
  pool.release(0, results[0]); assert.equal(await pool.acquire(1001), results[0]);
  await pool.close(); assert.equal(pool.snapshot.contexts, 0); assert.ok(launched.every(b => b.closed === 1));
});
test("browser loss affects one shard; delayed old events and intentional close do not repeat loss", async () => {
  const launched: FakeBrowser[] = [], lost: number[][] = [];
  const pool = new BrowserPool(2, 2, async () => { const b = new FakeBrowser(); launched.push(b); return b.asBrowser(); }, ids => lost.push(ids));
  for (const id of [1, 2, 3, 4]) await pool.acquire(id);
  launched[0]!.lose(); assert.deepEqual(lost, [[1, 2]]); assert.equal(pool.snapshot.contexts, 2);
  assert.equal(await pool.acquire(3), launched[1]!.asBrowser()); await pool.acquire(5);
  launched[0]!.emit("disconnected"); assert.deepEqual(lost, [[1, 2]]); assert.equal(pool.snapshot.contexts, 3);
  await pool.close(); assert.deepEqual(lost, [[1, 2]]);
});
test("close fences pending launch without waiting; stale release cannot evict replacement", async () => {
  const launch = deferred<Browser>(); const old = new FakeBrowser(), replacement = new FakeBrowser(); let calls = 0; const lost: number[][] = [];
  const pool = new BrowserPool(1, 2, () => ++calls === 1 ? launch.promise : Promise.resolve(replacement.asBrowser()), ids => lost.push(ids));
  const oldResult = assert.rejects(pool.acquire(1), /отменён/); await until(() => calls === 1);
  await pool.close(); const newAcquire = pool.acquire(1); launch.resolve(old.asBrowser()); await oldResult;
  assert.equal(await newAcquire, replacement.asBrowser()); assert.equal(old.closed, 1);
  pool.release(1, old.asBrowser()); assert.equal(pool.snapshot.contexts, 1); old.emit("disconnected"); assert.deepEqual(lost, []); await pool.close();
});
test("release invalidates pending acquisition", async () => {
  const launch = deferred<Browser>(); const b = new FakeBrowser(); let called = false;
  const pool = new BrowserPool(1, 1, () => { called = true; return launch.promise; }, () => {});
  const outcome = assert.rejects(pool.acquire(7), /отменён/); await until(() => called);
  pool.release(7); launch.resolve(b.asBrowser()); await outcome; assert.equal(pool.snapshot.contexts, 0); assert.equal(b.closed, 1);
});

// Lease tests inject fake connections; no database is contacted.
process.env["BOT_SECRET"] ??= "00".repeat(32);
process.env["JWT_SECRET"] ??= "runtime-test-only";
process.env["DATABASE_URL"] ??= "postgres://test:test@127.0.0.1:1/test";
const { RuntimeLease } = await import("../src/lib/runtime-lease.js");
class FakeClient extends EventEmitter {
  releases = 0;
  queryImpl: (sql: string) => Promise<{ rows: { ok: boolean }[] }> = async () => ({ rows: [{ ok: true }] });
  query(sql: string) { return this.queryImpl(sql); }
  release(destroy: boolean) { assert.equal(destroy, true); this.releases++; }
  asClient() { return this as unknown as PoolClient; }
}
test("runtime lease rejects duplicate acquisition and releases once", async () => {
  const client = new FakeClient(); const lease = new RuntimeLease(async () => client.asClient()); await lease.acquire(() => {});
  await assert.rejects(lease.acquire(() => {}), RuntimeBusyError); await lease.release(); await lease.release(); assert.equal(client.releases, 1);
});
test("runtime lease reports loss once without double release", async () => {
  const client = new FakeClient(); let lost = 0; const lease = new RuntimeLease(async () => client.asClient());
  await lease.acquire(() => { lost++; }); client.emit("error", new Error("lost")); client.emit("end"); await lease.release();
  assert.equal(lost, 1); assert.equal(client.releases, 1);
});
test("runtime lease frees rejected-lock and failed-query connections", async () => {
  for (const failure of [false, true]) {
    const client = new FakeClient(); client.queryImpl = async () => { if (failure) throw new Error("query"); return { rows: [{ ok: false }] }; };
    const lease = new RuntimeLease(async () => client.asClient()); await assert.rejects(lease.acquire(() => {})); await lease.release(); assert.equal(client.releases, 1);
  }
});
test("release/restart prevents stale acquisition replacing the new lease", async () => {
  const connect = deferred<PoolClient>(); const old = new FakeClient(), current = new FakeClient(); let count = 0, lost = 0;
  const lease = new RuntimeLease(() => ++count === 1 ? connect.promise : Promise.resolve(current.asClient()));
  const oldOutcome = assert.rejects(lease.acquire(() => { lost++; }), /отменён/);
  await lease.release(); await lease.acquire(() => { lost++; }); connect.resolve(old.asClient()); await oldOutcome;
  old.emit("error", new Error("stale")); assert.equal(lost, 0); assert.equal(old.releases, 1);
  await lease.release(); assert.equal(current.releases, 1);
});

test("clear cancels delayed dispatch timers without resurrecting previous jobs", async () => {
  const seen: number[] = [];
  const queue = new JoinQueue(2, 40, () => true, async id => { seen.push(id); });
  queue.enqueue(1); queue.enqueue(2);
  await until(() => seen.length === 1 && queue.snapshot.joining === 0);
  queue.clear();
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(seen, [1]);
  queue.enqueue(3); queue.resume();
  await until(() => seen.length === 2);
  assert.deepEqual(seen, [1, 3]);
});

test("a browser disconnected before listener attachment does not occupy capacity", async () => {
  const dead = new FakeBrowser(); dead.connected = false;
  const live = new FakeBrowser(); let calls = 0;
  const pool = new BrowserPool(1, 1, async () => (++calls === 1 ? dead : live).asBrowser(), () => {});
  await assert.rejects(pool.acquire(1), /отключён/);
  assert.equal(pool.snapshot.browsers, 0);
  assert.equal(dead.closed, 1);
  assert.equal(await pool.acquire(1), live.asBrowser());
  await pool.close();
});

test("release during lock query cancels stale result, preserving restarted lease", async () => {
  const lock = deferred<{ rows: { ok: boolean }[] }>();
  const old = new FakeClient(), current = new FakeClient();
  old.queryImpl = async () => lock.promise;
  let connections = 0, lost = 0;
  const lease = new RuntimeLease(async () => (++connections === 1 ? old : current).asClient());
  const oldOutcome = assert.rejects(lease.acquire(() => { lost++; }), /отменён/);
  await tick(); await lease.release(); await lease.acquire(() => { lost++; });
  lock.resolve({ rows: [{ ok: true }] }); await oldOutcome;
  old.emit("end"); assert.equal(lost, 0); assert.equal(old.releases, 1);
  await lease.release(); assert.equal(current.releases, 1);
});

test("connection error during lock acquisition rejects without reporting an active lease loss", async () => {
  const lock = deferred<{ rows: { ok: boolean }[] }>(); const client = new FakeClient();
  client.queryImpl = async () => lock.promise; let lost = 0;
  const lease = new RuntimeLease(async () => client.asClient());
  const outcome = assert.rejects(lease.acquire(() => { lost++; }), /потеряно/);
  await tick(); client.emit("error", new Error("query connection lost"));
  lock.resolve({ rows: [{ ok: true }] }); await outcome;
  assert.equal(lost, 0); assert.equal(client.releases, 1);
});

test("explicit retry can queue behind active ID while ordinary duplicates remain ignored", async () => {
  const first = deferred(); const seen: number[] = [];
  const queue = new JoinQueue(2, 0, () => true, async id => {
    seen.push(id); if (seen.length === 1) await first.promise;
  });
  queue.enqueue(7); await until(() => seen.length === 1);
  queue.enqueue(7); assert.equal(queue.snapshot.queued, 0);
  queue.enqueue(7, true); queue.enqueue(7, true);
  assert.equal(queue.snapshot.queued, 1);
  await tick(); assert.deepEqual(seen, [7]);
  first.resolve(); await until(() => seen.length === 2 && queue.snapshot.joining === 0);
  assert.deepEqual(seen, [7, 7]);
});
