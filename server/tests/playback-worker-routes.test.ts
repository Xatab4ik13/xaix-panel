import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import Fastify from "fastify";
import { PlaybackWorker } from "../src/lib/playback-worker.js";
import { playbackWorkerRoutes } from "../src/routes/playback-worker.js";

test("standalone worker endpoints require bearer authentication and sanitize rejected payloads", async t => {
  const directory = await mkdtemp(join(tmpdir(), "worker-routes-"));
  const token = "worker-private-token-0123456789abcdef";
  const worker = new PlaybackWorker({ workerId: "routes-worker", capacity: 2, allowedOrigins: ["http://127.0.0.1:4100"],
    stateFile: join(directory, "state.json"), probe: async () => "192.0.2.1" });
  const app = Fastify({ logger: false }); await app.register(playbackWorkerRoutes(worker, token));
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  assert.throws(() => playbackWorkerRoutes(worker, "too-short"));
  for (const header of [undefined, "Bearer wrong", `Bearer ${token.slice(0, -1)}X`, `Basic ${token}`]) {
    const response = await app.inject({ method: "GET", url: "/worker/state", ...(header ? { headers: { authorization: header } } : {}) });
    assert.equal(response.statusCode, 401);
  }
  const headers = { authorization: `Bearer ${token}` };
  assert.equal((await app.inject({ method: "GET", url: "/worker/state", headers })).json().phase, "idle");
  const invalid = await app.inject({ method: "POST", url: "/worker/prepare", headers, payload: { runId: "routes-run-0001", url: "secret-password", token: "do-not-echo" } });
  assert.equal(invalid.statusCode, 400); assert.ok(!invalid.body.includes("secret-password")); assert.ok(!invalid.body.includes("do-not-echo"));
  const payload = { runId: "routes-run-0001", url: "http://127.0.0.1:4100/stream", leaseUntil: Date.now() + 40_000,
    assignments: [{ slot: 1, proxy: { server: "http://proxy.invalid:8080", username: "private-user", password: "private-password" } }] };
  const prepared = await app.inject({ method: "POST", url: "/worker/prepare", headers, payload });
  assert.equal(prepared.statusCode, 200); assert.equal(prepared.json().phase, "prepared");
  assert.ok(!prepared.body.includes("private-user")); assert.ok(!prepared.body.includes("private-password"));
  const renew = await app.inject({ method: "POST", url: "/worker/renew", headers, payload: { runId: payload.runId, leaseUntil: Date.now() + 45_000 } });
  assert.equal(renew.statusCode, 200);
  const stopped = await app.inject({ method: "POST", url: "/worker/stop", headers, payload: { runId: payload.runId } });
  assert.equal(stopped.statusCode, 200); assert.equal(stopped.json().phase, "idle");
  assert.equal((await app.inject({ method: "POST", url: "/worker/prepare", headers, payload })).statusCode, 409);
  assert.equal((await app.inject({ method: "POST", url: "/worker/commit", headers, payload: { runId: payload.runId } })).statusCode, 409);
});
