import assert from "node:assert/strict";
import test from "node:test";

process.env.AI_API_KEY = "test-key";
process.env.AI_BASE_URL = "https://provider.invalid/v1";
const { complete } = await import("../src/lib/ai.js");

test("completion propagates lifecycle cancellation to the provider fetch", async t => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | undefined;
  t.mock.method(globalThis, "fetch", async (_url: unknown, options: RequestInit) => {
    requestSignal = options.signal!;
    return new Promise<Response>((_resolve, reject) => {
      requestSignal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  });
  const pending = complete("system", "context", 0.7, undefined, controller.signal);
  assert.ok(requestSignal);
  assert.equal(requestSignal.aborted, false);
  controller.abort();
  await assert.rejects(pending, /Нет связи/);
  assert.equal(requestSignal.aborted, true);
});

test("existing completion calls still work without a lifecycle signal", async t => {
  t.mock.method(globalThis, "fetch", async (_url: unknown, options: RequestInit) => {
    assert.ok(options.signal);
    return new Response(JSON.stringify({ choices: [{ message: { content: " Готово " } }] }), { headers: { "content-type": "application/json" } });
  });
  assert.equal(await complete("system", "context"), "Готово");
});
