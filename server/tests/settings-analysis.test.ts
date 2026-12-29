import assert from "node:assert/strict";
import test from "node:test";

process.env.BOT_SECRET = "21".repeat(32);
process.env.JWT_SECRET = "settings-analysis-tests-only";
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/test";

const { default: Fastify } = await import("fastify");
const { dataRoutes } = await import("../src/routes/data.js");
const { manager } = await import("../src/manager.js");
const { pool } = await import("../src/lib/db.js");
const { signSession } = await import("../src/lib/auth.js");

const app = Fastify();
await app.register(dataRoutes);
const authorization = `Bearer ${await signSession({ id: 1, login: "owner", role: "owner" })}`;
const events: string[] = [];
const settings = new Map<string, unknown>();
let failWrite = false;
const originals = { query: pool.query, cancelAnalysis: manager.cancelAnalysis, cancelAutoReplies: manager.cancelAutoReplies, switchUrl: manager.switchUrl };
pool.query = (async (sql: string, values: unknown[] = []) => {
  if (sql.startsWith("select value from settings")) return { rows: settings.has(String(values[0])) ? [{ value: settings.get(String(values[0])) }] : [] };
  if (sql.startsWith("insert into settings")) {
    if (failWrite) throw new Error("database unavailable");
    settings.set(String(values[0]), JSON.parse(String(values[1])));
    events.push("persist");
  }
  if (sql.startsWith("insert into log")) { events.push("log"); return { rows: [{ id: 1, at: new Date() }] }; }
  return { rows: [] };
}) as typeof pool.query;
manager.cancelAnalysis = () => { events.push("cancel-analysis"); };
manager.cancelAutoReplies = () => { events.push("cancel-replies"); };
manager.switchUrl = async () => { events.push("switch"); };

test.after(async () => {
  await app.close();
  pool.query = originals.query;
  manager.cancelAnalysis = originals.cancelAnalysis;
  manager.cancelAutoReplies = originals.cancelAutoReplies;
  manager.switchUrl = originals.switchUrl;
  await manager.dispose();
  await pool.end();
});
test.beforeEach(() => { events.length = 0; settings.clear(); failWrite = false; });
const put = (key: string, value: unknown) => app.inject({ method: "PUT", url: `/data/settings/${key}`, headers: { authorization }, payload: { value } });

test("changing or clearing the stream invalidates capture before restart and logging", async () => {
  settings.set("stream", "https://owned.test/old");
  assert.equal((await put("stream", "  https://owned.test/new  ")).statusCode, 200);
  assert.equal(settings.get("stream"), "https://owned.test/new");
  assert.deepEqual(events, ["persist", "cancel-analysis", "switch", "log"]);
  events.length = 0;
  assert.equal((await put("stream", "")).statusCode, 200);
  assert.equal(settings.get("stream"), "");
  assert.deepEqual(events, ["persist", "cancel-analysis", "switch", "log"]);
});

test("invalid sources are rejected before saving or disturbing the current capture", async () => {
  settings.set("stream", "https://owned.test/current");
  for (const value of [null, 1, {}, "not a url", "file:///etc/hosts", "javascript:alert(1)"]) {
    assert.equal((await put("stream", value)).statusCode, 400);
  }
  assert.equal(settings.get("stream"), "https://owned.test/current");
  assert.deepEqual(events, []);
});

test("saving the same source does not cancel analysis", async () => {
  settings.set("stream", "https://owned.test/current");
  assert.equal((await put("stream", "https://owned.test/current")).statusCode, 200);
  assert.deepEqual(events, ["persist"]);
});

test("disabling auto responses cancels in-flight replies while retaining capture", async () => {
  assert.equal((await put("auto", { on: false })).statusCode, 200);
  assert.deepEqual(events, ["persist", "cancel-replies"]);
  assert.deepEqual(settings.get("auto"), { on: false });
});

test("failed settings writes leave the current analysis untouched", async () => {
  failWrite = true;
  assert.equal((await put("stream", "https://owned.test/new")).statusCode, 500);
  assert.deepEqual(events, []);
});
