import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CompositePlaybackLease, PlaybackJournalLock, type PlaybackLease } from "../src/lib/playback-journal-lock.js";

const linux = { skip: process.platform !== "linux" };
const delay = (milliseconds: number) => new Promise<void>(done => setTimeout(done, milliseconds));
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
async function folder(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), "playback-lock-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("journal flock excludes a second owner and preserves its private stable inode across release", linux, async t => {
  const directory = await folder(t), journal = join(directory, "private", "state.json");
  const first = new PlaybackJournalLock(journal), second = new PlaybackJournalLock(journal);
  t.after(async () => { await first.release(); await second.release(); });
  let lost = 0;
  await first.acquire(() => { lost++; });
  const before = await stat(`${journal}.lock`);
  assert.equal(before.mode & 0o777, 0o600);
  assert.equal((await stat(join(directory, "private"))).mode & 0o777, 0o700);
  await assert.rejects(second.acquire(() => {}), /другой API/);
  await assert.rejects(first.acquire(() => {}), /уже/);
  await first.release();
  await first.release();
  assert.equal(lost, 0);
  await second.acquire(() => {});
  assert.equal((await stat(`${journal}.lock`)).ino, before.ino);
  await second.release();
  assert.equal((await stat(`${journal}.lock`)).ino, before.ino);
});

test("missing flock fails closed without reporting an acquired lease", linux, async t => {
  const directory = await folder(t);
  const lock = new PlaybackJournalLock(join(directory, "state.json"), { flockCommand: join(directory, "missing-flock") });
  let lost = 0;
  await assert.rejects(lock.acquire(() => { lost++; }), /Не удалось запустить flock/);
  await lock.release();
  assert.equal(lost, 0);
});

test("a stuck helper is terminated within a bounded time without retaining the parent descriptor", linux, async t => {
  const directory = await folder(t), journal = join(directory, "state.json");
  const helper = join(directory, "stuck-flock");
  await writeFile(helper, `#!${process.execPath}\nprocess.on("SIGTERM", () => {}); setInterval(() => {}, 1000);\n`, { mode: 0o700 });
  const lock = new PlaybackJournalLock(journal, {
    flockCommand: helper, acquireTimeoutMs: 200, releaseTimeoutMs: 20,
  });
  const started = Date.now();
  await assert.rejects(lock.acquire(() => {}), /не подтвердил/);
  await lock.release();
  assert.ok(Date.now() - started < 2_000);
  const replacement = new PlaybackJournalLock(journal);
  await replacement.acquire(() => {});
  await replacement.release();
});

test("release cancels pending journal acquisition without a late held lock", linux, async t => {
  const directory = await folder(t), journal = join(directory, "state.json");
  const lock = new PlaybackJournalLock(journal);
  const rejected = assert.rejects(lock.acquire(() => {}), /отменено|удержать/);
  await lock.release();
  await rejected;
  const replacement = new PlaybackJournalLock(journal);
  await replacement.acquire(() => {});
  await replacement.release();
});

test("helper exit leaves the kernel lock owned by the parent file descriptor", linux, async t => {
  const directory = await folder(t), journal = join(directory, "state.json");
  const lock = new PlaybackJournalLock(journal), contender = new PlaybackJournalLock(journal);
  t.after(() => lock.release());
  let calls = 0;
  await lock.acquire(() => { calls++; });
  const child = (lock as unknown as { holder: { child: ChildProcess } }).holder.child;
  assert.equal(child.exitCode, 0);
  await assert.rejects(contender.acquire(() => {}), /другой API/);
  await lock.release();
  assert.equal(calls, 0);
  await contender.acquire(() => {});
  await contender.release();
});

test("API process death closes its file descriptor and permits a new owner", linux, async t => {
  const directory = await folder(t), journal = join(directory, "state.json");
  const moduleUrl = new URL("../src/lib/playback-journal-lock.ts", import.meta.url).href;
  const source = `import { PlaybackJournalLock } from ${JSON.stringify(moduleUrl)};
    const lock = new PlaybackJournalLock(${JSON.stringify(journal)});
    await lock.acquire(() => process.exit(2));
    process.stdout.write("OWNER_READY\\n");
    setInterval(() => {}, 1000);`;
  const owner = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
    shell: false, stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => { owner.kill("SIGKILL"); });
  await new Promise<void>((accept, reject) => {
    const timeout = setTimeout(() => reject(new Error("owner startup timeout")), 5_000);
    let output = "";
    owner.once("error", error => { clearTimeout(timeout); reject(error); });
    owner.once("exit", code => { clearTimeout(timeout); reject(new Error(`owner exited: ${code}`)); });
    owner.stdout!.on("data", chunk => {
      output += String(chunk);
      if (output.includes("OWNER_READY\n")) { clearTimeout(timeout); accept(); }
    });
  });
  const contender = new PlaybackJournalLock(journal);
  await assert.rejects(contender.acquire(() => {}), /другой API/);
  const exited = new Promise<void>(done => owner.once("exit", () => done()));
  owner.kill("SIGKILL");
  await exited;
  const deadline = Date.now() + 3_000;
  for (;;) {
    try { await contender.acquire(() => {}); break; }
    catch (error) { if (Date.now() >= deadline) throw error; await delay(20); }
  }
  await contender.release();
});

class FakeLease implements PlaybackLease {
  lost: () => void = () => {};
  constructor(private name: string, private events: string[], private wait = Promise.resolve(), private fail?: "acquire" | "release") {}
  async acquire(onLost: () => void) {
    this.events.push(`acquire:${this.name}`);
    this.lost = onLost;
    await this.wait;
    if (this.fail === "acquire") throw new Error(`${this.name} busy`);
  }
  async release() {
    this.events.push(`release:${this.name}`);
    if (this.fail === "release") throw new Error(`${this.name} cleanup failed`);
  }
}

test("composite acquires file before DB and releases DB before file exactly once", async () => {
  const events: string[] = [];
  const lease = new CompositePlaybackLease(new FakeLease("file", events), new FakeLease("db", events));
  await lease.acquire(() => {});
  const first = lease.release();
  assert.equal(lease.release(), first);
  await first;
  assert.deepEqual(events, ["acquire:file", "acquire:db", "release:db", "release:file"]);
});

test("DB acquisition failure releases the journal lock without granting ownership", async () => {
  const events: string[] = [];
  const lease = new CompositePlaybackLease(new FakeLease("file", events), new FakeLease("db", events, Promise.resolve(), "acquire"));
  await assert.rejects(lease.acquire(() => {}), /db busy/);
  await lease.release();
  assert.deepEqual(events, ["acquire:file", "acquire:db", "release:file"]);
});

test("lease loss during second acquisition rejects and cleans both leases", async () => {
  const events: string[] = [], acquired = deferred();
  const file = new FakeLease("file", events), db = new FakeLease("db", events, acquired.promise);
  const lease = new CompositePlaybackLease(file, db);
  let lost = 0;
  const outcome = assert.rejects(lease.acquire(() => { lost++; }), /потеряно/);
  await delay(0);
  file.lost(); db.lost();
  acquired.resolve();
  await outcome;
  await lease.release();
  assert.equal(lost, 1);
  assert.deepEqual(events, ["acquire:file", "acquire:db", "release:db", "release:file"]);
});

test("DB cleanup failure still releases the file lock", async () => {
  const events: string[] = [];
  const lease = new CompositePlaybackLease(new FakeLease("file", events), new FakeLease("db", events, Promise.resolve(), "release"));
  await lease.acquire(() => {});
  await assert.rejects(lease.release(), /db cleanup failed/);
  assert.deepEqual(events, ["acquire:file", "acquire:db", "release:db", "release:file"]);
});

test("DB lease loss keeps the real journal lock until controller cleanup releases the composite", linux, async t => {
  const directory = await folder(t), journal = join(directory, "state.json"), events: string[] = [];
  const db = new FakeLease("db", events);
  const lease = new CompositePlaybackLease(new PlaybackJournalLock(journal), db);
  const replacement = new PlaybackJournalLock(journal);
  t.after(async () => { await lease.release(); await replacement.release(); });
  let lost = 0;
  await lease.acquire(() => { lost++; });
  db.lost();
  assert.equal(lost, 1);
  await assert.rejects(replacement.acquire(() => {}), /другой API/);
  assert.deepEqual(events, ["acquire:db"]);
  await lease.release();
  await replacement.acquire(() => {});
  await replacement.release();
  assert.deepEqual(events, ["acquire:db", "release:db"]);
});
