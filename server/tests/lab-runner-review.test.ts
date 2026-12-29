import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as immediate } from "node:timers/promises";
import { LabHttpError, LabRunner, localTransport, type Transport } from "../src/lab/runner.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function until(predicate: () => boolean, message: string) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(message);
    await immediate();
  }
}

type Call = { path: string; method: string; body: any; token?: string };
function fixture(hook?: (call: Call) => Promise<void>) {
  const calls: Call[] = [];
  const viewers = new Set<string>();
  const tokens = new Set<string>();
  const registrations = new Set<string>();
  let pending = 0;
  let peak = 0;
  let nextId = 0;
  const request: Transport = async <T>(path: string, method = "GET", body?: any, token?: string): Promise<T> => {
    const call = { path, method, body, token };
    calls.push(call);
    pending++;
    peak = Math.max(peak, pending);
    try {
      await immediate();
      await hook?.(call);
      if (path === "/api/viewers" && method === "POST") {
        const id = `viewer-${++nextId}`;
        viewers.add(id);
        return { id } as T;
      }
      const heartbeat = /^\/api\/viewers\/([^/]+)\/heartbeat$/.exec(path);
      if (heartbeat) {
        if (!viewers.has(heartbeat[1])) throw new LabHttpError(404, "expired");
        return { active: true } as T;
      }
      const viewer = /^\/api\/viewers\/([^/]+)$/.exec(path);
      if (viewer && method === "DELETE") viewers.delete(viewer[1]);
      else if (path === "/api/accounts") {
        assert.equal(registrations.has(body.username), false, "must not register the same account twice");
        registrations.add(body.username);
      } else if (path === "/api/login") {
        assert.equal(registrations.has(body.username), true);
        const token = `token-${body.username}`;
        tokens.add(token);
        return { token } as T;
      } else if (path === "/api/logout") tokens.delete(token!);
      else if (path === "/api/state") {
        return { scene: { text: "красный экран", phase: 0, elapsedSeconds: 2 }, messages: [] } as T;
      } else if (path === "/api/chat") assert.equal(tokens.has(token!), true, "chat requires a live test login");
      return { ok: true } as T;
    } finally { pending--; }
  };
  return { request, calls, viewers, tokens, registrations, peak: () => peak };
}

test("1000 synthetic viewers use bounded requests, unique identities and independent chat login", async () => {
  const f = fixture();
  const runner = new LabRunner({ request: f.request, concurrency: 17, heartbeatMs: 60_000 });
  try {
    const state = await runner.startViewers(1000);
    assert.equal(state.viewers.connected, 1000);
    assert.equal(f.viewers.size, 1000);
    assert.equal(f.peak(), 17);
    const creates = f.calls.filter(call => call.path === "/api/viewers");
    assert.equal(new Set(creates.map(call => call.body.clientId)).size, 1000);
    assert.equal(creates.every(call => call.body.kind === "synthetic"), true);
    await runner.startChat(2, "scripted", 120);
    await until(() => runner.state().chat.messages === 1, "first scripted chat message did not complete");
    assert.equal(runner.state().viewers.connected, 1000);
    assert.equal(f.viewers.size, 1000);
    assert.equal(f.tokens.size, 2);
    await runner.stopViewers();
    assert.equal(f.viewers.size, 0);
    assert.equal(runner.state().viewers.target, 0);
    assert.equal(runner.state().chat.connected, 2);
    assert.equal(f.tokens.size, 2);
    await runner.stopChat();
    assert.equal(f.tokens.size, 0);
  } finally { await runner.close(); }
});

test("stop during a late viewer join deletes the returned session without sending a heartbeat", async () => {
  const join = deferred();
  let entered = false;
  const f = fixture(async call => {
    if (call.path === "/api/viewers") { entered = true; await join.promise; }
  });
  const runner = new LabRunner({ request: f.request, concurrency: 1 });
  const start = runner.startViewers(10);
  await until(() => entered, "viewer join did not start");
  const stop = runner.stopViewers();
  join.resolve();
  await Promise.all([start, stop]);
  assert.equal(f.calls.filter(call => call.path === "/api/viewers").length, 1);
  assert.equal(f.calls.some(call => call.path.endsWith("/heartbeat")), false);
  assert.equal(f.viewers.size, 0);
  assert.equal(runner.state().viewers.running, false);
  await runner.close();
});

test("restart awaits old viewer cleanup and 404 heartbeat recreates a session", async () => {
  const f = fixture();
  const runner = new LabRunner({ request: f.request, concurrency: 2, heartbeatMs: 20 });
  try {
    await runner.startViewers(2);
    const oldIds = [...f.viewers];
    await runner.startViewers(1);
    assert.equal(f.viewers.size, 1);
    assert.equal(oldIds.some(id => f.viewers.has(id)), false);
    const before = f.calls.filter(call => call.path === "/api/viewers").length;
    f.viewers.clear();
    await until(() => f.calls.filter(call => call.path === "/api/viewers").length > before, "expired viewer was not recreated");
    await until(() => runner.state().viewers.connected === 1 && f.viewers.size === 1, "replacement viewer did not become active");
    assert.equal(runner.state().viewers.errors, 1);
  } finally { await runner.close(); }
  assert.equal(f.viewers.size, 0);
});

test("stop drains an already outbound chat post before logging out", async () => {
  const send = deferred();
  let entered = false;
  const f = fixture(async call => {
    if (call.path === "/api/chat") { entered = true; await send.promise; }
  });
  const runner = new LabRunner({ request: f.request });
  await runner.startChat(1, "scripted", 120);
  await until(() => entered, "chat post did not start");
  let stopped = false;
  const stop = runner.stopChat().then(() => { stopped = true; });
  await immediate();
  await immediate();
  assert.equal(stopped, false, "stop must await a request which can still create a message");
  assert.equal(f.calls.some(call => call.path === "/api/logout"), false);
  send.resolve();
  await stop;
  assert.equal(f.tokens.size, 0);
  assert.equal(runner.state().chat.messages, 0, "late old-epoch sends must not alter current counters");
  await runner.close();
});

test("stop does not await AI completion, and its late answer cannot send after restart", async () => {
  const completion = deferred<string>();
  let aiStarted = false;
  const f = fixture();
  const runner = new LabRunner({ request: f.request, analysis: () => ({ captureId: "capture", observedAt: Date.now(), visual: { text: "красный экран", at: Date.now() }, transcript: [] }), complete: async (system, user) => {
    assert.match(system, /тестовый/);
    assert.equal(JSON.parse(user).visual.text, "красный экран");
    aiStarted = true;
    return completion.promise;
  } });
  try {
    await runner.startChat(1, "ai", 120);
    await until(() => aiStarted, "AI completion did not start");
    await runner.stopChat();
    assert.equal(f.tokens.size, 0);
    await runner.startChat(1, "scripted", 120);
    await until(() => runner.state().chat.messages === 1, "new chat run did not send");
    completion.resolve("Запоздавшая реплика");
    await immediate();
    await immediate();
    const posts = f.calls.filter(call => call.path === "/api/chat");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.text, "Тестовый бот: красный экран");
    assert.equal(f.registrations.size, 1);
  } finally { completion.resolve("завершено"); await runner.close(); }
});

test("stop drains a late login token and closes future starts", async () => {
  const login = deferred();
  let entered = false;
  const f = fixture(async call => {
    if (call.path === "/api/login") { entered = true; await login.promise; }
  });
  const runner = new LabRunner({ request: f.request });
  const start = runner.startChat(1, "scripted", 120);
  await until(() => entered, "login did not start");
  const close = runner.close();
  login.resolve();
  await Promise.all([start, close]);
  assert.equal(f.tokens.size, 0);
  assert.equal(f.calls.some(call => call.path === "/api/chat"), false);
  await assert.rejects(runner.startChat(1, "scripted", 5), /закрыт/);
  await assert.rejects(runner.startViewers(1), /закрыт/);
});

test("dispose during restart cleanup cannot resurrect viewer or chat pools", async () => {
  for (const pool of ["viewers", "chat"] as const) {
    const cleanup = deferred();
    let entered = false;
    const f = fixture(async call => {
      if ((pool === "viewers" && call.method === "DELETE") || (pool === "chat" && call.path === "/api/logout")) {
        entered = true;
        await cleanup.promise;
      }
    });
    const runner = new LabRunner({ request: f.request, heartbeatMs: 60_000 });
    const start = () => pool === "viewers" ? runner.startViewers(1) : runner.startChat(1, "scripted", 120);
    await start();
    const restart = start();
    await until(() => entered, `${pool} cleanup did not start`);
    runner.dispose();
    cleanup.resolve();
    await assert.rejects(restart, /закрыт/);
    assert.equal(runner.state()[pool].running, false);
    assert.equal(runner.state()[pool].connected, 0);
    assert.equal(f.calls.filter(call => pool === "viewers" ? call.path === "/api/viewers" : call.path === "/api/login").length, 1);
  }
});

test("stop cancels a queued restart while old viewer or chat sessions are being cleaned up", async () => {
  for (const pool of ["viewers", "chat"] as const) {
    const cleanup = deferred();
    let entered = false;
    const f = fixture(async call => {
      if ((pool === "viewers" && call.method === "DELETE") || (pool === "chat" && call.path === "/api/logout")) {
        entered = true;
        await cleanup.promise;
      }
    });
    const runner = new LabRunner({ request: f.request, heartbeatMs: 60_000 });
    const start = () => pool === "viewers" ? runner.startViewers(1) : runner.startChat(1, "scripted", 120);
    try {
      await start();
      const restart = start();
      await until(() => entered, `${pool} cleanup did not start`);
      const stop = pool === "viewers" ? runner.stopViewers() : runner.stopChat();
      cleanup.resolve();
      await Promise.all([restart, stop]);
      assert.equal(runner.state()[pool].running, false);
      assert.equal(runner.state()[pool].connected, 0);
      assert.equal(f.calls.filter(call => pool === "viewers" ? call.path === "/api/viewers" : call.path === "/api/login").length, 1);
      assert.equal(f.viewers.size, 0);
      assert.equal(f.tokens.size, 0);
    } finally { cleanup.resolve(); await runner.close(); }
  }
});

test("invalid counts and modes fail before creating any workload", async () => {
  const f = fixture();
  const runner = new LabRunner({ request: f.request });
  for (const count of [0, 1001, 1.5, NaN]) await assert.rejects(runner.startViewers(count));
  for (const count of [0, 21, 1.5, NaN]) await assert.rejects(runner.startChat(count, "scripted", 5));
  for (const interval of [0, 121, Infinity]) await assert.rejects(runner.startChat(1, "scripted", interval));
  await assert.rejects(runner.startChat(1, "ai", 5), /ИИ не настроен/);
  await assert.rejects(runner.startChat(1, "unknown" as any, 5), /режим/);
  assert.equal(f.calls.length, 0);
  await runner.close();
});

test("local transport rejects external origins and invalid API paths before networking", async () => {
  for (const origin of ["https://localhost", "http://example.com", "http://localhost@example.com", "http://localhost/path", "http://127.0.0.1?target=x"]) {
    assert.throws(() => localTransport(origin), /localhost/);
  }
  const request = localTransport("http://127.0.0.1:12345");
  for (const path of ["https://example.com/api/state", "//example.com/api/state", "/lab/state", "/api/../state", "/api/\\state"]) {
    await assert.rejects(request(path), /путь/);
  }
});
