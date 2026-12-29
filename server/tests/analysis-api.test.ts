import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import Fastify from "fastify";

process.env.BOT_SECRET = randomBytes(32).toString("hex");
process.env.JWT_SECRET = "analysis-api-tests-only";
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:1/test";
const { createAnalysisRoutes } = await import("../src/routes/analysis.js");
const { signSession } = await import("../src/lib/auth.js");
const { AnalysisError } = await import("../src/lib/stream-analysis.js");
const { manager } = await import("../src/manager.js");
const { pool } = await import("../src/lib/db.js");
const authorization = `Bearer ${await signSession({ id: 1, login: "owner", role: "owner" })}`;
const sessionId = randomUUID();
const calls: { method: string; args: unknown[] }[] = [];
let failure: Error | undefined;
const invoke = (method: string, ...args: unknown[]) => {
  calls.push({ method, args });
  if (failure) throw failure;
  return method === "start" ? { sessionId } : method === "state" ? { active: true, streamVersion: 7, running: true } : { ok: true };
};
const app = Fastify({ logger: false });
await app.register(createAnalysisRoutes({
  analysisState: () => invoke("state"),
  startAnalysis: (audio, version) => invoke("start", audio, version),
  startServerAnalysis: (audio, version) => invoke("server-start", audio, version),
  stopServerAnalysis: () => invoke("server-stop"),
  heartbeatAnalysis: id => invoke("heartbeat", id),
  stopAnalysis: id => invoke("stop", id),
  frameAnalysis: (id, seq, bytes, age) => invoke("frame", id, seq, bytes, age),
  audioAnalysis: (id, seq, mime, bytes, age) => invoke("audio", id, seq, mime, bytes, age),
}));
test.after(async () => { await app.close(); await manager.dispose(); await pool.end(); });
test.beforeEach(() => { calls.length = 0; failure = undefined; });
const post = (path: string, payload: unknown, headers = { authorization }) => app.inject({ method: "POST", url: path, payload: payload as object, headers });

test("all main analysis endpoints authenticate before media parsing or model work", async () => {
  for (const path of ["start", "heartbeat", "stop", "frame", "audio", "server/start", "server/stop"]) {
    const response = await app.inject({ method: "POST", url: `/analysis/${path}`, headers: { "content-type": "application/json" }, payload: "not-json" });
    assert.equal(response.statusCode, 401, path);
  }
  assert.equal((await app.inject("/analysis/state")).statusCode, 401);
  assert.equal(calls.length, 0);
  assert.equal((await app.inject({ url: "/analysis/state", headers: { authorization: "Bearer invalid" } })).statusCode, 401);
});

test("authorized commands forward binding, independent sequence and real media bytes to main manager", async () => {
  assert.equal((await app.inject({ url: "/analysis/state", headers: { authorization } })).json().streamVersion, 7);
  assert.deepEqual((await post("/analysis/start", { audio: true, streamVersion: 7 })).json(), { sessionId });
  await post("/analysis/heartbeat", { sessionId });
  const jpeg = Buffer.from([255, 216, 255, 224, 0, 0, 255, 217]);
  const audio = Buffer.concat([Buffer.from([26, 69, 223, 163]), Buffer.alloc(12)]);
  await post("/analysis/frame", { sessionId, sequence: 2, data: jpeg.toString("base64"), ageMs: 45 });
  await post("/analysis/audio", { sessionId, sequence: 3, data: audio.toString("base64"), mimeType: "audio/webm", ageMs: 123 });
  await post("/analysis/stop", { sessionId });
  assert.deepEqual(calls.map(call => call.method), ["state", "start", "heartbeat", "frame", "audio", "stop"]);
  assert.deepEqual(calls[1].args, [true, 7]);
  assert.deepEqual(calls[3].args, [sessionId, 2, jpeg, 45]);
  assert.deepEqual(calls[4].args, [sessionId, 3, "audio/webm", audio, 123]);
});

test("invalid bodies and oversized media are rejected without manager calls", async () => {
  for (const body of [{ audio: true }, { audio: true, streamVersion: -1 }, { audio: true, streamVersion: 1.5 }, { audio: true, streamVersion: 7, extra: true }]) {
    assert.equal((await post("/analysis/start", body)).statusCode, 400);
  }
  for (const body of [{ sessionId: "bad", sequence: 1, data: "AAAA" }, { sessionId, sequence: 0, data: "AAAA" }, { sessionId, sequence: 1, data: "bad-base64" }, { sessionId, sequence: 1, data: "AAAA", ageMs: 30001 }]) {
    assert.equal((await post("/analysis/frame", body)).statusCode, 400);
  }
  assert.equal((await post("/analysis/audio", { sessionId, sequence: 1, data: "AAAA", mimeType: "text/plain" })).statusCode, 400);
  assert.equal((await post("/analysis/frame", { sessionId, sequence: 1, data: "a".repeat(540001) })).statusCode, 413);
  assert.equal((await post("/analysis/audio", { sessionId, sequence: 1, data: "a".repeat(2800001), mimeType: "audio/webm" })).statusCode, 413);
  assert.equal(calls.length, 0);
});

test("server capture commands require a run version and expose no browser session token", async () => {
  assert.equal((await post("/analysis/server/start", { audio: true })).statusCode, 400);
  assert.equal((await post("/analysis/server/start", { audio: true, streamVersion: 7, extra: true })).statusCode, 400);
  assert.equal((await post("/analysis/server/stop", { sessionId })).statusCode, 400);
  assert.equal(calls.length, 0);
  assert.deepEqual((await post("/analysis/server/start", { audio: false, streamVersion: 7 })).json(), { ok: true });
  assert.deepEqual((await post("/analysis/server/stop", {})).json(), { ok: true });
  assert.deepEqual(calls, [{ method: "server-start", args: [false, 7] }, { method: "server-stop", args: [] }]);
});

test("known lifecycle errors preserve status; unexpected exceptions do not reveal private details", async () => {
  failure = new AnalysisError(409, "Трансляция сменилась");
  const conflict = await post("/analysis/start", { audio: false, streamVersion: 1 });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().error, "Трансляция сменилась");
  failure = new Error("private-provider-key-should-never-appear");
  const failed = await app.inject({ url: "/analysis/state", headers: { authorization } });
  assert.equal(failed.statusCode, 500);
  assert.doesNotMatch(failed.body, /private-provider-key/);
});
