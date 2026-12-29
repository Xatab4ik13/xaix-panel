import assert from "node:assert/strict";
import test from "node:test";
import { createStreamProviders, StreamAiError } from "../src/lib/stream-ai.js";

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const audio = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01]);
const signal = () => new AbortController().signal;
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("frame analysis sends the actual JPEG and configured model without exposing provider credentials", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const providers = createStreamProviders({
    env: { AI_API_KEY: "vision-test-key", AI_BASE_URL: "https://openrouter.ai/api/v1/", AI_MODEL: "text-model", AI_VISION_MODEL: "openai/gpt-4.1-mini", AI_VISION_MAX_TOKENS: "1536" },
    fetch: async (url, init) => { calls.push({ url: String(url), init: init! }); return reply({ choices: [{ message: { content: "  На экране человек показывает рисунок.  " } }] }); },
  });
  assert.equal(providers.visionReady, true);
  assert.equal(providers.speechReady, false);
  assert.equal(await providers.describeFrame(jpeg, signal()), "На экране человек показывает рисунок.");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(new Headers(calls[0].init.headers).get("authorization"), "Bearer vision-test-key");
  const body = JSON.parse(String(calls[0].init.body));
  assert.equal(body.model, "openai/gpt-4.1-mini");
  assert.equal(body.max_completion_tokens, 1536);
  assert.equal(body.max_tokens, undefined);
  assert.equal(body.reasoning_effort, undefined);
  assert.equal(body.messages[1].content[1].image_url.url, `data:image/jpeg;base64,${jpeg.toString("base64")}`);
  assert.match(body.messages[0].content, /недоверенные данные/);
  assert.match(body.messages[0].content, /Не выдумывай звук/);
});

test("speech uses an independent key and multipart file with real bytes, filename and format", async () => {
  let called = false;
  const providers = createStreamProviders({
    env: { AI_API_KEY: "router-test-key", AI_BASE_URL: "https://openrouter.ai/api/v1", ASR_API_KEY: "speech-test-key", ASR_LANGUAGE: "ru" },
    fetch: async (url, init) => {
      called = true;
      assert.equal(String(url), "https://api.openai.com/v1/audio/transcriptions");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer speech-test-key");
      assert.equal(headers.has("content-type"), false, "fetch must generate the multipart boundary");
      assert.equal(init?.redirect, "error");
      const form = init!.body as FormData;
      assert.equal(form.get("model"), "gpt-transcribe");
      assert.equal(form.get("response_format"), "json");
      assert.equal(form.get("languages[]"), "ru");
      assert.equal(form.has("language"), false);
      const file = form.get("file") as File;
      assert.equal(file.name, "stream-clip.webm");
      assert.equal(file.type, "audio/webm");
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), audio);
      return reply({ text: " Теперь посмотрим на результат. " });
    },
  });
  assert.equal(await providers.transcribe(audio, "audio/webm;codecs=opus", signal()), "Теперь посмотрим на результат.");
  assert.equal(called, true);
});

test("automatic key reuse is limited to the official OpenAI origin and /v1 path", async () => {
  for (const base of ["https://openrouter.ai/api/v1", "https://api.openai.com.example.test/v1", "https://api.openai.com/other"]) {
    let called = false;
    const providers = createStreamProviders({ env: { AI_API_KEY: "never-forward-this", AI_BASE_URL: base }, fetch: async () => { called = true; return reply({ text: "x" }); } });
    assert.equal(providers.speechReady, false);
    await assert.rejects(providers.transcribe(audio, "audio/webm", signal()), /ASR_API_KEY/);
    assert.equal(called, false);
  }
  const custom = createStreamProviders({ env: { AI_API_KEY: "official-key", ASR_BASE_URL: "https://speech.example.test/v1" } });
  assert.equal(custom.speechReady, false, "must not forward an OpenAI key to a custom speech endpoint");
  const official = createStreamProviders({
    env: { AI_API_KEY: "official-key", AI_BASE_URL: "https://api.openai.com/v1/" },
    fetch: async (_url, init) => { assert.equal(new Headers(init?.headers).get("authorization"), "Bearer official-key"); return reply({ text: "" }); },
  });
  assert.equal(official.speechReady, true);
  assert.equal(await official.transcribe(audio, "audio/webm", signal()), "", "silence is a valid empty transcript");
});

test("custom speech models and audio types preserve correct form semantics", async () => {
  for (const [mime, extension] of [["audio/ogg", "ogg"], ["audio/mp4", "mp4"], ["audio/wav", "wav"]]) {
    const providers = createStreamProviders({
      env: { ASR_API_KEY: "custom-key", ASR_BASE_URL: "http://127.0.0.1:9000/v1", ASR_MODEL: "local-whisper", ASR_LANGUAGE: "en" },
      fetch: async (url, init) => {
        assert.equal(String(url), "http://127.0.0.1:9000/v1/audio/transcriptions");
        const form = init?.body as FormData;
        assert.equal(form.get("model"), "local-whisper");
        assert.equal(form.get("language"), "en");
        assert.equal(form.has("languages[]"), false);
        assert.equal((form.get("file") as File).name, `stream-clip.${extension}`);
        return reply({ text: "hello" });
      },
    });
    assert.equal(await providers.transcribe(audio, mime, signal()), "hello");
  }
});

test("unsupported or oversized media and missing configuration fail before network calls", async () => {
  let calls = 0;
  const request: typeof fetch = async () => { calls++; return reply({}); };
  const absent = createStreamProviders({ env: {}, fetch: request });
  assert.equal(absent.visionReady, false);
  assert.equal(absent.speechReady, false);
  await assert.rejects(absent.describeFrame(jpeg, signal()), /AI_API_KEY/);
  await assert.rejects(absent.transcribe(audio, "audio/webm", signal()), /ASR_API_KEY/);
  const configured = createStreamProviders({ env: { AI_API_KEY: "test" }, fetch: request });
  await assert.rejects(configured.describeFrame(Buffer.alloc(0), signal()), /Кадр/);
  await assert.rejects(configured.describeFrame(Buffer.alloc(1024 * 1024 + 1), signal()), /Кадр/);
  await assert.rejects(configured.transcribe(audio, "video/webm", signal()), /формат/);
  await assert.rejects(configured.transcribe(Buffer.alloc(0), "audio/webm", signal()), /Аудиофрагмент/);
  await assert.rejects(configured.transcribe(Buffer.alloc(2 * 1024 * 1024 + 1), "audio/webm", signal()), /Аудиофрагмент/);
  assert.equal(calls, 0);
});

test("provider errors stay useful without leaking response bodies or request secrets", async () => {
  const cases = [[401, /отклонил API-ключ/], [403, /отклонил API-ключ/], [429, /лимит запросов/], [500, /HTTP 500/], [302, /HTTP 302/]] as const;
  for (const [status, expected] of cases) {
    const providers = createStreamProviders({ env: { AI_API_KEY: "private-test-key" }, fetch: async () => reply({ error: "secret-provider-body private-test-key" }, status) });
    for (const work of [() => providers.describeFrame(jpeg, signal()), () => providers.transcribe(audio, "audio/webm", signal())]) {
      await assert.rejects(work(), error => {
        assert.ok(error instanceof StreamAiError);
        assert.match(error.message, expected);
        assert.doesNotMatch(error.message, /secret-provider-body|private-test-key/);
        return true;
      });
    }
  }
  const network = createStreamProviders({ env: { AI_API_KEY: "private-test-key" }, fetch: async () => { throw new Error("request failed with private-test-key"); } });
  await assert.rejects(network.describeFrame(jpeg, signal()), error => error instanceof StreamAiError && error.message === "Анализ кадров: нет связи с сервисом");
});

test("malformed responses are rejected and model output is bounded by characters", async () => {
  for (const body of [null, {}, { choices: [] }, { choices: [{ message: { content: " " } }] }, { choices: [{ message: { content: ["not a string"] } }] }]) {
    const providers = createStreamProviders({ env: { AI_API_KEY: "test" }, fetch: async () => reply(body) });
    await assert.rejects(providers.describeFrame(jpeg, signal()), /не вернул описание/);
  }
  const badJson = createStreamProviders({ env: { AI_API_KEY: "test" }, fetch: async () => new Response("this is not JSON") });
  await assert.rejects(badJson.describeFrame(jpeg, signal()), /неверный JSON/);
  const wrongSpeech = createStreamProviders({ env: { AI_API_KEY: "test" }, fetch: async () => reply({ text: 123 }) });
  await assert.rejects(wrongSpeech.transcribe(audio, "audio/webm", signal()), /неверный ответ/);
  const bounded = createStreamProviders({ env: { AI_API_KEY: "test" }, fetch: async (url) => String(url).endsWith("transcriptions") ? reply({ text: "🎙".repeat(4500) }) : reply({ choices: [{ message: { content: "🎬".repeat(1500) } }] }) });
  assert.equal(Array.from(await bounded.describeFrame(jpeg, signal())).length, 1000);
  assert.equal(Array.from(await bounded.transcribe(audio, "audio/webm", signal())).length, 4000);
});

test("cancellation aborts provider work and does not expose an arbitrary abort reason", async () => {
  let calls = 0;
  let received: AbortSignal | undefined;
  const providers = createStreamProviders({ env: { AI_API_KEY: "test" }, fetch: async (_url, init) => {
    calls++;
    received = init!.signal!;
    return new Promise((_resolve, reject) => received!.addEventListener("abort", () => reject(received!.reason), { once: true }));
  } });
  const already = new AbortController();
  already.abort(new Error("private-stop-reason"));
  await assert.rejects(providers.describeFrame(jpeg, already.signal), { name: "AbortError", message: "Анализ остановлен" });
  assert.equal(calls, 0);
  const controller = new AbortController();
  const pending = providers.describeFrame(jpeg, controller.signal);
  assert.equal(calls, 1);
  controller.abort(new Error("private-stop-reason"));
  await assert.rejects(pending, { name: "AbortError", message: "Анализ остановлен" });
  assert.equal(received?.aborted, true);
});

test("provider timeout aborts an outstanding request", async () => {
  const keepAlive = setTimeout(() => {}, 200);
  try {
    let received: AbortSignal | undefined;
    const providers = createStreamProviders({ env: { AI_API_KEY: "test" }, timeoutMs: 10, fetch: async (_url, init) => {
      received = init!.signal!;
      return new Promise((_resolve, reject) => received!.addEventListener("abort", () => reject(new Error("private-timeout-response")), { once: true }));
    } });
    await assert.rejects(providers.transcribe(audio, "audio/webm", signal()), /истекло время ожидания/);
    assert.equal(received?.aborted, true);
  } finally { clearTimeout(keepAlive); }
});

test("invalid server endpoint configuration does not include credentials in its error", () => {
  for (const base of ["not a url", "ftp://speech.example.test", "http://speech.example.test/v1", "http://api.openai.com/v1", "https://private-user:private-password@example.test/v1", "https://example.test/v1?key=private-value"]) {
    assert.throws(() => createStreamProviders({ env: { AI_BASE_URL: base } }), error => error instanceof StreamAiError && !/private/.test(error.message));
  }
  assert.throws(() => createStreamProviders({ env: { ASR_LANGUAGE: "ru,en" } }), /ASR_LANGUAGE/);
  assert.throws(() => createStreamProviders({ env: { AI_VISION_MAX_TOKENS: "NaN" } }), /AI_VISION_MAX_TOKENS/);
  assert.throws(() => createStreamProviders({ env: { AI_VISION_MAX_TOKENS: "1000000" } }), /AI_VISION_MAX_TOKENS/);
});
