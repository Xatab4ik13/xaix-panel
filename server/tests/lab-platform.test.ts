import assert from "node:assert/strict";
import test from "node:test";
import { createLabPlatform } from "../src/lab/platform.js";

const options = { pageHtml: "<h1>Локальная трансляция</h1>", media: Buffer.from("0123456789") };

test("viewers are idempotent and independent of chat; pause, freeze and expiry remove counts", async () => {
  let clock = 10_000;
  const app = createLabPlatform({ ...options, now: () => clock, ttlMs: 1000 });
  const count = async () => (await app.inject("/api/state")).json();
  try {
    const body = { clientId: "browser-tab", kind: "browser" };
    const created = await app.inject({ method: "POST", url: "/api/viewers", payload: body });
    assert.equal(created.statusCode, 201);
    const { id } = created.json();
    const beat = (position: number, playing = true) => app.inject({ method: "POST", url: `/api/viewers/${id}/heartbeat`, payload: { position, playing } });
    assert.equal((await count()).viewers.total, 0);
    assert.equal((await app.inject({ method: "POST", url: "/api/viewers", payload: body })).json().id, id);
    assert.equal((await app.inject({ method: "POST", url: "/api/viewers", payload: { ...body, kind: "synthetic" } })).statusCode, 409);
    assert.equal((await beat(0)).json().active, false);
    assert.equal((await beat(1)).json().active, true);
    assert.deepEqual((await count()).viewers, { total: 1, browser: 1, synthetic: 0 });
    assert.equal((await count()).chatOnline, 0);
    assert.equal((await beat(1)).json().active, false);
    assert.equal((await count()).viewers.total, 0);
    await beat(2);
    assert.equal((await beat(3, false)).json().active, false);
    await beat(9);
    assert.equal((await beat(0.2)).json().active, true);
    clock += 1000;
    assert.equal((await count()).viewers.total, 0);
    assert.equal((await beat(1)).statusCode, 404);
    const replacement = await app.inject({ method: "POST", url: "/api/viewers", payload: body });
    assert.notEqual(replacement.json().id, id);
    assert.equal((await app.inject({ method: "DELETE", url: `/api/viewers/${id}` })).statusCode, 200);
  } finally { await app.close(); }
});

test("1000 synthetic sessions produce a measured counter and no chat accounts", async () => {
  let clock = 0;
  const app = createLabPlatform({ ...options, now: () => clock, ttlMs: 1000 });
  try {
    const ids: string[] = [];
    for (let i = 0; i < 1000; i++) {
      const created = await app.inject({ method: "POST", url: "/api/viewers", payload: { clientId: `load-${i}`, kind: "synthetic" } });
      assert.equal(created.statusCode, 201);
      const id = created.json().id as string;
      ids.push(id);
      await app.inject({ method: "POST", url: `/api/viewers/${id}/heartbeat`, payload: { position: 1, playing: true } });
    }
    let state = (await app.inject("/api/state")).json();
    assert.deepEqual(state.viewers, { total: 1000, browser: 0, synthetic: 1000 });
    assert.equal(state.chatOnline, 0);
    await Promise.all(ids.slice(0, 100).map(id => app.inject({ method: "DELETE", url: `/api/viewers/${id}` })));
    state = (await app.inject("/api/state")).json();
    assert.equal(state.viewers.total, 900);
    clock = 1000;
    assert.equal((await app.inject("/api/state")).json().viewers.total, 0);
  } finally { await app.close(); }
});

test("pending sessions expire and cannot exhaust capacity permanently", async () => {
  let clock = 0;
  const app = createLabPlatform({ ...options, now: () => clock, ttlMs: 100 });
  try {
    for (let i = 0; i < 1100; i++) {
      assert.equal((await app.inject({ method: "POST", url: "/api/viewers", payload: { clientId: `pending-${i}`, kind: "synthetic" } })).statusCode, 201);
    }
    assert.equal((await app.inject({ method: "POST", url: "/api/viewers", payload: { clientId: "excess", kind: "synthetic" } })).statusCode, 409);
    clock = 100;
    assert.equal((await app.inject({ method: "POST", url: "/api/viewers", payload: { clientId: "after-expiry", kind: "synthetic" } })).statusCode, 201);
  } finally { await app.close(); }
});

test("test accounts authenticate, deduplicate login and chat does not create viewers", async () => {
  const app = createLabPlatform(options);
  try {
    const account = { username: "test_agent", password: "local-test-password" };
    const created = await app.inject({ method: "POST", url: "/api/accounts", payload: account });
    assert.equal(created.statusCode, 201);
    assert.equal(created.json().bot, true);
    assert.equal(created.json().password, undefined);
    assert.equal((await app.inject({ method: "POST", url: "/api/accounts", payload: account })).statusCode, 409);
    assert.equal((await app.inject({ method: "POST", url: "/api/login", payload: { ...account, password: "wrong-password" } })).statusCode, 401);
    const token = (await app.inject({ method: "POST", url: "/api/login", payload: account })).json().token as string;
    const headers = { authorization: `Bearer ${token}` };
    const again = await app.inject({ method: "POST", url: "/api/login", payload: { ...account, username: "TEST_AGENT" } });
    assert.equal(again.json().token, token);
    assert.equal((await app.inject({ method: "POST", url: "/api/chat", payload: { text: "привет" } })).statusCode, 401);
    const message = await app.inject({ method: "POST", url: "/api/chat", headers, payload: { text: "  На экране красный цвет  " } });
    assert.equal(message.statusCode, 201);
    assert.equal(message.json().text, "На экране красный цвет");
    assert.equal(message.json().bot, true);
    const state = (await app.inject("/api/state")).json();
    assert.equal(state.chatOnline, 1);
    assert.equal(state.viewers.total, 0);
    assert.equal(state.messages.length, 1);
    const viewer = (await app.inject({ method: "POST", url: "/api/viewers", payload: { clientId: "separate-viewer", kind: "synthetic" } })).json();
    await app.inject({ method: "POST", url: `/api/viewers/${viewer.id}/heartbeat`, payload: { position: 1, playing: true } });
    assert.equal((await app.inject({ method: "POST", url: "/api/logout", headers, payload: {} })).statusCode, 200);
    assert.equal((await app.inject("/api/state")).json().chatOnline, 0);
    assert.equal((await app.inject("/api/state")).json().viewers.total, 1);
    assert.equal((await app.inject({ method: "POST", url: "/api/chat", headers, payload: { text: "после выхода" } })).statusCode, 401);
  } finally { await app.close(); }
});

test("chat history is bounded and payload validation does not mutate state", async () => {
  const app = createLabPlatform(options);
  try {
    const account = { username: "test", password: "test-password" };
    await app.inject({ method: "POST", url: "/api/accounts", payload: account });
    const { token } = (await app.inject({ method: "POST", url: "/api/login", payload: account })).json();
    const headers = { authorization: `Bearer ${token}` };
    for (let i = 0; i < 105; i++) await app.inject({ method: "POST", url: "/api/chat", headers, payload: { text: `message ${i}` } });
    assert.equal((await app.inject("/api/chat")).json().length, 100);
    assert.equal((await app.inject("/api/chat")).json()[0].text, "message 5");
    for (const payload of [{ text: "  " }, { text: "a".repeat(301) }, { text: "hello", bot: false }]) {
      assert.equal((await app.inject({ method: "POST", url: "/api/chat", headers, payload })).statusCode, 400);
    }
    assert.equal((await app.inject({ method: "POST", url: "/api/viewers", payload: { clientId: "invalid", kind: "human" } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/api/viewers/none/heartbeat", payload: { position: 13, playing: true } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/api/accounts", payload: { username: "<script>", password: "test-password" } })).statusCode, 400);
    assert.equal((await app.inject("/api/state")).json().viewers.total, 0);
  } finally { await app.close(); }
});

test("media endpoint supports byte ranges including suffix and rejects invalid ranges", async () => {
  const app = createLabPlatform(options);
  try {
    const full = await app.inject("/media/demo.webm");
    assert.equal(full.body, "0123456789");
    assert.equal(full.headers["content-type"], "video/webm");
    const range = await app.inject({ url: "/media/demo.webm", headers: { range: "bytes=2-5" } });
    assert.equal(range.statusCode, 206);
    assert.equal(range.body, "2345");
    assert.equal(range.headers["content-range"], "bytes 2-5/10");
    assert.equal((await app.inject({ url: "/media/demo.webm", headers: { range: "bytes=-3" } })).body, "789");
    assert.equal((await app.inject({ url: "/media/demo.webm", headers: { range: "bytes=8-" } })).body, "89");
    for (const value of ["bytes=20-30", "bytes=4-2", "bytes=-0", "bytes=0-1,3-4", "bytes=9007199254740992-", "bytes=-"]) {
      const invalid = await app.inject({ url: "/media/demo.webm", headers: { range: value } });
      assert.equal(invalid.statusCode, 416, value);
      assert.equal(invalid.headers["content-range"], "bytes */10");
    }
  } finally { await app.close(); }
});

test("local origin and Host validation blocks remote websites and non-JSON mutations", async () => {
  const app = createLabPlatform(options);
  try {
    for (const host of ["evil.example", "localhost.evil.example", "127.0.0.1.evil.example", "localhost@evil.example"]) {
      assert.equal((await app.inject({ url: "/api/state", headers: { host } })).statusCode, 403);
    }
    assert.equal((await app.inject({ url: "/api/state", headers: { host: "127.0.0.1:4080", origin: "https://evil.example" } })).statusCode, 403);
    assert.equal((await app.inject({ url: "/api/state", headers: { host: "127.0.0.1:4080", origin: "http://127.0.0.1:4080" } })).statusCode, 200);
    assert.equal((await app.inject({ url: "/api/state", headers: { host: "[::1]:4080", origin: "http://[::1]:4080" } })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: "/api/viewers", headers: { "content-type": "text/plain" }, payload: "{}" })).statusCode, 415);
    assert.equal((await app.inject("/api/health")).json().service, "first-page-local-lab");
    assert.match((await app.inject("/")).body, /Локальная трансляция/);
  } finally { await app.close(); }
});

test("scene metadata follows the local twelve-second colour cycle", async () => {
  let clock = 0;
  const app = createLabPlatform({ ...options, now: () => clock });
  try {
    assert.equal((await app.inject("/api/scene")).json().phase, 0);
    clock = 4000;
    assert.equal((await app.inject("/api/scene")).json().phase, 1);
    clock = 8000;
    assert.equal((await app.inject("/api/scene")).json().phase, 2);
    clock = 12000;
    assert.equal((await app.inject("/api/scene")).json().phase, 0);
  } finally { await app.close(); }
});
