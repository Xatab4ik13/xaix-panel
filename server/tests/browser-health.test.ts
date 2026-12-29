import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import type { Browser, Page } from "playwright-core";
import { BrowserSession, BotError, SendCancelledError, type Overrides } from "../src/adapter/browser-session.js";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type FixtureOptions = {
  overrides?: Overrides;
  online?: boolean;
  visibleLogin?: boolean;
  chatEditable?: boolean;
  hangJS?: boolean;
  endpointStatus?: number;
  history?: string[];
  echo?: boolean;
  echoAuthor?: string;
  mutateExisting?: boolean;
  slowFill?: number;
  onFill?: (text: string) => void;
};

function fixture(options: FixtureOptions = {}) {
  let pageClosed = false;
  let fillText = "";
  let endpointCalls = 0;
  let disposed = false;
  let fillInFlight = 0;
  let maxFillInFlight = 0;
  const sent: string[] = [];
  const observerCallbacks = new Set<() => void>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const messages = (options.history ?? []).map((text) => ({ textContent: text, children: [] }));
  const globals: Record<string, unknown> = {};
  Object.assign(globals, {
    setTimeout: (fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms); timer.unref(); timers.add(timer); return timer;
    },
    clearTimeout,
  });
  const env = {
    window: globals,
    navigator: { onLine: options.online !== false },
    document: { body: {}, querySelectorAll: () => messages },
    MutationObserver: class {
      constructor(private callback: () => void) {}
      observe() { observerCallbacks.add(this.callback); }
      disconnect() { observerCallbacks.delete(this.callback); }
    },
    __name: (fn: unknown) => fn,
  };
  const input = {
    async isVisible() { return true; },
    async isEditable() { return options.chatEditable !== false; },
    async click() {},
    async fill(text: string) {
      fillInFlight++;
      maxFillInFlight = Math.max(fillInFlight, maxFillInFlight);
      await delay(options.slowFill ?? 2);
      fillText = text;
      fillInFlight--;
      options.onFill?.(text);
    },
    async press() {
      sent.push(fillText);
      if (options.echo) {
        const value = `${options.echoAuthor ?? "tester"}: ${fillText}`;
        if (options.mutateExisting && messages[0]) messages[0].textContent = value;
        else messages.push({ textContent: value, children: [] });
        for (const callback of [...observerCallbacks]) callback();
      }
    },
  };
  const page = {
    isClosed: () => pageClosed,
    async $(selector: string) { assert.equal(selector, "#chat"); return input; },
    locator() { return { first: () => ({ isVisible: async () => options.visibleLogin === true }) }; },
    async evaluate(fn: Function, arg: unknown) {
      if (options.hangJS) return new Promise(() => {});
      return runInNewContext(`(${fn.toString()})(__arg)`, { ...env, __arg: arg });
    },
    async waitForFunction(fn: Function, arg: unknown, wait: { timeout: number }) {
      const until = Date.now() + wait.timeout;
      while (Date.now() < until && !pageClosed) {
        if (runInNewContext(`(${fn.toString()})(__arg)`, { ...env, __arg: arg })) return { async dispose() {} };
        await delay(2);
      }
      throw new Error("waitForFunction timed out");
    },
  };
  const context = {
    request: {
      async get(url: string, request: { maxRedirects: number; timeout: number }) {
        endpointCalls++;
        assert.equal(new URL(url).origin, "https://owned.test");
        assert.equal(request.maxRedirects, 0);
        assert.ok(request.timeout > 0);
        const status = options.endpointStatus ?? 200;
        return { ok: () => status >= 200 && status < 300, status: () => status, async dispose() { disposed = true; } };
      },
    },
    async close() { pageClosed = true; for (const timer of timers) clearTimeout(timer); },
  };
  const session = new BrowserSession({} as Browser, "https://owned.test/stream", {
    chatInput: "#chat", healthTimeoutMs: 30, sendTimeoutMs: 100, ...options.overrides,
  });
  Object.assign(session as unknown as Record<string, unknown>, { page: page as unknown as Page, context, chatInput: { isVisible: async () => false }, currentLogin: "tester" });
  return { session, sent, messages, closePage: () => { pageClosed = true; }, endpointCalls: () => endpointCalls, disposed: () => disposed, maxFillInFlight: () => maxFillInFlight };
}

test("health accepts an idle responsive chat without requiring new messages", async () => {
  const f = fixture();
  assert.deepEqual(await f.session.health(), { ok: true });
  assert.deepEqual(await f.session.health(), { ok: true });
  await f.session.close();
});

test("health detects closed, crashed, offline, login and read-only chat states", async () => {
  for (const [options, pattern] of [
    [{ online: false }, /отсутствии сети/],
    [{ visibleLogin: true }, /форма входа/],
    [{ chatEditable: false }, /Поле чата/],
  ] as const) {
    const f = fixture(options);
    const result = await f.session.health();
    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", pattern);
    await f.session.close();
  }
  const closed = fixture(); closed.closePage();
  assert.equal((await closed.session.health()).ok, false);
  const crashed = fixture();
  Object.assign(crashed.session as unknown as Record<string, unknown>, { crashed: true });
  assert.match((await crashed.session.health()).reason ?? "", /упала/);
  await crashed.session.close();
});

test("health bounds unresponsive JavaScript", async () => {
  const f = fixture({ hangJS: true });
  const before = Date.now();
  assert.match((await f.session.health()).reason ?? "", /не отвечает/);
  assert.ok(Date.now() - before < 500);
  await f.session.close();
});

test("health endpoint is same-origin only, checks status and disposes response", async () => {
  const badOrigin = fixture({ overrides: { healthUrl: "https://external.test/health" } });
  assert.equal((await badOrigin.session.health()).ok, false);
  assert.equal(badOrigin.endpointCalls(), 0);
  await badOrigin.session.close();
  const badStatus = fixture({ overrides: { healthUrl: "/health" }, endpointStatus: 503 });
  assert.match((await badStatus.session.health()).reason ?? "", /503/);
  assert.equal(badStatus.disposed(), true);
  await badStatus.session.close();
  const healthy = fixture({ overrides: { healthUrl: "/health" } });
  assert.deepEqual(await healthy.session.health(), { ok: true });
  assert.equal(healthy.endpointCalls(), 1);
  await healthy.session.close();
});

test("send reacquires stale input and serializes concurrent sends; absent selector is unconfirmed", async () => {
  const f = fixture({ slowFill: 5 });
  const result = await Promise.all([f.session.send("first"), f.session.send("second")]);
  assert.deepEqual(result, [{ confirmed: false }, { confirmed: false }]);
  assert.deepEqual(f.sent, ["first", "second"]);
  assert.equal(f.maxFillInFlight(), 1);
  await f.session.close();
});

test("a queued reply checks its guard when dequeued and cancellation keeps the session usable", async t => {
  const f = fixture();
  t.after(() => f.session.close());
  let release!: () => void, allowed = true;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  Object.assign(f.session, { sendTail: blocked });
  const pending = f.session.send("stale queued reply", () => allowed);
  const cancelled = assert.rejects(pending, SendCancelledError);
  allowed = false;
  release();
  await cancelled;
  assert.deepEqual(f.sent, []);
  assert.equal(f.maxFillInFlight(), 0);
  assert.deepEqual(await f.session.health(), { ok: true });
  assert.deepEqual(await f.session.send("current reply", () => true), { confirmed: false });
  assert.deepEqual(f.sent, ["current reply"]);
});

test("a reply cancelled during fill never presses Enter and does not close its browser session", async t => {
  let allowed = true;
  const f = fixture({ onFill: () => { allowed = false; } });
  t.after(() => f.session.close());
  await assert.rejects(f.session.send("reply became stale during fill", () => allowed), SendCancelledError);
  assert.equal(f.maxFillInFlight(), 1);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(await f.session.health(), { ok: true });
});

test("confirmation requires a new matching message from current login", async () => {
  const f = fixture({ overrides: { chatItem: ".message" }, history: ["tester: hello"], echo: true });
  assert.deepEqual(await f.session.send("hello"), { confirmed: true });
  assert.equal(f.messages.length, 2);
  await f.session.close();
});

test("an old identical message or another user's echo never confirms delivery", async () => {
  for (const options of [{ history: ["tester: hello"] }, { echo: true, echoAuthor: "someone-else" }]) {
    const f = fixture({ overrides: { chatItem: ".message", sendTimeoutMs: 40 }, ...options });
    await assert.rejects(f.session.send("hello"), (error: unknown) => {
      assert.ok(error instanceof BotError);
      assert.match(error.message, /могло быть отправлено/);
      return true;
    });
    assert.deepEqual(f.sent, ["hello"]);
    await f.session.close();
  }
});

test("confirmation handles a reused node whose text changed and explicit own-message selector", async () => {
  const f = fixture({ overrides: { chatOwnItem: ".mine" }, history: ["another-name: old"], echo: true, echoAuthor: "another-name", mutateExisting: true });
  assert.deepEqual(await f.session.send("  new   text  "), { confirmed: true });
  await f.session.close();
});

test("closing session interrupts waits and prevents queued sends", async () => {
  const f = fixture({ slowFill: 25 });
  const result = Promise.allSettled([f.session.send("first"), f.session.send("second")]);
  await delay(5);
  await f.session.close();
  assert.deepEqual((await result).map((r) => r.status), ["rejected", "rejected"]);
  await delay(30);
  assert.deepEqual(f.sent, []);
});

test("a timed-out fill cannot later press Enter or let queued send race it", async () => {
  const f = fixture({ slowFill: 60, overrides: { sendTimeoutMs: 20 } });
  const result = await Promise.allSettled([f.session.send("first"), f.session.send("second")]);
  assert.deepEqual(result.map((r) => r.status), ["rejected", "rejected"]);
  await delay(70);
  assert.deepEqual(f.sent, []);
});
