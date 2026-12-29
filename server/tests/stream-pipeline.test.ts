import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createStreamProviders } from "../src/lib/stream-ai.js";
import { createLabApp } from "../src/lab/app.js";

test("real HTTP pipeline uploads frame/audio to separate provider endpoints and posts captured-context reply", { timeout: 15_000 }, async t => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9]);
  const audio = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(12)]);
  const calls: string[] = [];
  let failure: unknown;
  const provider = createServer(async (request, response) => {
    try {
      const pieces: Buffer[] = [];
      for await (const piece of request) pieces.push(Buffer.from(piece));
      const body = Buffer.concat(pieces);
      calls.push(request.url!);
      response.setHeader("content-type", "application/json");
      if (request.url === "/v1/chat/completions") {
        assert.equal(request.headers.authorization, "Bearer lab-vision-key");
        const payload = JSON.parse(body.toString());
        assert.equal(payload.model, "test-vision");
        assert.equal(payload.messages[1].content[1].image_url.url, `data:image/jpeg;base64,${jpeg.toString("base64")}`);
        response.end(JSON.stringify({ choices: [{ message: { content: "Игрок смотрит на карту города" } }] }));
      } else if (request.url === "/v1/audio/transcriptions") {
        assert.equal(request.headers.authorization, "Bearer lab-speech-key");
        assert.match(request.headers["content-type"]!, /^multipart\/form-data; boundary=/);
        assert.ok(body.includes(audio));
        assert.match(body.toString(), /filename="stream-clip.webm"/);
        response.end(JSON.stringify({ text: "Пойдём к мосту через парк" }));
      } else if (request.url === "/reply") {
        const { system, user } = JSON.parse(body.toString());
        assert.match(system, /тестовый ИИ-бот/);
        const context = JSON.parse(user);
        assert.equal(context.visual.text, "Игрок смотрит на карту города");
        assert.equal(context.transcript[0].text, "Пойдём к мосту через парк");
        assert.equal(Object.hasOwn(context, "scene"), false);
        response.end(JSON.stringify({ text: "Через парк до моста, понял маршрут." }));
      } else { response.statusCode = 404; response.end("{}"); }
    } catch (error) { failure = error; response.statusCode = 500; response.end("{}"); }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const address = provider.address();
  assert.ok(address && typeof address !== "string");
  const providerUrl = `http://127.0.0.1:${address.port}`;
  const providers = createStreamProviders({ env: {
    AI_BASE_URL: `${providerUrl}/v1`, AI_API_KEY: "lab-vision-key", AI_VISION_MODEL: "test-vision",
    ASR_BASE_URL: `${providerUrl}/v1`, ASR_API_KEY: "lab-speech-key", ASR_MODEL: "gpt-transcribe",
  } });
  const { app, runner, analysis } = createLabApp({ providers, complete: async (system, user) => {
    const response = await fetch(`${providerUrl}/reply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ system, user }), signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    return (await response.json()).text;
  } });
  t.after(async () => { analysis.dispose(); await runner.close(); await app.close(); await new Promise<void>((resolve, reject) => provider.close(error => error ? reject(error) : resolve())); });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  async function post(path: string, payload: unknown) {
    const response = await fetch(origin + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(5000) });
    const value = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
  }
  const { sessionId } = await post("/lab/analysis/start", { audio: true });
  await post("/lab/analysis/frame", { sessionId, sequence: 1, data: jpeg.toString("base64") });
  await post("/lab/analysis/audio", { sessionId, sequence: 1, mimeType: "audio/webm", data: audio.toString("base64") });
  await post("/lab/chat/start", { count: 2, mode: "ai", intervalSeconds: 5 });
  let state;
  for (let i = 0; i < 100; i++) {
    state = await (await fetch(origin + "/api/state")).json();
    if (state.messages.length) break;
    await delay(20);
  }
  assert.equal(failure, undefined);
  assert.deepEqual(calls, ["/v1/chat/completions", "/v1/audio/transcriptions", "/reply"]);
  assert.equal(state.messages[0].text, "Через парк до моста, понял маршрут.");
  assert.equal(state.messages[0].bot, true);
  assert.equal(state.chatOnline, 2);
  assert.equal(state.viewers.total, 0);
  await post("/lab/stop", {});
  assert.equal(analysis.context(), null);
  assert.equal(analysis.state().active, false);
  assert.equal(runner.state().chat.running, false);
});
