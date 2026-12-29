import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { access, mkdtemp, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { availablePort, eventually, nodeProcess, runNode, stopProcess } from "./e2e/process.js";

type Control = { running: boolean; paused: boolean; streamVersion: number; codes: { id: number; name: string }[]; runtime: { online: number; contexts: number; browsers: number; queued: number; joining: number } };
type BotRow = { id: number; name: string; password: string; status: string; error?: string };
type ChatRow = { u: string; m: string; bot: boolean };
type LogRow = { kind: string; who: string; m: string };

/**
 * Opt-in integration test. It creates and removes a new random database; it
 * never truncates the supplied database or calls an external streaming site.
 * PostgreSQL, HTTP APIs, proxy authentication and Chromium are all real.
 * The local proxy's TEST-NET IP reply proves routing, not public egress identity.
 */
test("real main backend: PostgreSQL, two proxied Chromium accounts, email code, chat and reconnect", {
  skip: process.env.REQUIRE_BACKEND_E2E !== "1" ? "Set REQUIRE_BACKEND_E2E=1 and a local TEST_DATABASE_URL to run the real backend" : false,
  timeout: 180_000,
}, async t => {
  const cleanup: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const close of cleanup.reverse()) { try { await close(); } catch (error) { errors.push(error); } }
    if (errors.length) throw new AggregateError(errors, "Real-backend test cleanup failed");
  });
  const supplied = process.env.TEST_DATABASE_URL;
  assert.ok(supplied, "TEST_DATABASE_URL must point to a local PostgreSQL role with CREATEDB permission");
  const adminURL = new URL(supplied);
  assert.ok(["postgres:", "postgresql:"].includes(adminURL.protocol), "A PostgreSQL URL is required");
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(adminURL.hostname), "The destructive-test database host must be loopback");
  const { default: pg } = await import("pg");
  const { default: bcrypt } = await import("bcryptjs");
  const { chromium } = await import("playwright-core");
  const { createLabApp } = await import("../src/lab/app.js");
  const { createLocalTestProxy } = await import("../src/local/test-proxy.js");
  const executablePath = process.env.CHROMIUM_PATH || chromium.executablePath();
  await access(executablePath); // Required test fails, never silently skips an unavailable browser.
  const serverDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const scratch = await mkdtemp(join(tmpdir(), "bots-backend-e2e-"));
  cleanup.push(() => rm(scratch, { recursive: true, force: true }));
  const database = `bots_e2e_${randomBytes(8).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminURL.href, connectionTimeoutMillis: 5000 });
  await admin.connect();
  let dbCreated = false;
  cleanup.push(async () => {
    try { if (dbCreated) await admin.query(`drop database "${database}" with (force)`); }
    finally { await admin.end(); }
  });
  await admin.query(`create database "${database}"`);
  dbCreated = true;
  const dbURL = new URL(adminURL.href);
  dbURL.pathname = `/${database}`;

  const controlToken = randomBytes(24).toString("hex");
  const lab = createLabApp({ browserTest: { controlToken, emailCode: "246810", emailUsers: ["mailbot"] } });
  const labOrigin = await lab.app.listen({ host: "127.0.0.1", port: 0 });
  cleanup.push(async () => { lab.analysis.dispose(); await lab.runner.close(); await lab.app.close(); });
  const proxies = await Promise.all([
    createLocalTestProxy({ targetOrigin: labOrigin, username: "route-one", password: "only-local-proxy-one", exitIP: "192.0.2.11" }),
    createLocalTestProxy({ targetOrigin: labOrigin, username: "route-two", password: "only-local-proxy-two", exitIP: "192.0.2.12" }),
  ]);
  cleanup.push(async () => { await Promise.all(proxies.map(proxy => proxy.close())); });
  const apiPort = await availablePort();
  const origin = `http://127.0.0.1:${apiPort}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env, DATABASE_URL: dbURL.href,
    BOT_SECRET: randomBytes(32).toString("hex"), JWT_SECRET: randomBytes(32).toString("hex"),
    PORT: String(apiPort), HOST: "127.0.0.1", CORS_ORIGIN: origin, CHROMIUM_PATH: executablePath, HEADLESS: "1",
    PROXY_FILE: join(scratch, "no-file-proxies.json"), IP_CHECK_URL: labOrigin + "/test/egress",
    AI_API_KEY: "", ASR_API_KEY: "", AI_BASE_URL: "", ASR_BASE_URL: "",
    JOIN_MIN_MS: "25", JOIN_CONCURRENCY: "2", MAX_BROWSERS: "1", CONTEXTS_PER_BROWSER: "2", MAX_ACTIVE_BOTS: "2",
    HEALTH_INTERVAL_MS: "1000", HEALTH_FAILURES: "1",
  };
  await runNode(["--import", "tsx", "scripts/migrate.ts"], serverDir, env);
  // Re-running migrations must be harmless on a real database.
  await runNode(["--import", "tsx", "scripts/migrate.ts"], serverDir, env);
  const db = new pg.Client({ connectionString: dbURL.href, connectionTimeoutMillis: 5000 });
  await db.connect();
  cleanup.push(() => db.end());
  const moderatorPassword = randomBytes(18).toString("base64url");
  await db.query("insert into moderators(login,password_hash,role) values($1,$2,'owner')", ["local-owner", await bcrypt.hash(moderatorPassword, 4)]);
  assert.ok((await db.query("select name from _migrations")).rows.some(row => row.name === "003_proxies.sql"));

  const main = nodeProcess(["--import", "tsx", "src/index.ts"], serverDir, env);
  cleanup.push(() => stopProcess(main.child, main.exited));
  let failureDetails: () => Promise<unknown> = async () => null;
  try {
    await eventually("main API startup", async () => {
      if (main.child.exitCode !== null) throw new Error(`API exited ${main.child.exitCode}: ${main.output()}`);
      const response = await fetch(origin + "/health", { signal: AbortSignal.timeout(1000) });
      return response.ok;
    }, Boolean, 15_000);

    let bearer = "";
    async function request<T = unknown>(path: string, method = "GET", body?: unknown, expected = 200, authenticated = true): Promise<T> {
      const response = await fetch(origin + path, {
        method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(authenticated && bearer ? { authorization: `Bearer ${bearer}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(25_000),
      });
      const result = await response.json();
      assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(result).slice(0, 2000)}`);
      return result as T;
    }
    async function labRequest<T = unknown>(path: string, method = "GET", body?: unknown, expected = 200): Promise<T> {
      const response = await fetch(labOrigin + path, {
        method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), authorization: `Bearer ${controlToken}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
      });
      const result = await response.json();
      assert.equal(response.status, expected, `Lab ${path}: ${JSON.stringify(result)}`);
      return result as T;
    }
    await request("/control/state", "GET", undefined, 401, false);
    await request("/auth/login", "POST", { login: "local-owner", password: "wrong-password" }, 401, false);
    const login = await request<{ token: string }>("/auth/login", "POST", { login: "local-owner", password: moderatorPassword }, 200, false);
    bearer = login.token;
    failureDetails = async () => ({
      bots: await request("/data/bots"), log: await request("/data/log?limit=30"), lab: await labRequest("/test/control/state"),
      proxies: proxies.map(proxy => proxy.requests.slice(-5)),
    });
    assert.ok(bearer);
    assert.equal((await request<{ role: string }>("/auth/me")).role, "owner");

    const accounts = [
      { id: 101, name: "plainbot", login: "plainbot", password: "only-local-plainbot" },
      { id: 102, name: "mailbot", login: "mailbot", password: "only-local-mailbot" },
    ];
    for (const account of accounts) await labRequest("/api/accounts", "POST", { username: account.login, password: account.password }, 201);
    await request("/data/bots", "PUT", accounts.map(account => ({ ...account, group: "manual", trait: "", status: "offline", activity: 0, length: "short", delayMin: 0, delayMax: 0 })));
    for (const [index, account] of accounts.entries()) await request(`/data/proxies/${account.id}`, "PUT", proxies[index]!.proxy);
    await request("/data/settings/selectors", "PUT", { value: { [new URL(labOrigin).host]: {
      login: "#test-login", password: "#test-password", submit: "#test-submit", chatInput: "#test-message",
      chatItem: "#test-messages li", chatOwnItem: '#test-messages li[data-own="true"]', healthUrl: "/test/api/health",
      healthTimeoutMs: 3000, sendTimeoutMs: 5000,
    } } });
    await request("/data/settings/stream", "PUT", { value: labOrigin + "/test/stream" });
    await request("/data/settings/auto", "PUT", { value: { on: false } });
    await request("/data/settings/questions", "PUT", { value: { on: false } });
    const publicBots = await request<BotRow[]>("/data/bots");
    assert.ok(publicBots.every(bot => bot.password === "••••••"));
    const encrypted = (await db.query("select password_enc from bots")).rows;
    assert.ok(encrypted.every(row => !accounts.some(account => row.password_enc === account.password)));
    const publicProxies = JSON.stringify(await request("/data/proxies"));
    assert.ok(!publicProxies.includes("only-local-proxy"));
    const analysis = await request<{ active: boolean; aiReady: boolean; visionReady: boolean; speechReady: boolean }>("/analysis/state");
    assert.equal(analysis.aiReady, false); assert.equal(analysis.visionReady, false); assert.equal(analysis.speechReady, false);

    await request("/control/start", "POST", {});
    await eventually("manual email-code request", () => request<Control>("/control/state"), state => state.codes.some(code => code.id === 102));
    await request("/control/code", "POST", { botId: 102, code: "246810" });
    const online = await eventually("both real browser accounts online", () => request<Control>("/control/state"), state => state.runtime.online === 2);
    assert.equal(online.runtime.contexts, 2);
    assert.equal(online.runtime.browsers, 1);
    assert.deepEqual(online.codes, []);
    assert.ok((await request<BotRow[]>("/data/bots")).every(bot => bot.status === "online"));
    await request("/analysis/server/start", "POST", { audio: false, streamVersion: online.streamVersion }, 409);
    const unavailableAnalysis = await request<{ active: boolean; source: string | null; server: { enabled: boolean; status: string } }>("/analysis/state");
    assert.equal(unavailableAnalysis.active, false);
    assert.equal(unavailableAnalysis.source, null);
    assert.equal(unavailableAnalysis.server.enabled, false);
    assert.equal(unavailableAnalysis.server.status, "off");
    assert.equal((await request<Control>("/control/state")).runtime.online, 2, "missing AI keys must not stop connected bots");

    for (const [index, proxy] of proxies.entries()) {
      assert.ok(proxy.requests.some(row => row.url.includes("/test/egress")), `Proxy ${index + 1} must carry IP check`);
      assert.ok(proxy.requests.some(row => row.url.includes("/test/stream")), `Proxy ${index + 1} must carry the browser page, including loopback`);
    }
    await eventually("same-origin API health travels through each assigned proxy", async () => proxies.every(proxy => proxy.requests.some(row => row.method === "CONNECT")), Boolean, 5000);
    const logs = await request<LogRow[]>("/data/log?limit=100");
    assert.ok(logs.some(row => row.who === "plainbot" && row.m.includes("192.0.2.11")));
    assert.ok(logs.some(row => row.who === "mailbot" && row.m.includes("192.0.2.12")));

    const firstText = `Первое сообщение ${database}`;
    const secondText = `Сообщение после кода ${database}`;
    assert.equal((await request<{ confirmed: boolean }>("/control/say", "POST", { botId: 101, text: firstText })).confirmed, true);
    assert.equal((await request<{ confirmed: boolean }>("/control/say", "POST", { botId: 102, text: secondText })).confirmed, true);
    const read = await eventually("browser chat reader reaches the main panel API", () => request<ChatRow[]>("/data/chat"), rows => rows.some(row => row.u === "plainbot" && row.m === firstText) && rows.some(row => row.u === "mailbot" && row.m === secondText));
    assert.ok(read.filter(row => row.m === firstText || row.m === secondText).every(row => row.bot));
    assert.equal(read.filter(row => row.m === firstText).length, 1, "an existing chat row is read only once");
    assert.equal(read.filter(row => row.m === secondText).length, 1, "the new chat row is read only once");
    const recorded = (await db.query("select text from log where type='msg' order by id")).rows;
    assert.deepEqual(recorded.map(row => row.text), [firstText, secondText]);

    await request("/control/pause", "POST", {});
    await request("/control/say", "POST", { botId: 101, text: "must-not-be-sent-during-pause" }, 409);
    const paused = await request<Control>("/control/state");
    assert.equal(paused.paused, true); assert.equal(paused.runtime.contexts, 2);
    await request("/control/resume", "POST", {});
    await labRequest("/test/control/expire", "POST", { username: "plainbot" });
    await eventually("session expiry detected by real health endpoint", () => request<LogRow[]>("/data/log?limit=100"), rows => rows.some(row => row.who === "plainbot" && row.m.includes("Соединение потеряно")));
    await eventually("browser reconnect after session expiry", () => request<Control>("/control/state"), state => state.runtime.online === 2);
    const recoveredText = `Сообщение после переподключения ${database}`;
    assert.equal((await request<{ confirmed: boolean }>("/control/say", "POST", { botId: 101, text: recoveredText })).confirmed, true);

    // PostgreSQL lock is real: a second API process cannot run this account set.
    const secondPort = await availablePort();
    const second = nodeProcess(["--import", "tsx", "src/index.ts"], serverDir, { ...env, PORT: String(secondPort) });
    try {
      await eventually("second API startup", async () => (await fetch(`http://127.0.0.1:${secondPort}/health`, { signal: AbortSignal.timeout(1000) })).ok, Boolean, 15_000);
      const response = await fetch(`http://127.0.0.1:${secondPort}/control/start`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(10_000) });
      assert.equal(response.status, 409);
      assert.match((await response.json() as { error: string }).error, /другой сервер/);
    } finally { await stopProcess(second.child, second.exited); }
    assert.equal((await request<Control>("/control/state")).runtime.online, 2);

    const stopped = await request<Control>("/control/stop", "POST", {});
    assert.equal(stopped.running, false); assert.deepEqual(stopped.codes, []);
    assert.equal(stopped.runtime.contexts, 0); assert.equal(stopped.runtime.browsers, 0);
    assert.ok((await request<BotRow[]>("/data/bots")).every(bot => bot.status === "offline"));
    await request("/control/say", "POST", { botId: 101, text: "must-not-be-sent-after-stop" }, 409);
    const released = await db.query("select pg_try_advisory_lock(831200) as ok");
    assert.equal(released.rows[0].ok, true);
    await db.query("select pg_advisory_unlock(831200)");

    // Restart is deliberately interrupted while an account waits for its code.
    await request("/control/start", "POST", {});
    await eventually("new code request after restart", () => request<Control>("/control/state"), state => state.codes.some(code => code.id === 102));
    await request("/data/settings/stream", "PUT", { value: "" });
    const cleared = await request<Control>("/control/state");
    assert.equal(cleared.running, false); assert.deepEqual(cleared.codes, []);
    assert.equal(cleared.runtime.contexts, 0); assert.equal(cleared.runtime.browsers, 0);
    await request("/control/code", "POST", { botId: 102, code: "246810" }, 409);
    const labState = await labRequest<{ messages: { text: string }[] }>("/api/state");
    assert.ok(!labState.messages.some(row => row.text.startsWith("must-not-be-sent")));
    assert.deepEqual(labState.messages.map(row => row.text), [firstText, secondText, recoveredText]);
    await stopProcess(main.child, main.exited);
    assert.equal((await main.exited).code, 0, "The main server must finish graceful shutdown successfully");
    t.diagnostic("Real PostgreSQL migrations/auth/storage/lease, real Chromium contexts through two authenticated loopback proxies, manual email-code entry, confirmed chat/read, pause, reconnect, stop and source-clear passed. No AI requests or external sites were used; test IP replies are not public proxy addresses.");
  } catch (error) {
    t.diagnostic(`Failure state: ${JSON.stringify(await failureDetails().catch(() => "API unavailable"))}`);
    t.diagnostic(`Main API tail (test credentials only): ${main.output().slice(-8000)}`);
    throw error;
  }
});
