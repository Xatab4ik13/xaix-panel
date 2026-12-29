import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { randomUUID } from "node:crypto";
import { labPage } from "../src/lab/page.js";

class Element {
  textContent: unknown = "";
  value = "";
  hidden = false;
  disabled = false;
  className = "";
  children: Element[] = [];
  scrollHeight = 10;
  scrollTop = 0;
  clientHeight = 10;
  currentTime = 0;
  readyState = 4;
  paused = true;
  ended = false;
  listeners = new Map<string, Array<(event: unknown) => unknown>>();
  addEventListener(name: string, fn: (event: unknown) => unknown) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]);
  }
  async emit(name: string) {
    for (const fn of this.listeners.get(name) ?? []) await fn({ preventDefault() {} });
  }
  append(...nodes: Element[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: Element[]) { this.children = nodes; }
  querySelector() { return this.children[0] ?? (this.children[0] = new Element()); }
  reportValidity() { return true; }
  focus() {}
}

type Call = { path: string; method: string; body?: Record<string, unknown>; keepalive?: boolean; authorization?: string };
const platform = {
  viewers: { total: 9, browser: 1, synthetic: 8 }, chatOnline: 2, messages: [],
  scene: { text: "Красная сцена", phase: 0, elapsedSeconds: 2 }, rules: { ttlMs: 15000, heartbeatMs: 2000 },
};
const lab = {
  viewers: { running: true, target: 1000, connected: 8, errors: 0 },
  chat: { running: true, target: 2, connected: 2, messages: 0, errors: 0, mode: "scripted" }, aiReady: false,
};
const drain = () => new Promise<void>(resolve => setImmediate(resolve));

function harness(response?: (call: Call) => unknown | Promise<unknown>) {
  const nodes = new Map<string, Element>();
  for (const match of labPage.matchAll(/\bid="([^"]+)"/g)) nodes.set(match[1], new Element());
  const el = (id: string) => { const node = nodes.get(id); assert.ok(node, id); return node; };
  el("viewer-count").value = "1000";
  el("chat-count").value = "3";
  el("chat-mode").value = "scripted";
  el("chat-interval").value = "15";
  const window = new Element();
  const calls: Call[] = [];
  const context = vm.createContext({
    document: { getElementById: el, createElement: () => new Element() }, window,
    crypto: { randomUUID }, performance, AbortSignal, AbortController, console,
    setInterval() { return 1; },
    setTimeout() { return 1; }, clearTimeout() {}, clearInterval() {},
    fetch: async (path: string, options: {method: string; body?: string; keepalive?: boolean; headers?: Record<string, string>}) => {
      const call = {path, method: options.method, body: options.body ? JSON.parse(options.body) : undefined, keepalive: options.keepalive, authorization:options.headers?.authorization};
      calls.push(call);
      const custom = await response?.(call);
      const data = custom ?? (path === "/api/state" ? platform : path === "/lab/state" ? lab : path === "/api/viewers" ? { id: "view-1", heartbeatMs: 2000 } : { active: true });
      return { ok: true, status: 200, json: async () => data };
    },
  });
  const script = labPage.match(/<script>([\s\S]+)<\/script>/)?.[1];
  assert.ok(script);
  new vm.Script(script).runInContext(context);
  return { el, window, calls };
}

test("lab page displays authoritative count, keeps independent start/stop commands", async () => {
  const h = harness();
  await drain();
  assert.equal(h.el("viewer-total").textContent, 9);
  assert.match(String(h.el("viewer-status").textContent), /цель: 1000/);
  assert.equal(h.el("chat-mode").querySelector().disabled, true);
  await h.el("viewer-start").emit("click");
  await drain();
  await h.el("chat-start").emit("click");
  await drain();
  await h.el("viewer-stop").emit("click");
  await drain();
  const commands = h.calls.filter(call => call.path.startsWith("/lab/") && call.method === "POST");
  assert.deepEqual(commands.map(call => [call.path, call.body]), [
    ["/lab/viewers/start", {count:1000}],
    ["/lab/chat/start", {count:3, mode:"scripted", intervalSeconds:15}],
    ["/lab/viewers/stop", {}],
  ]);
});

test("lab page renders chat as text without interpreting injected HTML", async () => {
  const payload = '<img src=x onerror="alert(1)">';
  const h = harness(call => call.path === "/api/state" ? {...platform, messages:[{id:1,user:payload,text:payload,bot:true,at:Date.now()}]} : undefined);
  await drain();
  const row = h.el("messages").children[0];
  assert.equal(row.children[0].textContent, payload);
  assert.equal(row.children[3].textContent, payload);
  assert.equal(row.children[3].children.length, 0);
});

test("player creates presence only after playback and immediately reports pause", async () => {
  const h = harness();
  await drain();
  assert.equal(h.calls.filter(call => call.path === "/api/viewers").length, 0);
  const video = h.el("video");
  video.currentTime = 3;
  video.paused = false;
  await video.emit("timeupdate");
  await drain();
  assert.deepEqual(h.calls.find(call => call.path === "/api/viewers")?.body?.kind, "browser");
  assert.deepEqual(h.calls.find(call => call.path.endsWith("/heartbeat"))?.body, {position:3,playing:true});
  video.paused = true;
  await video.emit("pause");
  await drain();
  assert.deepEqual(h.calls.filter(call => call.path.endsWith("/heartbeat")).at(-1)?.body, {position:3,playing:false});
  await h.window.emit("pagehide");
  assert.ok(h.calls.some(call => call.path === "/api/viewers/view-1" && call.method === "DELETE" && call.keepalive));
});

test("leaving while viewer creation is pending removes the late session", async () => {
  let finish!: (value: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  const h = harness(call => call.path === "/api/viewers" ? pending : undefined);
  await drain();
  h.el("video").paused = false;
  h.el("video").currentTime = 1;
  await h.el("video").emit("timeupdate");
  await drain();
  await h.window.emit("pagehide");
  finish({id:"late-session", heartbeatMs:2000});
  await drain();
  assert.ok(h.calls.some(call => call.path === "/api/viewers/late-session" && call.method === "DELETE"));
  assert.equal(h.calls.filter(call => call.path.endsWith("/heartbeat")).length, 0);
});

test("stop remains usable while a large viewer start is pending", async () => {
  let finish!: (value: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  const h = harness(call => call.path === "/lab/viewers/start" ? pending : undefined);
  await drain();
  await h.el("viewer-start").emit("click");
  await drain();
  assert.equal(h.el("viewer-start").disabled, true);
  assert.equal(h.el("viewer-stop").disabled, false);
  await h.el("viewer-stop").emit("click");
  await drain();
  assert.ok(h.calls.some(call => call.path === "/lab/viewers/stop"));
  assert.equal(h.el("viewer-start").disabled, true);
  assert.equal(h.el("viewer-stop").disabled, false);
  finish({ok:true});
  await drain();
  assert.equal(h.el("viewer-start").disabled, false);
});

test("leaving during account creation prevents the subsequent login", async () => {
  let finish!: (value: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  const h = harness(call => call.path === "/api/accounts" ? pending : undefined);
  await drain();
  h.el("login-name").value = "tester";
  h.el("login-password").value = "test-password";
  const submit = h.el("login-form").emit("submit");
  await drain();
  await h.window.emit("pagehide");
  finish({ok:true});
  await submit;
  assert.equal(h.calls.filter(call => call.path === "/api/login").length, 0);
  assert.equal(h.el("login-form").hidden, false);
  assert.equal(h.el("message-form").hidden, true);
});

test("late login after pagehide revokes its token even if the page was restored", async () => {
  let finish!: (value: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  const h = harness(call => call.path === "/api/login" ? pending : undefined);
  await drain();
  h.el("login-name").value = "tester";
  h.el("login-password").value = "test-password";
  const submit = h.el("login-form").emit("submit");
  await drain();
  assert.equal(h.calls.filter(call => call.path === "/api/login").length, 1);
  await h.window.emit("pagehide");
  await h.window.emit("pageshow");
  finish({token:"late-login-token", user:"tester"});
  await submit;
  assert.ok(h.calls.some(call => call.path === "/api/logout" && call.keepalive && call.authorization === "Bearer late-login-token"));
  assert.equal(h.el("login-form").hidden, false);
  assert.equal(h.el("message-form").hidden, true);
});
