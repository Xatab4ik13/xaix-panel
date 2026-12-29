import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { PlaybackViewerPool } from "../src/lib/playback-viewers.js";
import { PlaybackCluster } from "../src/lib/playback-cluster.js";
import type { OriginStorage } from "../src/lib/playback-origins.js";

process.env.BOT_SECRET = "58".repeat(32);
process.env.JWT_SECRET = "origins-test";
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/test";
const { PlaybackOriginSettings } = await import("../src/lib/playback-origins.js");
const { PlaybackProxySettings } = await import("../src/lib/playback-proxy-settings.js");
const { createPlaybackRoutes } = await import("../src/routes/playback.js");
const { signSession } = await import("../src/lib/auth.js");
const owner = "Bearer " + (await signSession({ id: 1, login: "owner", role: "owner" }));
const moderator = "Bearer " + (await signSession({ id: 2, login: "mod", role: "moderator" }));

function memory(): OriginStorage {
  let row = { version: 0, allowed_origins: null as string[] | null };
  return {
    async read() {
      return row;
    },
    async save(version, allowed_origins) {
      if (row.version !== version) return false;
      row = { version: version + 1, allowed_origins: [...allowed_origins] };
      return true;
    },
  };
}

const seed = "https://seed.example.test";
const site = "https://video.example.test";
test("first change preserves environment entries and removing the last persists across restart", async () => {
  const db = memory();
  const list = new PlaybackOriginSettings([seed + "/", seed], db);
  const viewers = new PlaybackViewerPool({ managedOrigins: list.allowed, assetOrigins: [seed] });
  await list.load();
  assert.deepEqual(viewers.state().allowedOrigins, [seed]);
  await list.change(0, "add", "Video.Example.Test:443/");
  assert.deepEqual(viewers.state().allowedOrigins, [seed, site]);
  await assert.rejects(list.change(1, "add", site + "/"), { status: 409 });
  await list.change(1, "remove", seed);
  assert.throws(() => viewers.start({ url: seed + "/video", count: 1 }), { status: 400 });
  assert.throws(() => viewers.start({ url: site + ":8443/video", count: 1 }), { status: 400 });
  assert.throws(() => viewers.start({ url: "https://sub.video.example.test", count: 1 }), { status: 400 });
  await list.change(2, "remove", site);
  assert.equal(viewers.state().enabled, false);
  assert.throws(() => viewers.start({ url: site, count: 1 }), { status: 409 });
  const restored = new PlaybackOriginSettings([seed], db);
  await restored.load();
  assert.deepEqual([...restored.allowed], []);
  assert.equal(restored.version, 3);
  await restored.change(3, "add", "http://127.0.0.1:4100/");
  assert.deepEqual([...restored.allowed], ["http://127.0.0.1:4100"]);
  await viewers.close();
});

test("input is a single origin with no credentials, paths, wildcard or external HTTP", async () => {
  const list = new PlaybackOriginSettings([], memory());
  await list.load();
  for (const value of [
    "",
    "http://video.example.test",
    "*.example.test",
    "https://user:pass@private.test",
    "https://video.example.test/watch/..",
    site + "/?",
    site + "#",
    site + "?key=secret",
    "ftp://example.test",
    "https://localhost:0",
    "https://",
    "https://x..test",
    "https://foo\\bar.test",
    "file:///a",
    "example.test,abc.test",
    "https://a.test:65536",
    "https://*.example.test",
    "https://%2A.example.test",
  ]) {
    await assert.rejects(list.change(0, "add", value), { status: 400 }, value);
  }
  assert.equal(list.version, 0);
  await list.change(0, "add", "https://пример.рф:8443/");
  assert.deepEqual([...list.allowed], [new URL("https://пример.рф:8443").origin]);
});

test("conflicts and lost database acknowledgements cannot keep a revoked address enabled", async () => {
  const db = memory();
  const list = new PlaybackOriginSettings([seed], db);
  const stale = new PlaybackOriginSettings([seed], db);
  await Promise.all([list.load(), stale.load()]);
  await list.change(0, "remove", seed);
  await assert.rejects(stale.change(0, "add", site), { status: 412 });
  assert.deepEqual([...stale.allowed], []);
  await stale.change(1, "add", site);
  const lost = new PlaybackOriginSettings([seed], {
    read: db.read,
    async save(version, values) {
      await db.save(version, values);
      throw new Error("lost acknowledgement");
    },
  });
  await lost.load();
  await assert.rejects(lost.change(2, "remove", site), { status: 503 });
  assert(lost.needsReload);
  assert.equal(lost.allowed.size, 0);
  await lost.load();
  assert.equal(lost.version, 3);
  assert(!lost.needsReload);
  assert.equal(lost.allowed.size, 0);
});

test("only the owner can change an idle list and no start crosses a pending edit", async (t) => {
  const db = memory();
  let release!: () => void, entered!: () => void;
  const saving = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const saved = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sites = new PlaybackOriginSettings([seed], {
    read: db.read,
    async save(version, values) {
      entered();
      await saved;
      return db.save(version, values);
    },
  });
  const proxies = new PlaybackProxySettings(undefined, false, {
    async read() {
      return { version: 0, config_enc: null };
    },
    async save() {
      return false;
    },
  });
  await Promise.all([sites.load(), proxies.load()]);
  const app = Fastify();
  let running = false;
  const viewers = new PlaybackViewerPool({ managedOrigins: sites.allowed });
  await app.register(
    createPlaybackRoutes(
      {
        state: () => ({ ...viewers.state(), running }),
        start: () => {
          running = true;
        },
        stop: async () => {
          running = false;
        },
        close: () => viewers.close(),
      },
      proxies,
      sites,
    ),
  );
  t.after(() => app.close());
  const url = "/playback/origins";
  const edit = (method: "PUT" | "DELETE", origin: string, version = 0, authorization = owner) =>
    app.inject({
      url,
      method,
      payload: { origin },
      headers: { authorization, "if-match": '"' + version + '"' },
    });
  const state = (authorization: string) => app.inject({ url: "/playback/state", headers: { authorization } });
  const launch = () =>
    app.inject({
      method: "POST",
      url: "/playback/start",
      headers: { authorization: moderator },
      payload: { url: seed, count: 1 },
    });
  assert.equal((await state(moderator)).json().canManageOrigins, false);
  assert.equal((await state(owner)).json().canManageOrigins, true);
  for (const method of ["PUT", "DELETE"] as const) {
    assert.equal((await app.inject({ url, method, payload: { origin: site } })).statusCode, 401);
    assert.equal((await edit(method, site, 0, moderator)).statusCode, 403);
    assert.equal(
      (await app.inject({ url, method, headers: { authorization: owner }, payload: { origin: site } })).statusCode,
      428,
    );
  }
  assert.equal((await edit("PUT", site + "/path")).statusCode, 400);
  const pending = edit("PUT", site).then((res) => res);
  await saving;
  try {
    assert.equal((await launch()).statusCode, 409);
    assert.equal((await edit("DELETE", seed)).statusCode, 409);
  } finally {
    release();
  }
  const response = await pending;
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().originsVersion, 1);
  assert.deepEqual(response.json().allowedOrigins, [seed, site]);
  assert.equal((await edit("DELETE", seed)).statusCode, 412);
  assert.equal((await launch()).json().canManageOrigins, false);
  assert.equal((await edit("DELETE", seed, 1)).statusCode, 409);
  assert.equal((await edit("PUT", "https://other.test", 1)).statusCode, 409);
  await app.inject({ url: "/playback/stop", method: "POST", headers: { authorization: owner }, payload: {} });
  assert.deepEqual((await edit("DELETE", seed, 1)).json().allowedOrigins, [site]);
  assert.equal((await edit("DELETE", site, 2)).json().enabled, false);
});

test("cluster coordinator can recover with an empty list and still rejects unlisted origins", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "origin-test-"));
  const sites = new PlaybackOriginSettings([], memory());
  await sites.load();
  const cluster = new PlaybackCluster({
    managedOrigins: sites.allowed,
    journalPath: join(dir, "state.json"),
    autoPoll: false,
    workers: [{ id: "test", origin: "https://worker.example.test", capacity: 1, token: "a".repeat(40) }],
    proxies: [{ server: "http://127.0.0.1:4000" }],
    fetch: async () => {
      throw new Error("unexpected request");
    },
  });
  t.after(async () => {
    await cluster.close();
    await rm(dir, { recursive: true, force: true });
  });
  await cluster.ready();
  assert.equal(cluster.state().enabled, false);
  await assert.rejects(cluster.start({ url: site, count: 1 }), { status: 403 });
  await sites.change(0, "add", site);
  assert.equal(cluster.state().enabled, true);
  assert.deepEqual(cluster.state().allowedOrigins, [site]);
  await sites.change(1, "remove", site);
  await assert.rejects(cluster.start({ url: site, count: 1 }), { status: 403 });
});
