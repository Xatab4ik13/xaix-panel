import assert from "node:assert/strict";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import test from "node:test";
import { chromium, type BrowserContext } from "playwright-core";
import {
  CLOSED_PROXY, ProxyConfigError, checkProxyIP, loadProxyConfig,
  parseProxyConfig, proxyForBot,
} from "../src/lib/proxies.js";

test("proxy assignments accept zero and sparse IDs; copies cannot mutate the map", () => {
  const map = parseProxyConfig({
    "0": "http://user%40name:p%3Ass@proxy-one.test:3128",
    "1732456789123": "http://proxy-two.test:8080",
  });
  assert.deepEqual(proxyForBot(map, 0), {
    server: "http://proxy-one.test:3128", username: "user@name", password: "p:ss",
  });
  assert.equal(proxyForBot(map, 1732456789123).server, "http://proxy-two.test:8080");
  const copy = proxyForBot(map, 0);
  copy.server = "http://changed.test";
  assert.equal(proxyForBot(map, 0).server, "http://proxy-one.test:3128");
  assert.throws(() => proxyForBot(map, 1), /не назначен прокси/);
});

test("invalid configuration is rejected without revealing proxy secrets", () => {
  for (const value of [null, [], "", {}, { "01": "http://proxy.test" }, { "-1": "http://proxy.test" }, { "1.1": "http://proxy.test" }, { "9007199254740992": "http://proxy.test" }]) {
    assert.throws(() => parseProxyConfig(value), ProxyConfigError);
  }
  for (const raw of [42, "", "http://u:very-secret@proxy.test/path", "socks5://u:very-secret@proxy.test:1080", "http://:very-secret@proxy.test", "http://u:%ZZ@proxy.test", "http://proxy.test?q=very-secret", "http://proxy.test#very-secret"]) {
    assert.throws(() => parseProxyConfig({ "7": raw }), (error: unknown) => {
      assert.ok(error instanceof ProxyConfigError);
      assert.doesNotMatch(error.message, /very-secret|%ZZ|proxy\.test/);
      return true;
    });
  }
});

test("default-port normalization catches duplicate proxy configurations", () => {
  assert.equal(proxyForBot(parseProxyConfig({ "7": "http://PROXY.test:80" }), 7).server, "http://proxy.test");
  assert.throws(() => parseProxyConfig({
    "1": "http://u:p@PROXY.test:80", "2": "http://%75:%70@proxy.test",
  }), /Повтор/);
  // Different credentials can identify different provider sessions.
  assert.equal(parseProxyConfig({ "1": "http://u:one@proxy.test", "2": "http://u:two@proxy.test" }).size, 2);
});

test("loaded assignment stays unchanged until the file is explicitly reloaded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bot-proxies-"));
  const path = join(dir, "proxies.json");
  const previous = process.env["PROXY_FILE"];
  process.env["PROXY_FILE"] = path;
  try {
    await writeFile(path, JSON.stringify({ "0": "http://first.test" }));
    const snapshot = await loadProxyConfig();
    await writeFile(path, JSON.stringify({ "0": "http://second.test" }));
    assert.equal(proxyForBot(snapshot, 0).server, "http://first.test");
    assert.equal(proxyForBot(await loadProxyConfig(), 0).server, "http://second.test");
    await writeFile(path, "not JSON with very-secret");
    await assert.rejects(loadProxyConfig(), (error: unknown) => {
      assert.ok(error instanceof ProxyConfigError);
      assert.doesNotMatch(error.message, /very-secret/);
      return true;
    });
    await rm(path);
    await assert.rejects(loadProxyConfig(), ProxyConfigError);
  } finally {
    if (previous === undefined) delete process.env["PROXY_FILE"];
    else process.env["PROXY_FILE"] = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

function mockContext(options: { ip?: unknown; statusOK?: boolean; fail?: boolean }) {
  let closed = 0;
  const context = {
    async newPage() {
      return {
        async goto(url: string, navigation: { timeout: number }) {
      assert.equal(new URL(url).href, "https://api.ipify.org/?format=json");
          assert.equal(navigation.timeout, 20_000);
          if (options.fail) throw new Error("secret-password inside upstream error");
          return { ok: () => options.statusOK !== false, json: async () => ({ ip: options.ip }) };
        },
        async close() { closed++; },
      };
    },
  } as unknown as BrowserContext;
  return { context, closed: () => closed };
}

test("IP check validates IPv4/IPv6 and closes its temporary page", async () => {
  for (const ip of ["203.0.113.7", "2001:db8::7"]) {
    const fixture = mockContext({ ip });
    assert.equal(await checkProxyIP(fixture.context), ip);
    assert.equal(fixture.closed(), 1);
  }
});

test("IP check rejects network, HTTP and response failures without credential leakage", async () => {
  for (const options of [{ fail: true }, { statusOK: false }, { ip: "not-an-ip" }, { ip: null }, { ip: 123 }]) {
    const fixture = mockContext(options);
    await assert.rejects(checkProxyIP(fixture.context), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Вход на площадку отменён/);
      assert.doesNotMatch(error.message, /secret-password/);
      return true;
    });
    assert.equal(fixture.closed(), 1);
  }
});

test("real Chromium contexts use separate authenticated HTTP proxies", async (t) => {
  const executablePath = process.env["CHROMIUM_PATH"] || chromium.executablePath();
  try { await access(executablePath); }
  catch {
    if (process.env["REQUIRE_BROWSER_TESTS"] === "1") throw new Error("Install Chromium or set CHROMIUM_PATH");
    t.skip("Chromium executable is unavailable; install with playwright-core or set CHROMIUM_PATH"); return;
  }

  async function startProxy(label: string, password: string) {
    const seen: string[] = [];
    const expected = `Basic ${Buffer.from(`tester:${password}`).toString("base64")}`;
    const server = createServer((req, res) => {
      if (req.headers["proxy-authorization"] !== expected) {
        res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="test-proxy"' });
        res.end();
        return;
      }
      seen.push(req.url ?? "");
      res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" });
      res.end(label);
    });
    // Chromium's background HTTPS requests must never access an external host.
    server.on("connect", (_req, socket) => socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    return {
      proxy: { server: `http://127.0.0.1:${address.port}`, username: "tester", password },
      seen,
      async close() {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }
  const first = await startProxy("proxy-one", "first-password");
  const second = await startProxy("proxy-two", "second-password");
  let browser;
  try {
    try {
      browser = await chromium.launch({
        executablePath, headless: true, proxy: CLOSED_PROXY,
        args: ["--no-sandbox", "--disable-background-networking"],
      });
    } catch (error) {
      if (process.env["REQUIRE_BROWSER_TESTS"] !== "1" && error instanceof Error && /socket\(\) failed: Operation not permitted/.test(error.message)) {
        t.skip("Runtime forbids Chromium's process singleton socket; routing smoke not executed");
        return;
      }
      throw error;
    }
    const a = await browser.newContext({ proxy: first.proxy });
    const b = await browser.newContext({ proxy: second.proxy });
    const pageA = await a.newPage();
    const pageB = await b.newPage();
    // .invalid has no public destination. Only local proxy fixtures can answer.
    const [responseA, responseB] = await Promise.all([
      pageA.goto("http://fixture.invalid/first", { timeout: 8000 }),
      pageB.goto("http://fixture.invalid/second", { timeout: 8000 }),
    ]);
    assert.equal(await responseA?.text(), "proxy-one");
    assert.equal(await responseB?.text(), "proxy-two");
    assert.ok(first.seen.includes("http://fixture.invalid/first"));
    assert.ok(second.seen.includes("http://fixture.invalid/second"));
    assert.ok(!first.seen.includes("http://fixture.invalid/second"));
    assert.ok(!second.seen.includes("http://fixture.invalid/first"));
    await a.close();
    await b.close();
  } finally {
    await browser?.close();
    await first.close();
    await second.close();
  }
});

test("BrowserSession refuses to create an unproxied context", async () => {
  const { BrowserSession, BotError } = await import("../src/adapter/browser-session.js");
  let opened = false;
  const browser = {
    async newContext() { opened = true; throw new Error("must not be called"); },
  } as unknown as import("playwright-core").Browser;
  const session = new BrowserSession(browser, "http://owned.test");
  await assert.rejects(session.open({ login: "test", password: "secret" }), (error: unknown) => {
    assert.ok(error instanceof BotError);
    assert.equal(error.fatal, true);
    return true;
  });
  assert.equal(opened, false);
});

test("BrowserSession closes a failed proxy context before target navigation or login", async () => {
  const { BrowserSession, BotError } = await import("../src/adapter/browser-session.js");
  const visited: string[] = [];
  let closed = false;
  let pageCount = 0;
  const proxy = { server: "http://proxy.test:3128", username: "test", password: "secret" };
  const context = {
    async newPage() {
      pageCount++;
      return {
        async goto(url: string) { visited.push(url); throw new Error("proxy is down"); },
        async close() {},
      };
    },
    async close() { closed = true; },
  };
  const browser = {
    async newContext(options: { proxy: unknown }) {
      assert.deepEqual(options.proxy, { ...proxy, bypass: "<-loopback>" });
      return context;
    },
  } as unknown as import("playwright-core").Browser;
  const session = new BrowserSession(browser, "http://owned.test", {}, proxy);
  await assert.rejects(session.open({ login: "test", password: "secret" }), BotError);
  assert.deepEqual(visited, ["https://api.ipify.org/?format=json"]);
  assert.equal(pageCount, 1);
  assert.equal(closed, true);
  assert.equal(session.exitIP, null);
});
