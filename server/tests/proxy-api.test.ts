/** Regression of API/store behavior with fake SQL responses, not PostgreSQL integration. */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import Fastify from "fastify";

process.env["BOT_SECRET"] = randomBytes(32).toString("hex");
process.env["JWT_SECRET"] = "proxy-api-test-signing-key";
process.env["DATABASE_URL"] = "postgres://test:test@127.0.0.1:1/test";
const { pool } = await import("../src/lib/db.js");
const { proxyRoutes } = await import("../src/routes/proxies.js");
const { manager } = await import("../src/manager.js");
const { signSession } = await import("../src/lib/auth.js");
const { decrypt } = await import("../src/lib/crypto.js");
const { loadAssignedProxies } = await import("../src/lib/proxy-store.js");

const directory = await mkdtemp(join(tmpdir(), "proxy-api-tests-"));
const file = join(directory, "proxies.json");
const previousFile = process.env["PROXY_FILE"];
process.env["PROXY_FILE"] = file;

type Row = { bot_id: number; server: string; username: string; password_enc: string };
let source = "database";
let records = new Map<number, Row>();
const bots = new Map([[7, "first"], [42, "second"]]);
let lockAvailable = true;
let releases = 0;
let transactions = 0;
let throwDatabaseError = false;
const sqlSeen: string[] = [];
const result = (rows: unknown[]) => ({ rows, rowCount: rows.length });

async function execute(sql: string, values: unknown[] = []) {
  const q = sql.trim().replace(/\s+/g, " ").toLowerCase(); sqlSeen.push(q);
  if (throwDatabaseError) throw new Error("database error carrying secret-unexpected-password");
  if (q.startsWith("select value from settings where key='proxy_source'")) return result([{ value: source }]);
  if (q.startsWith("select pg_try_advisory_xact_lock")) return result([{ ok: lockAvailable }]);
  if (q.startsWith("select b.id, b.name, p.server")) return result([...bots].map(([id, name]) => ({
    id, name, server: records.get(id)?.server ?? null, username: records.get(id)?.username ?? null,
    password_configured: !!records.get(id)?.password_enc,
  })));
  if (q === "select id from bots") return result([...bots.keys()].map(id => ({ id })));
  if (q === "select id from bots where id=$1") return result(bots.has(Number(values[0])) ? [{ id: values[0] }] : []);
  if (q === "select * from bot_proxies") return result([...records.values()]);
  if (q === "select * from bot_proxies where bot_id=$1") return result(records.has(Number(values[0])) ? [records.get(Number(values[0]))!] : []);
  if (q === "select * from bot_proxies where bot_id<>$1") return result([...records.values()].filter(r => r.bot_id !== Number(values[0])));
  if (q.startsWith("insert into bot_proxies(")) {
    const [id, server, username, password_enc] = values;
    records.set(Number(id), { bot_id: Number(id), server: String(server), username: String(username), password_enc: String(password_enc) });
    return result([]);
  }
  if (q.startsWith("insert into settings(key,value) values ('proxy_source'")) { source = "database"; return result([]); }
  if (q === "delete from bot_proxies") { records.clear(); return result([]); }
  if (q === "delete from bot_proxies where bot_id=$1") { records.delete(Number(values[0])); return result([]); }
  throw new Error(`Unexpected SQL in fake: ${q}`);
}
const oldQuery = pool.query, oldConnect = pool.connect;
pool.query = execute as typeof pool.query;
pool.connect = (async () => {
  let saved: { source: string; records: Map<number, Row> } | undefined;
  return {
    async query(sql: string, values?: unknown[]) {
      if (sql === "begin") { transactions++; saved = { source, records: new Map([...records].map(([id, row]) => [id, { ...row }])) }; return result([]); }
      if (sql === "rollback") { if (saved) { source = saved.source; records = saved.records; } return result([]); }
      if (sql === "commit") { saved = undefined; return result([]); }
      return execute(sql, values);
    },
    release() { releases++; },
  };
}) as typeof pool.connect;
const app = Fastify({ logger: false });
await app.register(proxyRoutes);
await app.ready();
const token = await signSession({ id: 1, login: "test-owner", role: "owner" });
const headers = { authorization: `Bearer ${token}` };
const put = (id: number | string, payload: unknown) => app.inject({ method: "PUT", url: `/data/proxies/${id}`, headers, payload });
const get = () => app.inject({ method: "GET", url: "/data/proxies", headers });

// Top-level tests execute sequentially: the fake pool and temp config are shared.
test.beforeEach(async () => {
  manager.running = false; source = "database"; records.clear(); lockAvailable = true;
  releases = 0; transactions = 0; throwDatabaseError = false; sqlSeen.length = 0;
  await writeFile(file, "{}");
});
test.after(async () => {
  manager.running = false;
  await manager.dispose(); await app.close();
  pool.query = oldQuery; pool.connect = oldConnect;
  if (previousFile === undefined) delete process.env["PROXY_FILE"]; else process.env["PROXY_FILE"] = previousFile;
  await rm(directory, { recursive: true, force: true }); await pool.end();
});

test("all proxy routes require a signed session", async () => {
  for (const route of [{ method: "GET", url: "/data/proxies" }, { method: "PUT", url: "/data/proxies/7" }, { method: "DELETE", url: "/data/proxies/7" }, { method: "POST", url: "/data/proxies/import" }] as const) {
    assert.equal((await app.inject(route)).statusCode, 401);
  }
  assert.equal(transactions, 0);
});

test("invalid IDs and bodies return 400 without database mutation", async () => {
  for (const [id, payload] of [
    ["-1", { server: "http://proxy.test", username: "u" }],
    ["not-an-id", { server: "http://proxy.test", username: "u" }],
    ["9007199254740992", { server: "http://proxy.test", username: "u" }],
    [7, { server: "", username: "u" }],
    [7, { server: "http://proxy.test", username: "u", password: 123 }],
    [7, { server: "http://proxy.test", username: "u", bypass: "*" }],
  ] as const) assert.equal((await put(id, payload)).statusCode, 400);
  assert.equal(transactions, 0);
});

test("running manager blocks writes with 409 before SQL", async () => {
  manager.running = true;
  try {
    assert.equal((await put(7, { server: "http://proxy.test", username: "u", password: "secret" })).statusCode, 409);
    assert.equal((await app.inject({ method: "DELETE", url: "/data/proxies/7", headers })).statusCode, 409);
    assert.equal((await app.inject({ method: "POST", url: "/data/proxies/import", headers })).statusCode, 409);
    assert.equal(transactions, 0);
  } finally { manager.running = false; }
});

test("password is encrypted at rest and GET returns only passwordConfigured", async () => {
  const saved = await put(7, { server: "http://PROXY.test:80", username: "tester", password: "unique-test-password" });
  assert.equal(saved.statusCode, 200, saved.body);
  const stored = records.get(7)!;
  assert.equal(stored.server, "http://proxy.test");
  assert.notEqual(stored.password_enc, "unique-test-password");
  assert.equal(decrypt(stored.password_enc), "unique-test-password");
  const response = await get(); assert.equal(response.statusCode, 200);
  const item = response.json().items.find((x: { botId: number }) => x.botId === 7);
  assert.equal(item.passwordConfigured, true);
  assert.ok(!("password" in item) && !("password_enc" in item));
  assert.ok(!response.body.includes("unique-test-password") && !response.body.includes(stored.password_enc));
  assert.equal((await loadAssignedProxies()).get(7)?.password, "unique-test-password");
  assert.equal(releases, 1);
});

test("omitted password preserves it; empty username clears authentication", async () => {
  await put(7, { server: "http://proxy.test:8080", username: "tester", password: "keep-me" });
  const update = await put(7, { server: "http://changed.test:8080", username: "tester" });
  assert.equal(update.statusCode, 200); assert.equal(decrypt(records.get(7)!.password_enc), "keep-me");
  const clear = await put(7, { server: "http://changed.test:8080", username: "" });
  assert.equal(clear.statusCode, 200); assert.equal(records.get(7)!.username, ""); assert.equal(records.get(7)!.password_enc, "");
  assert.equal((await get()).json().items.find((x: { botId: number }) => x.botId === 7).passwordConfigured, false);
});

test("duplicate normalized proxy is denied and other assignment is preserved", async () => {
  await put(7, { server: "http://PROXY.test:80", username: "tester", password: "same-password" });
  const response = await put(42, { server: "http://proxy.test", username: "tester", password: "same-password" });
  assert.equal(response.statusCode, 409); assert.match(response.json().error, /другому аккаунту/);
  assert.equal(records.size, 1); assert.ok(!response.body.includes("same-password"));
  assert.equal(decrypt(records.get(7)!.password_enc), "same-password");
});

test("nonempty file assignments require import before individual edits and survive later edits", async () => {
  source = "file";
  await writeFile(file, JSON.stringify({ "7": "http://first:secret-one@first.test:8080", "42": "http://second:secret-two@second.test:8080" }));
  const listing = await get(); assert.equal(listing.statusCode, 200); assert.equal(listing.json().source, "file");
  assert.ok(!listing.body.includes("secret-one") && !listing.body.includes("secret-two"));
  assert.equal((await put(7, { server: "http://new.test", username: "new" })).statusCode, 409);
  assert.equal((await app.inject({ method: "DELETE", url: "/data/proxies/7", headers })).statusCode, 409);
  assert.equal(source, "file"); assert.equal(records.size, 0);
  const imported = await app.inject({ method: "POST", url: "/data/proxies/import", headers });
  assert.equal(imported.statusCode, 200, imported.body); assert.equal(imported.json().imported, 2); assert.equal(source, "database");
  assert.equal(decrypt(records.get(42)!.password_enc), "secret-two");
  assert.equal((await put(7, { server: "http://changed.test", username: "first" })).statusCode, 200);
  assert.equal(records.size, 2); assert.equal(records.get(42)!.server, "http://second.test:8080");
  assert.equal(decrypt(records.get(42)!.password_enc), "secret-two");
});

test("other-process advisory lock prevents mutation and releases transaction client", async () => {
  lockAvailable = false;
  const response = await put(7, { server: "http://proxy.test", username: "tester", password: "lock-secret" });
  assert.equal(response.statusCode, 409); assert.equal(records.size, 0); assert.equal(releases, 1);
  assert.ok(sqlSeen.some(sql => sql.includes("pg_try_advisory_xact_lock")));
  assert.ok(!sqlSeen.some(sql => sql.startsWith("insert into bot_proxies")));
});

test("import with unknown bot cannot delete existing assignments", async () => {
  await put(7, { server: "http://existing.test", username: "u", password: "existing-secret" });
  await writeFile(file, JSON.stringify({ "99": "http://unknown.test" }));
  const response = await app.inject({ method: "POST", url: "/data/proxies/import", headers });
  assert.equal(response.statusCode, 409); assert.equal(records.size, 1); assert.equal(records.get(7)!.server, "http://existing.test");
  assert.equal(decrypt(records.get(7)!.password_enc), "existing-secret");
});

test("unexpected database errors do not disclose secrets through API", async () => {
  throwDatabaseError = true;
  const response = await get(); assert.equal(response.statusCode, 500);
  assert.ok(!response.body.includes("secret-unexpected-password"));
});
