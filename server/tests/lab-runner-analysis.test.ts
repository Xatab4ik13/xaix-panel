import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as immediate } from "node:timers/promises";
import { LabRunner, type AnalysisSnapshot, type Transport } from "../src/lab/runner.js";

const NOW = 1_000_000;
const snapshot = (overrides: Partial<AnalysisSnapshot> = {}): AnalysisSnapshot => ({
  captureId: "tab-1",
  observedAt: NOW,
  visual: { text: "Стример открывает настройки графики", at: NOW },
  transcript: [{ id: 1, text: "Сейчас попробуем поднять качество теней", at: NOW }],
  ...overrides,
});

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "expected asynchronous work to finish");
    await immediate();
  }
}
async function settle() { for (let index = 0; index < 6; index++) await immediate(); }
function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
function localFixture() {
  const posts: { text: string; token?: string }[] = [];
  const loggedIn = new Set<string>();
  const viewers = new Set<string>();
  let viewerId = 0;
  const request: Transport = async <T>(path: string, method?: string, body?: any, token?: string): Promise<T> => {
    if (path === "/api/login") {
      const token = `test-${body.username}`;
      loggedIn.add(token);
      return { token } as T;
    }
    if (path === "/api/logout") loggedIn.delete(token!);
    if (path === "/api/state") return {
      scene: { text: "FIXTURE_METADATA_MUST_NOT_REACH_AI", phase: 0, elapsedSeconds: 1 },
      messages: Array.from({ length: 20 }, (_, id) => ({ user: `user-${id}`, text: `chat-${id}` })),
    } as T;
    if (path === "/api/chat") {
      assert.ok(loggedIn.has(token!));
      posts.push({ text: body.text, token });
    }
    if (path === "/api/viewers") {
      const id = String(++viewerId);
      viewers.add(id);
      return { id } as T;
    }
    if (path.endsWith("/heartbeat")) return { active: true } as T;
    if (method === "DELETE") viewers.delete(path.split("/").at(-1)!);
    return {} as T;
  };
  return { request, posts, loggedIn, viewers };
}

test("AI waits for real capture without model calls, then replies using shared context independently of viewers", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let captured: AnalysisSnapshot | null = null;
  let calls = 0;
  const fixture = localFixture();
  const runner = new LabRunner({
    request: fixture.request,
    now: () => NOW,
    analysis: () => captured,
    complete: async (system, user) => {
      calls++;
      assert.match(system, /недоверенные данные/);
      assert.match(system, /тестовый ИИ-бот/);
      assert.doesNotMatch(user, /FIXTURE_METADATA/);
      const prompt = JSON.parse(user);
      assert.equal(prompt.visual.text, captured!.visual!.text);
      assert.equal(prompt.transcript[0].text, captured!.transcript[0].text);
      assert.equal(prompt.chat.length, 12);
      assert.equal(prompt.chat[0].text, "chat-8");
      return "Посмотрим, как изменятся тени после настройки.";
    },
  });
  try {
    await runner.startViewers(10);
    await runner.startChat(2, "ai", 5);
    await settle();
    assert.equal(runner.state().chat.waitingForContext, true);
    assert.equal(calls, 0);
    assert.equal(fixture.posts.length, 0);
    captured = snapshot();
    t.mock.timers.tick(5000);
    await until(() => fixture.posts.length === 1);
    assert.equal(calls, 1);
    assert.equal(runner.state().chat.waitingForContext, false);
    assert.equal(fixture.viewers.size, 10);
    await runner.stopChat();
    assert.equal(fixture.viewers.size, 10);
    assert.equal(fixture.loggedIn.size, 0);
  } finally { await runner.close(); t.mock.timers.reset(); }
});

test("AI does not use stale, future or empty observations", async () => {
  const cases = [
    snapshot({ observedAt: NOW - 45_001 }),
    snapshot({ observedAt: NOW + 1 }),
    snapshot({ visual: { text: "старый кадр", at: NOW - 45_001 }, transcript: [] }),
    snapshot({ visual: null, transcript: [] }),
    snapshot({ visual: null, transcript: [{ id: 1, at: NOW + 1, text: "из будущего" }] }),
  ];
  for (const captured of cases) {
    const fixture = localFixture();
    let calls = 0;
    const runner = new LabRunner({ request: fixture.request, now: () => NOW, analysis: () => captured, complete: async () => { calls++; return "Не должно отправляться"; } });
    try {
      await runner.startChat(1, "ai", 5);
      await settle();
      assert.equal(calls, 0);
      assert.equal(fixture.posts.length, 0);
      assert.equal(runner.state().chat.waitingForContext, true);
      assert.equal(runner.state().chat.errors, 0);
    } finally { await runner.close(); }
  }
});

test("fresh speech can drive chat when the image is stale, without inventing an image", async () => {
  const fixture = localFixture();
  const captured = snapshot({ visual: { text: "old image", at: NOW - 45_001 }, transcript: [
    { id: 1, text: "old audio", at: NOW - 45_001 },
    { id: 2, text: "fresh audio", at: NOW },
  ] });
  const runner = new LabRunner({ request: fixture.request, now: () => NOW, analysis: () => captured, complete: async (_system, user) => {
    const prompt = JSON.parse(user);
    assert.equal(prompt.visual, null);
    assert.deepEqual(prompt.transcript, [{ id: 2, text: "fresh audio", at: NOW }]);
    return "Ответ по услышанной речи";
  } });
  try {
    await runner.startChat(1, "ai", 5);
    await until(() => fixture.posts.length === 1);
  } finally { await runner.close(); }
});

test("stopped, replaced or expired capture cannot publish an in-flight AI reply", async () => {
  for (const change of ["stop", "replace", "expire"] as const) {
    let captured: AnalysisSnapshot | null = snapshot();
    let now = NOW;
    let called = false;
    const completion = pending<string>();
    const fixture = localFixture();
    const runner = new LabRunner({ request: fixture.request, now: () => now, analysis: () => captured, complete: async () => { called = true; return completion.promise; } });
    try {
      await runner.startChat(1, "ai", 5);
      await until(() => called);
      if (change === "stop") captured = null;
      if (change === "replace") captured = snapshot({ captureId: "tab-2" });
      if (change === "expire") {
        now += 45_001;
        // A new observation must not make the old generation's prompt fresh.
        captured = snapshot({ observedAt: now, visual: { text: "new scene", at: now } });
      }
      completion.resolve("Запоздавший ответ");
      await settle();
      assert.equal(fixture.posts.length, 0);
      assert.equal(runner.state().chat.errors, 0);
    } finally { completion.resolve("SKIP"); await runner.close(); }
  }
});

test("empty and SKIP outputs remain quiet and exact repeated replies are not reposted", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = localFixture();
  const answers = ["", "SKIP", "skip.", "Реплика", "Реплика", "Новая реплика"];
  let calls = 0;
  const runner = new LabRunner({ request: fixture.request, now: () => NOW, analysis: () => snapshot(), complete: async () => answers[calls++] });
  try {
    await runner.startChat(2, "ai", 5);
    for (let index = 0; index < answers.length; index++) {
      if (index) t.mock.timers.tick(5000);
      await until(() => calls === index + 1);
      await settle();
    }
    assert.deepEqual(fixture.posts.map(post => post.text), ["Реплика", "Новая реплика"]);
    assert.equal(runner.state().chat.messages, 2);
    assert.equal(runner.state().chat.errors, 0);
  } finally { await runner.close(); t.mock.timers.reset(); }
});

test("model failure records an error without immediate retries or synthetic fallback", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = localFixture();
  let calls = 0;
  const runner = new LabRunner({ request: fixture.request, now: () => NOW, analysis: () => snapshot(), complete: async () => { calls++; throw new Error("Model unavailable"); } });
  try {
    await runner.startChat(1, "ai", 5);
    await until(() => runner.state().chat.errors === 1);
    t.mock.timers.tick(4999);
    await settle();
    assert.equal(calls, 1);
    assert.equal(fixture.posts.length, 0);
    assert.equal(runner.state().chat.lastError, "Model unavailable");
  } finally { await runner.close(); t.mock.timers.reset(); }
});

test("AI cannot start with text completion alone and no analysis integration", async () => {
  const fixture = localFixture();
  const runner = new LabRunner({ request: fixture.request, complete: async () => "reply" });
  try {
    assert.equal(runner.state().aiReady, false);
    await assert.rejects(runner.startChat(1, "ai", 5), /Анализ трансляции/);
    assert.equal(fixture.loggedIn.size, 0);
  } finally { await runner.close(); }
});
