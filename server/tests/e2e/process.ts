import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

/** Reserve a loopback port briefly; the child binds immediately after release. */
export async function availablePort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No local port available");
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return address.port;
}

export function nodeProcess(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const record = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-32_000); };
  child.stdout?.on("data", record);
  child.stderr?.on("data", record);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  // Install a handler immediately, including when a startup error precedes the caller's await.
  void exited.catch(() => undefined);
  return { child, exited, output: () => output };
}

export async function runNode(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const process = nodeProcess(args, cwd, env);
  const outcome = await process.exited;
  if (outcome.code !== 0) throw new Error(`Node command ${args.at(-1)} failed (${outcome.code ?? outcome.signal}): ${process.output()}`);
  return process.output();
}

export async function stopProcess(child: ChildProcess, exited: Promise<unknown>) {
  if (child.exitCode !== null || child.signalCode !== null) { await exited; return; }
  child.kill("SIGTERM");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 8_000);
  timeout.unref();
  try { await exited; } finally { clearTimeout(timeout); }
}

export async function eventually<T>(label: string, read: () => Promise<T>, ready: (value: T) => boolean, timeout = 35_000): Promise<T> {
  const end = performance.now() + timeout;
  let last: T | undefined;
  let failure: unknown;
  do {
    try { last = await read(); if (ready(last)) return last; failure = undefined; }
    catch (error) { failure = error; }
    await delay(200);
  } while (performance.now() < end);
  throw new Error(`${label}: condition was not met in ${timeout} ms; last=${JSON.stringify(last)}${failure instanceof Error ? `; ${failure.message}` : ""}`);
}
