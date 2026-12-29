import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createLabApp } from "../src/lab/app.js";

test("local HTTP platform counts 1000 synthetic viewers independently of authenticated chat", { timeout: 30_000 }, async t => {
  const { app, runner } = createLabApp();
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(async () => { await runner.close(); await app.close(); });
  async function request(path: string, body?: unknown) {
    const response = await fetch(origin + path, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
    assert.equal(response.status, 200, `${path}: ${await response.clone().text()}`);
    return response.json();
  }
  const page = await fetch(origin);
  assert.match(await page.text(), /Локальная тестовая трансляция/);
  const media = await fetch(origin + "/media/demo.webm", { headers: { range: "bytes=0-3" } });
  assert.equal(media.status, 206);
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  const started = performance.now();
  const running = await request("/lab/viewers/start", { count: 1000 });
  assert.equal(running.viewers.connected, 1000);
  let state = await request("/api/state");
  assert.deepEqual(state.viewers, { total: 1000, synthetic: 1000, browser: 0 });
  assert.equal(state.chatOnline, 0);
  assert.equal(state.messages.length, 0);
  t.diagnostic(`1000 local synthetic HTTP sessions joined in ${Math.round(performance.now() - started)} ms; this is not video playback capacity.`);

  const chat = await request("/lab/chat/start", { count: 3, mode: "scripted", intervalSeconds: 5 });
  assert.equal(chat.chat.connected, 3);
  for (let i = 0; i < 50; i++) {
    state = await request("/api/state");
    if (state.messages.length > 0) break;
    await delay(20);
  }
  assert.equal(state.chatOnline, 3);
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].bot, true);
  assert.equal(state.viewers.total, 1000);
  await delay(2500); // A real scheduled heartbeat round, not an injected mock.
  assert.equal((await request("/api/state")).viewers.total, 1000);
  await request("/lab/chat/stop", {});
  state = await request("/api/state");
  assert.equal(state.chatOnline, 0);
  assert.equal(state.viewers.total, 1000);
  await request("/lab/viewers/stop", {});
  assert.equal((await request("/api/state")).viewers.total, 0);

  // Existing generated accounts must still log in after a stop/restart.
  await request("/lab/chat/start", { count: 3, mode: "scripted", intervalSeconds: 5 });
  state = await request("/api/state");
  assert.equal(state.chatOnline, 3);
  assert.equal(state.viewers.total, 0);
  await request("/lab/stop", {});
  state = await request("/api/state");
  assert.equal(state.chatOnline, 0);
  assert.equal(state.viewers.total, 0);
});
