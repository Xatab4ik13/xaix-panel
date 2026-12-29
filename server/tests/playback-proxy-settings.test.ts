import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import type { GuestProxyStorage } from "../src/lib/playback-proxy-settings.js";
import { PlaybackViewerPool } from "../src/lib/playback-viewers.js";

process.env.BOT_SECRET = "36".repeat(32);
process.env.JWT_SECRET = "guest-settings-test";
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/test";
const { PlaybackProxySettings } = await import("../src/lib/playback-proxy-settings.js");
const { createPlaybackRoutes } = await import("../src/routes/playback.js");
const { signSession } = await import("../src/lib/auth.js");
const authorization = "Bearer " + (await signSession({ id: 1, login: "owner", role: "owner" }));

function store(): GuestProxyStorage {
  let row = { version: 0, config_enc: null as string | null };
  return {
    async read() {
      return row;
    },
    async save(version, encrypted) {
      if (version !== row.version) return false;
      row = { version: version + 1, config_enc: encrypted };
      return true;
    },
  };
}
const a = { server: "http://127.0.0.1:5001", username: "first", password: "secret%25" };
const b = { server: "http://127.0.0.1:5002", username: "" };

test("guest slots preserve gaps, hide secrets, survive a restart and require explicit direct mode", async () => {
  const db = store();
  const settings = new PlaybackProxySettings(undefined, false, db);
  await settings.load();
  assert.equal(settings.resolve(2), undefined);
  const view = await settings.change(0, { kind: "save", slot: 2, input: a });
  assert.equal(view.items[0].passwordConfigured, true);
  assert(!JSON.stringify(view).includes(a.password));
  assert.throws(() => settings.resolve(2), /№1/);
  assert(!(await db.read()).config_enc!.includes(a.server));
  await assert.rejects(settings.change(1, { kind: "save", slot: 1, input: a }), /уже назначен/);
  await settings.change(1, { kind: "save", slot: 1, input: b });
  const restored = new PlaybackProxySettings(undefined, false, db);
  await restored.load();
  assert.deepEqual(restored.resolve(2), [{ server: b.server }, a]);
  await restored.change(2, { kind: "save", slot: 2, input: { server: a.server, username: a.username } });
  assert.equal(restored.resolve(2)![1].password, a.password);
  await assert.rejects(
    restored.change(3, { kind: "save", slot: 2, input: { server: b.server, username: a.username } }),
    /пароль заново/,
  );
  await restored.change(3, { kind: "remove", slot: 1 });
  assert.throws(() => restored.resolve(1), /№1/);
  await restored.change(4, { kind: "remove", slot: 2 });
  assert.throws(() => restored.resolve(1), /№1/);
  await restored.change(5, { kind: "mode", enabled: false });
  assert.equal(restored.resolve(1), undefined);
  await assert.rejects(settings.change(2, { kind: "mode", enabled: true }), { status: 412 });
  assert.equal(settings.version, 6);
});

test("a lost commit acknowledgement cannot silently launch guests in direct mode", async () => {
  const db = store();
  let offline = false;
  const settings = new PlaybackProxySettings(undefined, false, {
    async read() {
      if (offline) throw new Error("offline");
      return db.read();
    },
    async save(version, encrypted) {
      await db.save(version, encrypted);
      offline = true;
      throw new Error("lost acknowledgement");
    },
  });
  await settings.load();
  await assert.rejects(settings.change(0, { kind: "save", slot: 1, input: a }), { status: 503 });
  assert.throws(() => settings.resolve(1), { status: 503 });
  offline = false;
  const restored = await settings.read(false);
  assert.equal(restored.version, 1);
  assert.deepEqual(settings.resolve(1), [a]);
});

test("playback admission and a pending update exclude each other", async () => {
  const settings = new PlaybackProxySettings(undefined, false, store());
  await settings.load();
  await settings.exclusive(0, async () => {
    await assert.rejects(settings.change(0, { kind: "save", slot: 1, input: a }), { status: 409 });
  });
  const write = settings.change(0, { kind: "save", slot: 1, input: a });
  await assert.rejects(
    settings.exclusive(0, async () => settings.resolve(1)),
    { status: 409 },
  );
  await write;
  await assert.rejects(
    settings.exclusive(0, async () => settings.resolve(1)),
    { status: 412 },
  );
  assert.deepEqual(await settings.exclusive(1, async () => settings.resolve(1)), [a]);
});

test("file-backed slots are retained on first edit; mandatory proxy policies cannot be disabled", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "guest-proxy-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "proxies.json");
  await writeFile(file, JSON.stringify(["http://first:secret%2525@127.0.0.1:5001"]));
  const settings = new PlaybackProxySettings(file, false, store());
  await settings.load();
  assert.equal(settings.view(false).source, "file");
  await settings.change(0, { kind: "save", slot: 2, input: b });
  assert.deepEqual(settings.resolve(2), [a, { server: b.server }]);
  assert.equal(settings.view(false).source, "database");
  await assert.rejects(settings.change(1, { kind: "mode", enabled: false }), { status: 409 });
  const cluster = new PlaybackProxySettings(undefined, true, store());
  await cluster.load();
  assert.throws(() => cluster.resolve(1), /№1/);
  await assert.rejects(cluster.change(0, { kind: "mode", enabled: false }), { status: 409 });
});

test("guest proxy API authenticates, validates, protects concurrent edits and blocks changes during playback", async (t) => {
  const proxies = new PlaybackProxySettings(undefined, false, store());
  await proxies.load();
  const app = Fastify();
  const players = new PlaybackViewerPool({
    allowedOrigins: ["http://127.0.0.1:4100"],
    resolveProxies: (n) => proxies.resolve(n),
  });
  let busy = false;
  await app.register(
    createPlaybackRoutes(
      {
        state: () => ({ ...players.state(), running: busy }),
        start: (input) => players.start(input),
        stop: () => players.stop(),
        close: () => players.close(),
      },
      proxies,
    ),
  );
  t.after(() => app.close());
  const url = "/playback/proxies";
  const put = (slot: string, payload: object, version = 0) =>
    app.inject({
      method: "PUT",
      url: url + "/" + slot,
      payload,
      headers: { authorization, "if-match": '"' + version + '"' },
    });
  assert.equal((await app.inject({ url })).statusCode, 401);
  assert.equal((await app.inject({ url: url + "/1", method: "PUT", payload: a })).statusCode, 401);
  assert.equal(
    (await app.inject({ url: url + "/1", method: "PUT", payload: a, headers: { authorization } })).statusCode,
    428,
  );
  assert.equal((await put("0", a)).statusCode, 400);
  assert.equal((await put("101", a)).statusCode, 400);
  for (const server of ["socks5://localhost", "http://user:secret@localhost", "http://localhost/path"]) {
    const response = await put("1", { ...a, server });
    assert.equal(response.statusCode, 400);
    assert(!response.body.includes("secret"));
  }
  const saved = await put("2", a);
  assert.equal(saved.statusCode, 200);
  assert(!saved.body.includes("secret"));
  assert.equal((await put("1", b)).statusCode, 412);
  const launch = (proxySettingsVersion: number) =>
    app.inject({
      url: "/playback/start",
      method: "POST",
      headers: { authorization },
      payload: { url: "http://127.0.0.1:4100/watch", count: 2, proxySettingsVersion },
    });
  assert.equal((await launch(0)).statusCode, 412);
  assert.match((await launch(1)).json().error, /№1/);
  busy = true;
  assert.equal((await put("1", b, 1)).statusCode, 409);
  assert.equal((await put("mode", { enabled: false }, 1)).statusCode, 409);
  assert.equal(
    (await app.inject({ method: "DELETE", url: url + "/2", headers: { authorization, "if-match": '"1"' } }))
      .statusCode,
    409,
  );
  const read = await app.inject({ url, headers: { authorization } });
  assert.equal(read.json().running, true);
  assert.equal(read.json().version, 1);
  assert(!read.body.includes("secret"));
  const state = await app.inject({ url: "/playback/state", headers: { authorization } });
  assert.equal(state.json().proxySettingsVersion, 1);
  assert(!state.body.includes(a.server));
});
