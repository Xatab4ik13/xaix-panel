/**
 * Isolated local development stack with real PostgreSQL and Chromium.
 * It never reads server/.env or connects to an externally supplied DATABASE_URL.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { access, chmod, mkdir, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { closeSync, openSync } from "node:fs";
import { constants } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import pg from "pg";
import { chromium } from "playwright-core";
import { createLocalTestProxy } from "../src/local/test-proxy.js";

type Secrets = { version: 1; databasePassword: string; jwtSecret: string; botSecret: string; adminPassword: string; botPassword: string; proxyPasswords: [string, string]; controlToken: string };
type Service = { name: string; child: ChildProcess; exited: boolean; log: string };
const here = dirname(fileURLToPath(import.meta.url));
const serverDir = await findServerDir();
const rootDir = dirname(serverDir);
const runtimeDir = resolve(process.env.STACK_DATA_DIR || join(rootDir, ".local", "runtime"));
const dataDir = join(runtimeDir, "postgres");
const logsDir = join(runtimeDir, "logs");
const lockFile = join(runtimeDir, "stack.pid");
const markerFile = join(runtimeDir, "owner.json");
const abort = new AbortController();
const services: Service[] = [];
const proxies: Awaited<ReturnType<typeof createLocalTestProxy>>[] = [];
const apiPort = port("STACK_API_PORT", 4000), labPort = port("STACK_LAB_PORT", 4100);
const webPort = port("STACK_WEB_PORT", 8080), databasePort = port("STACK_PG_PORT", 55432);
const apiOrigin = `http://127.0.0.1:${apiPort}`, labOrigin = `http://127.0.0.1:${labPort}`, webOrigin = `http://127.0.0.1:${webPort}`;
const playbackMediaDirectory = resolve(process.env.PLAYBACK_MEDIA_DIR || join(rootDir, ".local", "playback-media"));
const hasPlaybackMedia = await access(join(playbackMediaDirectory, "profiles.json")).then(() => true, () => false);
const playbackPort = hasPlaybackMedia ? port("STACK_PLAYBACK_PORT", 4101) : null;
const playbackOrigin = playbackPort === null ? null : `http://127.0.0.1:${playbackPort}`;
let stopping: Promise<void> | undefined, locked = false;
let completedStartup = false;

function port(name: string, fallback: number) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < 1024 || value > 65535) throw new Error(`${name}: нужен порт от 1024 до 65535`);
  return value;
}

async function findServerDir() {
  for (const candidate of [resolve(here, ".."), resolve(here, "../..")]) {
    try { if (JSON.parse(await readFile(join(candidate, "package.json"), "utf8")).name === "bots-server") return candidate; } catch { /* Try the source or compiled location. */ }
  }
  throw new Error("Не найдена директория server/");
}

const exists = (path: string) => access(path).then(() => true, () => false);
const token = () => randomBytes(24).toString("hex");
function checkActive() {
  abort.signal.throwIfAborted();
  const failed = services.find(service => service.exited);
  if (failed) throw new Error(`${failed.name} завершился. Диагностика: ${failed.log}`);
}

async function executable(path: string, label: string) {
  try { await access(path, constants.X_OK); } catch { throw new Error(`${label} не найден: ${path}`); }
  return path;
}

async function postgresBin() {
  if (process.env.PG_BIN) return resolve(process.env.PG_BIN);
  let versions: string[] = [];
  try { versions = (await readdir("/usr/lib/postgresql")).sort((a, b) => Number(b) - Number(a)); } catch { /* Portable installations can use PG_BIN. */ }
  for (const version of versions) {
    const path = `/usr/lib/postgresql/${version}/bin`;
    if (await exists(join(path, "initdb"))) return path;
  }
  throw new Error("PostgreSQL не установлен. Установите сервер PostgreSQL или укажите PG_BIN — каталог с initdb и postgres.");
}

async function reserveRuntime() {
  const alreadyExists = await exists(runtimeDir);
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  if (!await exists(markerFile)) {
    if (alreadyExists && (await readdir(runtimeDir)).length) throw new Error("STACK_DATA_DIR содержит чужие файлы. Выберите пустую директорию для локального стенда.");
    await writeFile(markerFile, JSON.stringify({ application: "first-page-studio-local-stack", version: 1 }), { flag: "wx", mode: 0o600 });
  }
  const marker = JSON.parse(await readFile(markerFile, "utf8"));
  if (marker.application !== "first-page-studio-local-stack" || marker.version !== 1) throw new Error("Директория не принадлежит локальному стенду");
  await chmod(runtimeDir, 0o700);
  if (await exists(lockFile)) {
    const previousPid = Number((await readFile(lockFile, "utf8")).trim());
    if (!Number.isSafeInteger(previousPid) || previousPid < 1) throw new Error("Повреждён stack.pid; проверьте локальную директорию вручную.");
    let alive = true;
    try { process.kill(previousPid, 0); } catch (error) { alive = (error as NodeJS.ErrnoException).code !== "ESRCH"; }
    if (alive) throw new Error("Локальный стенд уже запущен. Остановите его перед повторным запуском.");
    await rm(lockFile);
  }
  const lock = await open(lockFile, "wx", 0o600);
  await lock.writeFile(String(process.pid));
  await lock.close();
  locked = true;
  await mkdir(logsDir, { recursive: true, mode: 0o700 });
}

async function loadSecrets(): Promise<Secrets> {
  const file = join(runtimeDir, "secrets.json");
  if (await exists(file)) {
    const value = JSON.parse(await readFile(file, "utf8")) as Secrets;
    const fields = [value.databasePassword, value.jwtSecret, value.botSecret, value.adminPassword, value.botPassword, value.controlToken, ...(value.proxyPasswords ?? [])];
    if (value.version !== 1 || value.proxyPasswords?.length !== 2 || fields.some(item => typeof item !== "string" || item.length < 24) || !/^[a-f0-9]{64}$/.test(value.botSecret)) {
      throw new Error("Файл локальных секретов повреждён; существующие ключи не перезаписаны.");
    }
    await chmod(file, 0o600);
    return value;
  }
  if (await exists(join(dataDir, "PG_VERSION"))) throw new Error("База существует, но её секреты отсутствуют. Автоматическая замена паролей отменена.");
  const value: Secrets = { version: 1, databasePassword: token(), jwtSecret: token(), botSecret: randomBytes(32).toString("hex"), adminPassword: token(), botPassword: token(), proxyPasswords: [token(), token()], controlToken: token() };
  await writeFile(file, JSON.stringify(value, null, 2), { flag: "wx", mode: 0o600 });
  return value;
}

async function ensureFreePorts() {
  const ports = [apiPort, labPort, webPort, databasePort, ...(playbackPort === null ? [] : [playbackPort])];
  if (new Set(ports).size !== ports.length) throw new Error("Порты API, площадок, пульта и PostgreSQL должны различаться.");
  for (const number of ports) await new Promise<void>((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", () => reject(new Error(`Порт ${number} занят. Остановите прежний локальный процесс или измените STACK_*_PORT.`)));
    server.listen({ host: "127.0.0.1", port: number, exclusive: true }, () => server.close(error => error ? reject(error) : resolvePromise()));
  });
}

function start(name: string, command: string, args: string[], env: NodeJS.ProcessEnv, cwd = serverDir) {
  checkActive();
  const log = join(logsDir, `${name}.log`), fd = openSync(log, "a", 0o600);
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  const service: Service = { name, child, log, exited: false };
  services.push(service);
  child.once("error", () => { service.exited = true; if (completedStartup) void shutdown(1); });
  child.once("exit", () => {
    service.exited = true;
    if (completedStartup && !stopping) {
      console.error(`${name} завершился; останавливаю остальные процессы. Диагностика: ${log}`);
      void shutdown(1);
    }
  });
  return service;
}

async function command(command: string, args: string[], env: NodeJS.ProcessEnv, name: string, timeoutMs = 60_000) {
  checkActive();
  const log = join(logsDir, `${name}.log`), fd = openSync(log, "a", 0o600);
  const child = spawn(command, args, { cwd: serverDir, env, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  await new Promise<void>((resolvePromise, reject) => {
    let forced: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      if (forced) return;
      child.kill("SIGTERM");
      forced = setTimeout(() => child.kill("SIGKILL"), 10_000);
    };
    abort.signal.addEventListener("abort", cancel, { once: true });
    const timeout = setTimeout(cancel, timeoutMs);
    child.once("error", () => { clearTimeout(timeout); clearTimeout(forced); abort.signal.removeEventListener("abort", cancel); reject(new Error(`Не удалось выполнить ${name}. Диагностика: ${log}`)); });
    child.once("exit", code => {
      clearTimeout(timeout); clearTimeout(forced); abort.signal.removeEventListener("abort", cancel);
      if (code === 0) resolvePromise(); else reject(new Error(`${name} завершился с ошибкой. Диагностика: ${log}`));
    });
  });
  checkActive();
}

async function waitFor(label: string, ready: () => Promise<boolean>, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    checkActive();
    if (await ready()) return;
    await new Promise(resolvePromise => setTimeout(resolvePromise, 200));
  }
  throw new Error(`${label} не стал готов за ${timeout / 1000} секунд. Проверьте ${logsDir}.`);
}

async function http<T>(origin: string, path: string, method = "GET", body?: unknown, bearer?: string): Promise<T> {
  checkActive();
  const response = await fetch(origin + path, {
    method, redirect: "error", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5_000)]),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`Локальный запрос ${method} ${path}: HTTP ${response.status}`);
  return await response.json() as T;
}

async function terminate(service: Service, signal: NodeJS.Signals = "SIGTERM") {
  if (service.exited || !service.child.pid) return;
  await new Promise<void>(resolvePromise => {
    let finished = false;
    const finish = () => { if (!finished) { finished = true; clearTimeout(timer); resolvePromise(); } };
    const timer = setTimeout(() => { service.child.kill("SIGKILL"); finish(); }, 15_000);
    service.child.once("exit", finish);
    service.child.kill(signal);
  });
}

function shutdown(code = 0) {
  if (stopping) return stopping;
  stopping = (async () => {
    abort.abort();
    for (const name of ["pult", "api", "playback", "lab"]) {
      const service = services.find(item => item.name === name);
      if (service) await terminate(service);
    }
    await Promise.allSettled(proxies.map(proxy => proxy.close()));
    const database = services.find(item => item.name === "postgres");
    if (database) await terminate(database, "SIGINT");
    if (locked) {
      await rm(lockFile, { force: true });
      await rm(join(runtimeDir, "state.json"), { force: true });
    }
    process.exitCode = code;
  })();
  return stopping;
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void shutdown());

try {
  if (process.getuid?.() === 0) throw new Error("Локальный PostgreSQL нужно запускать обычным пользователем, не root.");
  const pgBin = await postgresBin();
  const initdb = await executable(join(pgBin, "initdb"), "initdb");
  const postgres = await executable(join(pgBin, "postgres"), "postgres");
  const browser = await executable(process.env.CHROMIUM_PATH || chromium.executablePath(), "Chromium (укажите CHROMIUM_PATH)");
  await ensureFreePorts();
  await reserveRuntime();
  const secrets = await loadSecrets();
  const databaseUrl = `postgres://bots_local:${secrets.databasePassword}@127.0.0.1:${databasePort}/bots_local`;
  const adminUrl = databaseUrl.replace(/\/bots_local$/, "/postgres");
  const isolatedEnv: NodeJS.ProcessEnv = {
    ...process.env, DATABASE_URL: databaseUrl, JWT_SECRET: secrets.jwtSecret, BOT_SECRET: secrets.botSecret,
    HOST: "127.0.0.1", PORT: String(apiPort), LAB_PORT: String(labPort),
    CORS_ORIGIN: `${webOrigin},http://localhost:${webPort}`, CHROMIUM_PATH: browser,
    AI_API_KEY: "", ASR_API_KEY: "", HEADLESS: "1", PROXY_FILE: join(runtimeDir, "proxies.json"),
    LOCAL_BROWSER_TEST: "1", LOCAL_TEST_CONTROL_TOKEN: secrets.controlToken, LOCAL_LAB_ORIGIN: labOrigin,
    PLAYBACK_ALLOWED_ORIGINS: [labOrigin, playbackOrigin].filter(Boolean).join(","), PLAYBACK_ASSET_ORIGINS: "", PLAYBACK_PROXY_FILE: "", PLAYBACK_WORKERS_FILE: "",
    PLAYBACK_MEDIA_DIR: playbackMediaDirectory, PLAYBACK_FIXTURE_PORT: String(playbackPort ?? 4101),
    LOCAL_TEST_EMAIL_CODE: "246810", LOCAL_TEST_EMAIL_USERS: "mailbot",
    IP_CHECK_URL: `${labOrigin}/test/egress`, JOIN_MIN_MS: "100", HEALTH_INTERVAL_MS: "1000", HEALTH_FAILURES: "2",
  };
  // The isolated file is useful for diagnostics; it never overwrites server/.env.
  const envNames = ["DATABASE_URL", "JWT_SECRET", "BOT_SECRET", "HOST", "PORT", "LAB_PORT", "CORS_ORIGIN", "CHROMIUM_PATH", "AI_API_KEY", "ASR_API_KEY", "PROXY_FILE", "LOCAL_BROWSER_TEST", "LOCAL_TEST_CONTROL_TOKEN", "LOCAL_TEST_EMAIL_CODE", "LOCAL_TEST_EMAIL_USERS", "LOCAL_LAB_ORIGIN", "PLAYBACK_ALLOWED_ORIGINS", "PLAYBACK_ASSET_ORIGINS", "PLAYBACK_PROXY_FILE", "PLAYBACK_WORKERS_FILE", "PLAYBACK_MEDIA_DIR", "PLAYBACK_FIXTURE_PORT", "IP_CHECK_URL", "JOIN_MIN_MS", "HEALTH_INTERVAL_MS", "HEALTH_FAILURES"];
  await writeFile(join(runtimeDir, "server.env"), envNames.map(name => `${name}=${JSON.stringify(isolatedEnv[name] ?? "")}`).join("\n") + "\n", { mode: 0o600 });
  if (!await exists(join(dataDir, "PG_VERSION"))) {
    const passwordFile = join(runtimeDir, "postgres-password");
    await writeFile(passwordFile, secrets.databasePassword, { flag: "wx", mode: 0o600 });
    // Extracted Debian packages keep their shared data relative to usr/lib.
    const share = process.env.PG_SHAREDIR || resolve(pgBin, "../../../../share/postgresql", basename(dirname(pgBin)));
    const sharedData = await exists(join(share, "postgres.bki")) ? ["-L", share] : [];
    try { await command(initdb, [...sharedData, "-D", dataDir, "-U", "bots_local", "--auth-host=scram-sha-256", "--auth-local=scram-sha-256", `--pwfile=${passwordFile}`, "--encoding=UTF8", "--no-locale"], isolatedEnv, "initdb"); }
    finally { await rm(passwordFile, { force: true }); }
  }
  // TCP only also works in runtimes where Unix-domain sockets are unavailable.
  start("postgres", postgres, ["-D", dataDir, "-h", "127.0.0.1", "-p", String(databasePort), "-c", "unix_socket_directories="], isolatedEnv);
  await waitFor("PostgreSQL", async () => {
    const client = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 1000 });
    try { await client.connect(); await client.query("select 1"); return true; } catch { return false; } finally { await client.end().catch(() => undefined); }
  });
  const admin = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 2000 });
  try {
    await admin.connect();
    if (!(await admin.query("select 1 from pg_database where datname='bots_local'")).rowCount) await admin.query('create database "bots_local"');
  } finally { await admin.end(); }
  await command(process.execPath, ["--import", "tsx", "scripts/migrate.ts"], isolatedEnv, "migrate");
  const owner = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 2000 });
  try {
    await owner.connect();
    await owner.query("insert into moderators(login,password_hash,role) values ($1,$2,'owner') on conflict(login) do update set password_hash=excluded.password_hash", ["local-admin", await bcrypt.hash(secrets.adminPassword, 12)]);
  } finally { await owner.end(); }
  start("lab", process.execPath, ["--import", "tsx", "scripts/local-lab.ts"], isolatedEnv);
  await waitFor("Тестовая площадка", () => http<{ service: string }>(labOrigin, "/api/health").then(value => value.service === "first-page-local-lab", () => false));
  if (playbackOrigin) {
    start("playback", process.execPath, ["--import", "tsx", "scripts/playback-fixture.ts"], isolatedEnv);
    await waitFor("HLS-площадка", () => http<{ ttlMs: number; heartbeatMs: number }>(playbackOrigin, "/api/audience").then(value => value.ttlMs === 15000 && value.heartbeatMs === 3000, () => false));
  }
  for (let i = 0; i < 2; i++) proxies.push(await createLocalTestProxy({ targetOrigin: labOrigin, username: `local-proxy-${i + 1}`, password: secrets.proxyPasswords[i]!, exitIP: `198.51.100.${10 + i}` }));
  start("api", process.execPath, ["--import", "tsx", "src/index.ts"], isolatedEnv);
  await waitFor("Основной API", () => http<{ ok: boolean }>(apiOrigin, "/health").then(value => value.ok === true, () => false));
  const { token: session } = await http<{ token: string }>(apiOrigin, "/auth/login", "POST", { login: "local-admin", password: secrets.adminPassword });
  const existing = await http<Record<string, unknown>[]>(apiOrigin, "/data/bots", "GET", undefined, session);
  const samples = ["regularbot", "mailbot"].map((login, index) => ({ id: 91001 + index, name: index ? "Тест: код из письма" : "Тест: обычный вход", login, password: secrets.botPassword, group: "manual", trait: "", status: "offline", activity: 50, length: "short", delayMin: 1, delayMax: 3 }));
  for (const sample of samples) await http(labOrigin, "/api/accounts", "POST", { username: sample.login, password: sample.password });
  await http(apiOrigin, "/data/bots", "PUT", [...existing.filter(bot => !samples.some(sample => sample.id === bot.id)), ...samples], session);
  for (const [index, sample] of samples.entries()) await http(apiOrigin, `/data/proxies/${sample.id}`, "PUT", proxies[index]!.proxy, session);
  await http(apiOrigin, "/data/settings/stream", "PUT", { value: `${labOrigin}/test/stream` }, session);
  await http(apiOrigin, "/data/settings/selectors", "PUT", { value: { [new URL(labOrigin).host]: {
    login: "#test-login", password: "#test-password", submit: "#test-submit", chatInput: "#test-message", chatItem: "#test-messages li", chatOwnItem: '#test-messages li[data-own="true"]', healthUrl: "/test/api/health",
  } } }, session);
  await http(apiOrigin, "/data/settings/auto", "PUT", { value: { on: false } }, session);
  const credentialsFile = join(runtimeDir, "credentials.json");
  await writeFile(credentialsFile, JSON.stringify({ pult: webOrigin, login: "local-admin", password: secrets.adminPassword, testEmailCode: "246810", accounts: samples.map(({ id, login }) => ({ id, login })) }, null, 2), { mode: 0o600 });
  start("pult", process.execPath, [join(rootDir, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", String(webPort), "--strictPort"], { ...process.env, VITE_API_URL: apiOrigin }, rootDir);
  await waitFor("Пульт", async () => {
    try { return (await fetch(webOrigin, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]) })).ok; } catch { return false; }
  }, 60_000);
  await writeFile(join(runtimeDir, "state.json"), JSON.stringify({ startedAt: new Date().toISOString(), apiOrigin, labOrigin, playbackOrigin, webOrigin, databasePort, services: services.map(service => ({ name: service.name, pid: service.child.pid })), proxies: proxies.map(proxy => proxy.proxy.server) }, null, 2), { mode: 0o600 });
  checkActive(); completedStartup = true;
  console.log(`Основной пульт: ${webOrigin}`);
  console.log(`Основной API: ${apiOrigin}; тестовая трансляция: ${labOrigin}/test/stream`);
  if (playbackOrigin) console.log(`HLS-площадка для видеосессий: ${playbackOrigin}/watch?quality=360p`);
  console.log(`Реквизиты локального владельца: ${credentialsFile}`);
  console.log("Два тестовых аккаунта и локальные прокси подготовлены. Нажмите «Запуск» в пульте; тестовый код из письма: 246810.");
  console.log("ИИ отключён. Прокси проверяют локальную маршрутизацию и возвращают тестовые IP, не публичные адреса. Ctrl+C — остановка; база сохраняется.");
  if (process.env.STACK_VERIFY === "1") {
    console.log("Проверяю настоящий пульт и два браузерных аккаунта…");
    await command(process.execPath, ["--import", "tsx", "scripts/check-local-ui.ts", runtimeDir], isolatedEnv, "ui-check", 180_000);
    console.log(`Проверка пульта пройдена. Результат: ${join(runtimeDir, "ui-check.json")}. Серверы продолжают работать.`);
  }
  if (process.env.STACK_MEASURE === "1") {
    console.log("Измеряю ресурсы локального стенда: 1000 тестовых зрителей и два браузерных аккаунта…");
    await command(process.execPath, ["--import", "tsx", "scripts/measure-local-stack.ts", runtimeDir], { ...isolatedEnv, STACK_MEASUREMENT_ROOT_PID: String(process.pid) }, "load-check", 450_000);
    console.log(`Измерение пройдено. Отчёт: ${join(runtimeDir, "load-check.json")}. Серверы продолжают работать.`);
  }
} catch (error) {
  if (!abort.signal.aborted) console.error(error instanceof Error ? error.message : "Не удалось запустить локальный стенд");
  await shutdown(abort.signal.aborted ? 0 : 1);
}
