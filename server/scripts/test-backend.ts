import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile, access, readdir } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { chromium } from "playwright-core";

/** Start an isolated real PostgreSQL cluster, run real-browser checks, remove it. */
async function pgDirectory() {
  if (process.env.PG_BIN) return process.env.PG_BIN;
  const versions = await readdir("/usr/lib/postgresql").catch(() => [] as string[]);
  for (const version of versions.sort((a, b) => Number(b) - Number(a))) {
    const directory = join("/usr/lib/postgresql", version, "bin");
    try { await access(join(directory, "postgres")); await access(join(directory, "initdb")); return directory; } catch { /* Try the next installed version. */ }
  }
  throw new Error("Install PostgreSQL server binaries or set PG_BIN to the directory containing postgres and initdb");
}

function start(command: string, args: string[], env: NodeJS.ProcessEnv, inherit = false) {
  const child = spawn(command, args, { cwd: serverDir, env, detached: process.platform !== "win32", stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"] });
  let output = "";
  const remember = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-16_000); };
  child.stdout?.on("data", remember); child.stderr?.on("data", remember);
  const done = new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
  void done.catch(() => undefined);
  return { child, done, output: () => output };
}

function signalGroup(child: ChildProcess | undefined, signal: NodeJS.Signals) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  try { if (process.platform === "win32") child.kill(signal); else process.kill(-child.pid, signal); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}

async function close(process: ReturnType<typeof start> | undefined, signal: NodeJS.Signals) {
  if (!process) return;
  signalGroup(process.child, signal);
  const timeout = setTimeout(() => signalGroup(process.child, "SIGKILL"), 8_000);
  timeout.unref();
  try { await process.done; } finally { clearTimeout(timeout); }
}

const serverDir = dirname(dirname(fileURLToPath(import.meta.url)));
const pgBin = await pgDirectory();
const browser = process.env.CHROMIUM_PATH || chromium.executablePath();
await access(browser);
const folder = await mkdtemp(join(tmpdir(), "bots-real-backend-"));
const cluster = join(folder, "postgres");
const passwordFile = join(folder, "password");
const password = randomBytes(24).toString("base64url");
await writeFile(passwordFile, password + "\n", { mode: 0o600 });
let database: ReturnType<typeof start> | undefined;
let checks: ReturnType<typeof start> | undefined;
let cancelled = false;
const cancel = () => { cancelled = true; signalGroup(checks?.child, "SIGTERM"); };
process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
try {
  const initialize = start(join(pgBin, "initdb"), ["-D", cluster, "-U", "e2e_admin", "--auth=scram-sha-256", "--pwfile=" + passwordFile, "--encoding=UTF8", "--locale=C",
    ...(process.env.PG_SHAREDIR ? ["-L", process.env.PG_SHAREDIR] : [])], process.env);
  if (await initialize.done !== 0) throw new Error(`PostgreSQL initialization failed: ${initialize.output()}`);
  if (cancelled) throw new Error("Backend checks cancelled");
  const socket = createServer();
  socket.listen(0, "127.0.0.1"); await once(socket, "listening");
  const address = socket.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate a local PostgreSQL port");
  const port = address.port;
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  database = start(join(pgBin, "postgres"), ["-D", cluster, "-h", "127.0.0.1", "-p", String(port), "-c", "unix_socket_directories=", "-c", "max_connections=50"], process.env);
  const url = `postgres://e2e_admin:${password}@127.0.0.1:${port}/postgres`;
  let ready = false;
  const deadline = performance.now() + 15_000;
  while (!ready && performance.now() < deadline && !cancelled) {
    if (database.child.exitCode !== null) throw new Error(`PostgreSQL stopped during startup: ${database.output()}`);
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 500 });
    try { await client.connect(); await client.query("select 1"); ready = true; }
    catch { await delay(100); }
    finally { await client.end().catch(() => undefined); }
  }
  if (!ready) throw new Error(`PostgreSQL did not become ready: ${database.output()}`);
  console.log("Temporary PostgreSQL is ready. Running real main-API and Chromium checks; no AI keys are used.");
  checks = start(process.execPath, ["--import", "tsx", "--test", "tests/backend-e2e.test.ts", "tests/proxies.test.ts", "tests/browser-media.test.ts"], {
    ...process.env, TEST_DATABASE_URL: url, REQUIRE_BACKEND_E2E: "1", REQUIRE_BROWSER_TESTS: "1", CHROMIUM_PATH: browser,
    AI_API_KEY: "", ASR_API_KEY: "",
  }, true);
  const code = await checks.done;
  process.exitCode = cancelled ? 1 : code;
  if (!code && !cancelled) console.log("Real backend checks passed. Removing the temporary database cluster.");
} finally {
  await close(checks, "SIGTERM");
  await close(database, "SIGINT");
  process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel);
  await rm(folder, { recursive: true, force: true });
}
