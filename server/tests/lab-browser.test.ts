import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { createLabPlatform } from "../src/lab/platform.js";
import { browserTestPage } from "../src/lab/browser-page.js";

const base = { pageHtml: "<h1>Lab</h1>", media: Buffer.from("video") };
const controlToken = "local-browser-test-control-only";
const headers = { authorization: `Bearer ${controlToken}` };
const plain = { username: "plainbot", password: "local-plain-password" };
const mail = { username: "mailbot", password: "local-mail-password" };
const browserTest = { controlToken, emailCode: "246810", emailUsers: [mail.username] };
const cookieFrom = (value: string | string[] | number | undefined) => (Array.isArray(value) ? value[0]! : String(value)).split(";")[0]!;

test("browser fixture and disruption controls are absent unless explicitly enabled", async t => {
  const app = createLabPlatform(base); t.after(() => app.close());
  assert.equal((await app.inject("/test/stream")).statusCode, 404);
  assert.equal((await app.inject({ url: "/test/control/state", headers })).statusCode, 404);
  assert.equal((await app.inject({ method: "POST", url: "/test/control/expire", headers, payload: { username: plain.username } })).statusCode, 404);
  assert.throws(() => createLabPlatform({ ...base, browserTest: { controlToken: "short" } }), /controlToken/);
});

test("ordinary browser login uses an HttpOnly cookie and sends into the shared lab chat", async t => {
  const app = createLabPlatform({ ...base, browserTest }); t.after(() => app.close());
  await app.inject({ method: "POST", url: "/api/accounts", payload: plain });
  assert.equal((await app.inject("/test/api/health")).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/test/api/login", payload: { ...plain, password: "incorrect-password" } })).statusCode, 401);
  const login = await app.inject({ method: "POST", url: "/test/api/login", payload: plain });
  assert.equal(login.statusCode, 200); assert.deepEqual(login.json(), { user: plain.username });
  assert.match(String(login.headers["set-cookie"]), /HttpOnly; SameSite=Strict; Path=\/test/);
  const cookie = cookieFrom(login.headers["set-cookie"]);
  assert.deepEqual((await app.inject({ url: "/test/api/health", headers: { cookie } })).json(), { ok: true, user: plain.username });
  assert.equal((await app.inject({ method: "POST", url: "/test/api/chat", headers: { cookie }, payload: { text: "hello from actual browser flow" } })).statusCode, 201);
  const state = (await app.inject("/api/state")).json();
  assert.equal(state.messages[0].text, "hello from actual browser flow");
  assert.equal(state.messages[0].user, plain.username);
  assert.deepEqual(state.viewers, { total: 0, browser: 0, synthetic: 0 });
  assert.equal(state.chatOnline, 1);
  await app.inject({ method: "POST", url: "/test/api/logout", headers: { cookie }, payload: {} });
  assert.equal((await app.inject({ url: "/test/api/health", headers: { cookie } })).statusCode, 401);
  assert.equal((await app.inject("/api/state")).json().chatOnline, 0);
});

test("email fixture requires its manual code before chat login and accepts each challenge once", async t => {
  const app = createLabPlatform({ ...base, browserTest }); t.after(() => app.close());
  await app.inject({ method: "POST", url: "/api/accounts", payload: mail });
  const login = await app.inject({ method: "POST", url: "/test/api/login", payload: mail });
  assert.deepEqual(login.json(), { challenge: true });
  const challenge = cookieFrom(login.headers["set-cookie"]);
  assert.equal((await app.inject({ url: "/test/api/health", headers: { cookie: challenge } })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/test/api/code", headers: { cookie: challenge }, payload: { code: "000000" } })).statusCode, 401);
  const accepted = await app.inject({ method: "POST", url: "/test/api/code", headers: { cookie: challenge }, payload: { code: "246810" } });
  assert.equal(accepted.statusCode, 200);
  assert.equal((await app.inject({ url: "/test/api/health", headers: { cookie: cookieFrom(accepted.headers["set-cookie"]) } })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: "/test/api/code", headers: { cookie: challenge }, payload: { code: "246810" } })).statusCode, 401);
  assert.deepEqual((await app.inject({ url: "/test/control/state", headers })).json(), { logins: 1, challenges: 1, codesAccepted: 1, messages: 0, expiredByControl: 0, activeSessions: 1, pendingCodes: 0 });
  const page = await app.inject("/test/stream");
  assert.match(page.body, /id="test-code"/);
  assert.doesNotMatch(page.body, /246810|local-browser-test-control-only/);
});

test("expired and exhausted code challenges cannot create authenticated sessions", async t => {
  let clock = 0;
  const app = createLabPlatform({ ...base, browserTest, now: () => clock }); t.after(() => app.close());
  await app.inject({ method: "POST", url: "/api/accounts", payload: mail });
  const enter = async () => cookieFrom((await app.inject({ method: "POST", url: "/test/api/login", payload: mail })).headers["set-cookie"]);
  const expired = await enter(); clock += 120_000;
  assert.equal((await app.inject({ method: "POST", url: "/test/api/code", headers: { cookie: expired }, payload: { code: "246810" } })).statusCode, 401);
  const exhausted = await enter();
  for (let i = 0; i < 5; i++) assert.equal((await app.inject({ method: "POST", url: "/test/api/code", headers: { cookie: exhausted }, payload: { code: "111111" } })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/test/api/code", headers: { cookie: exhausted }, payload: { code: "246810" } })).statusCode, 401);
  assert.equal((await app.inject({ url: "/test/control/state", headers })).json().activeSessions, 0);
});

test("forced session expiry requires the fixture control token and preserves Host/Origin checks", async t => {
  const app = createLabPlatform({ ...base, browserTest }); t.after(() => app.close());
  await app.inject({ method: "POST", url: "/api/accounts", payload: plain });
  const login = await app.inject({ method: "POST", url: "/test/api/login", payload: plain });
  const cookie = cookieFrom(login.headers["set-cookie"]);
  const payload = { username: plain.username };
  assert.equal((await app.inject({ method: "POST", url: "/test/control/expire", payload })).statusCode, 401);
  assert.equal((await app.inject({ url: "/test/control/state" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/test/control/expire", headers: { ...headers, origin: "https://unrelated.test" }, payload })).statusCode, 403);
  assert.equal((await app.inject({ url: "/test/stream", headers: { host: "external.test" } })).statusCode, 403);
  assert.equal((await app.inject({ url: "/test/api/health", headers: { cookie } })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: "/test/control/expire", headers, payload })).statusCode, 200);
  assert.equal((await app.inject({ url: "/test/api/health", headers: { cookie } })).statusCode, 401);
  const next = await app.inject({ method: "POST", url: "/test/api/login", payload: plain });
  assert.notEqual(cookieFrom(next.headers["set-cookie"]), cookie);
  assert.equal((await app.inject({ url: "/test/control/state", headers })).json().expiredByControl, 1);
});

test("browser heartbeat expiry cleans abandoned chat sessions without expiring ordinary lab runner accounts", async t => {
  let clock = 0;
  const app = createLabPlatform({ ...base, browserTest: { ...browserTest, sessionTtlMs: 2000 }, now: () => clock }); t.after(() => app.close());
  await app.inject({ method: "POST", url: "/api/accounts", payload: plain });
  await app.inject({ method: "POST", url: "/api/accounts", payload: mail });
  const login = await app.inject({ method: "POST", url: "/test/api/login", payload: plain });
  const cookie = cookieFrom(login.headers["set-cookie"]);
  await app.inject({ method: "POST", url: "/api/login", payload: mail });
  clock += 1000;
  assert.equal((await app.inject({ url: "/test/api/health", headers: { cookie } })).statusCode, 200);
  clock += 1000;
  assert.equal((await app.inject("/api/state")).json().chatOnline, 2);
  clock += 1000;
  assert.equal((await app.inject("/api/state")).json().chatOnline, 1);
  assert.equal((await app.inject({ url: "/test/api/health", headers: { cookie } })).statusCode, 401);
});

test("browser chat retains DOM identity so the adapter reader sees each message once", () => {
  class Element {
    textContent = "";
    dataset: Record<string, string> = {};
    children: Element[] = [];
    parent?: Element;
    append(...elements: Element[]) { for (const element of elements) { element.parent = this; this.children.push(element); } }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(element => element !== this); }
  }
  const list = new Element();
  const render = browserTestPage.match(/function render\(messages\)\{[^\n]+\}/)?.[0];
  assert.ok(render);
  const context = vm.createContext({ document: { createElement: () => new Element() }, el: () => list });
  new vm.Script(`let user='plainbot',lastMessages='';${render}`).runInContext(context);
  const run = (messages: unknown[]) => { context.messages = messages; new vm.Script("render(messages)").runInContext(context); };
  const first = { id: 1, user: "plainbot", text: "первая реплика" };
  run([first]);
  const row = list.children[0];
  run([first, { id: 2, user: "other", text: '<img src=x onerror="alert(1)">' }]);
  assert.equal(list.children[0], row);
  assert.equal(row.dataset.own, "true");
  assert.equal(list.children[1].children[1].textContent, '<img src=x onerror="alert(1)">');
  const second = list.children[1];
  run([{ id: 2, user: "other", text: "изменено" }]);
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0], second);
  assert.equal(second.children[1].textContent, "изменено");
});
