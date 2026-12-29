/** Short, repeatable load measurement of our isolated local stack on Linux. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

type Control = { running: boolean; codes: { id: number }[]; runtime: { online: number; contexts: number; browsers: number } };
type Lab = { viewers: { total: number; browser: number; synthetic: number } };
type Proc = { pid: number; parent: number; key: string; ticks: number; rss: number; pss: number | null };
const directory = resolve(process.argv[2] || "../.local/runtime");
const credentials = JSON.parse(await readFile(join(directory, "credentials.json"), "utf8")) as { login: string; password: string; testEmailCode: string; accounts: { id: number; login: string }[] };
const state = JSON.parse(await readFile(join(directory, "state.json"), "utf8")) as { apiOrigin: string; labOrigin: string; services: { name: string; pid: number }[] };
for (const value of [state.apiOrigin, state.labOrigin]) {
  const url = new URL(value);
  assert.ok(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.origin === value, "Measurement is limited to the owned loopback stack");
}
assert.equal(process.platform, "linux", "Resource measurement requires Linux /proc");
const durationSeconds = Number(process.env.STACK_MEASURE_SECONDS || 15);
assert.ok(Number.isInteger(durationSeconds) && durationSeconds >= 10 && durationSeconds <= 120);
const ticksPerSecond = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
const pageBytes = Number(execFileSync("getconf", ["PAGESIZE"], { encoding: "utf8" }).trim());
assert.ok(ticksPerSecond > 0 && pageBytes > 0);
const stackPid = Number(process.env.STACK_MEASUREMENT_ROOT_PID);
assert.ok(Number.isSafeInteger(stackPid) && stackPid > 0 && stackPid === process.ppid,
  "Run measurement through STACK_MEASURE=1 npm run stack:start so only its process tree is measured");
let bearer = "";
let viewersStarted = false, botsStarted = false;
const abort = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => abort.abort());

async function request<T>(origin: string, path: string, method = "GET", body?: unknown, cleanup = false): Promise<T> {
  const response = await fetch(origin + path, {
    method, redirect: "error", signal: cleanup ? AbortSignal.timeout(10_000) : AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]),
    headers: { ...(origin === state.apiOrigin && bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.ok(response.ok, `${method} ${path}: HTTP ${response.status}`);
  return await response.json() as T;
}
const api = <T>(path: string, method = "GET", body?: unknown) => request<T>(state.apiOrigin, path, method, body);
async function until(condition: () => Promise<boolean>, label: string) {
  const deadline = performance.now() + 45_000;
  while (performance.now() < deadline) { abort.signal.throwIfAborted(); if (await condition()) return; await delay(150, undefined, { signal: abort.signal }); }
  throw new Error(`Timed out: ${label}`);
}

async function processes(): Promise<Proc[]> {
  const all = (await Promise.all((await readdir("/proc")).filter(name => /^\d+$/.test(name)).map(async name => {
    try {
      const stat = await readFile(`/proc/${name}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
      return { pid: Number(name), parent: Number(fields[1]), key: `${name}:${fields[19]}`, ticks: Number(fields[11]) + Number(fields[12]), rss: Number(fields[21]) * pageBytes, pss: null } as Proc;
    } catch { return null; }
  }))).filter((value): value is Proc => value !== null);
  const members = new Set([stackPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of all) if (members.has(item.parent) && !members.has(item.pid)) { members.add(item.pid); changed = true; }
  }
  const selected = all.filter(item => members.has(item.pid));
  assert.ok(state.services.length > 0 && state.services.every(service => members.has(service.pid)),
    "Every recorded stack service must belong to the measured process tree");
  await Promise.all(selected.map(async item => {
    const rollup = await readFile(`/proc/${item.pid}/smaps_rollup`, "utf8").catch(() => "");
    const match = /^Pss:\s+(\d+)\s+kB$/m.exec(rollup);
    if (match) item.pss = Number(match[1]) * 1024;
  }));
  assert.ok(selected.some(item => item.pid === stackPid), "The stack process must be visible in /proc");
  return selected;
}
const mb = (bytes: number) => Math.round(bytes / 1024 / 1024 * 10) / 10;
const stages: Record<string, unknown>[] = [];
async function measure(name: string, expectedViewers: number, expectedBots: number) {
  await delay(2_000, undefined, { signal: abort.signal });
  const start = performance.now();
  let previous = await processes(), ticks = 0, peakRss = 0, peakPss: number | null = 0, peakProcesses = 0, samples = 0;
  const counter = { min: Infinity, max: 0 };
  while (performance.now() - start < durationSeconds * 1000) {
    await delay(1000, undefined, { signal: abort.signal });
    const [current, control, lab] = await Promise.all([processes(), api<Control>("/control/state"), request<Lab>(state.labOrigin, "/api/state")]);
    const old = new Map(previous.map(item => [item.key, item.ticks]));
    for (const item of current) ticks += Math.max(0, item.ticks - (old.get(item.key) ?? 0));
    peakRss = Math.max(peakRss, current.reduce((sum, item) => sum + item.rss, 0));
    peakPss = current.some(item => item.pss === null) || peakPss === null ? null : Math.max(peakPss, current.reduce((sum, item) => sum + item.pss!, 0));
    peakProcesses = Math.max(peakProcesses, current.length);
    assert.equal(lab.viewers.synthetic, expectedViewers, `${name}: synthetic counter must remain stable`);
    assert.equal(control.runtime.online, expectedBots, `${name}: browser accounts must remain online`);
    counter.min = Math.min(counter.min, lab.viewers.synthetic); counter.max = Math.max(counter.max, lab.viewers.synthetic);
    previous = current; samples++;
  }
  const seconds = (performance.now() - start) / 1000;
  stages.push({ name, seconds: Math.round(seconds * 10) / 10, samples, syntheticViewers: expectedViewers, onlineBrowserBots: expectedBots,
    syntheticCounter: counter, cpuPercentOfOneCore: Math.round(ticks / ticksPerSecond / seconds * 1000) / 10,
    peakSumRssMiB: mb(peakRss), peakPssMiB: peakPss === null ? null : mb(peakPss), peakProcesses });
  console.log(`Measurement completed: ${name}, ${samples} samples, synthetic counter ${counter.min}–${counter.max}.`);
}

try {
  bearer = (await request<{ token: string }>(state.apiOrigin, "/auth/login", "POST", { login: credentials.login, password: credentials.password })).token;
  const initial = await api<Control>("/control/state");
  assert.ok(!initial.running && initial.runtime.contexts === 0 && initial.runtime.browsers === 0, "Measurement requires an idle isolated stack");
  const viewers = await api<{ enabled: boolean; operation: string | null; viewers: { running: boolean; target: number } | null; counter: { synthetic: number } | null }>("/viewers/state");
  assert.ok(viewers.enabled && !viewers.operation && viewers.viewers && !viewers.viewers.running && viewers.viewers.target === 0 && viewers.counter?.synthetic === 0,
    "Measurement requires an idle connected viewer pool; existing sessions are not stopped");
  await processes();
  await measure("idle", 0, 0);
  viewersStarted = true;
  await api("/viewers/start", "POST", { count: 1000 });
  await until(async () => (await request<Lab>(state.labOrigin, "/api/state")).viewers.synthetic === 1000, "1000 local synthetic viewers");
  await measure("1000 synthetic viewers", 1000, 0);
  botsStarted = true;
  await api("/control/start", "POST");
  const mail = credentials.accounts.find(account => account.login === "mailbot"); assert.ok(mail);
  await until(async () => (await api<Control>("/control/state")).codes.some(code => code.id === mail.id), "email confirmation request");
  await api("/control/code", "POST", { botId: mail.id, code: credentials.testEmailCode });
  await until(async () => (await api<Control>("/control/state")).runtime.online === 2, "two Chromium accounts");
  const regular = credentials.accounts.find(account => account.login === "regularbot"); assert.ok(regular);
  const sent = await api<{ confirmed: boolean }>("/control/say", "POST", { botId: regular.id, text: "Проверка чата во время локального нагрузочного замера" });
  assert.equal(sent.confirmed, true);
  await measure("1000 synthetic viewers and 2 Chromium accounts", 1000, 2);
  await api("/control/stop", "POST");
  await until(async () => {
    const [control, lab] = await Promise.all([api<Control>("/control/state"), request<Lab>(state.labOrigin, "/api/state")]);
    return control.runtime.contexts === 0 && control.runtime.browsers === 0 && lab.viewers.synthetic === 0;
  }, "all sessions and browsers stopped");
  viewersStarted = botsStarted = false;
  const report = { ok: true, checkedAt: new Date().toISOString(), node: process.version, platform: process.platform, architecture: process.arch,
    cpuQuota: await readFile("/sys/fs/cgroup/cpu.max", "utf8").then(value => value.trim(), () => null),
    scope: "Owned local stack: PostgreSQL, main API, Vite panel server, lab, local proxy fixtures, Chromium and measurement process. AI disabled.",
    limitations: ["Synthetic viewers send heartbeats and do not decode video. This is not a 1000-browser test.", "CPU 100% means one fully busy core. PSS accounts for shared memory where /proc permits it; summed RSS can double-count shared pages.", "Memory peaks are maxima of one-second samples. CPU sampling may omit short-lived processes between samples.", "Short development-environment measurement; not a sustained capacity guarantee or a measurement of public proxy traffic."],
    stages, final: { syntheticViewers: 0, contexts: 0, browsers: 0 } };
  await writeFile(join(directory, "load-check.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(`Load measurement passed. Report: ${join(directory, "load-check.json")}`);
} catch (error) {
  const message = error instanceof Error ? error.message : "Unknown measurement error";
  await writeFile(join(directory, "load-check.json"), JSON.stringify({ ok: false, checkedAt: new Date().toISOString(), stages, error: message }, null, 2), { mode: 0o600 });
  console.error(message); process.exitCode = 1;
} finally {
  if (bearer && botsStarted) await request(state.apiOrigin, "/control/stop", "POST", undefined, true).catch(() => undefined);
  if (bearer && viewersStarted) await request(state.apiOrigin, "/viewers/stop", "POST", undefined, true).catch(() => undefined);
}
