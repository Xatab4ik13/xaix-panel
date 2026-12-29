import assert from "node:assert/strict";
import { readFile, readdir, writeFile, mkdir, rename } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { resolve, dirname } from "node:path";
import { cpus, totalmem, availableParallelism } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createPlaybackFixture } from "../src/local/playback-fixture.js";
import { PlaybackViewerPool } from "../src/lib/playback-viewers.js";
import {
  memorySafetyFailure,
  parseCgroupMemoryLimit,
  summarizePlaybackReport,
  summarizePlaybackStage,
} from "../src/lib/playback-measurement.js";

assert.equal(process.platform, "linux", "Измерение ресурсов требует Linux /proc");
const directory = resolve(process.env.PLAYBACK_MEDIA_DIR || "../.local/playback-media");
const output = resolve(process.argv[2] || "../.local/playback-load-check.json");
const counts = (process.env.PLAYBACK_MEASURE_COUNTS || "10,25,50,100").split(",").map(Number);
const seconds = Number(process.env.PLAYBACK_MEASURE_SECONDS || 60);
const quality = process.env.PLAYBACK_QUALITY || "360p";
assert.ok(
  quality === "360p" || quality === "720p" || quality === "auto",
  "PLAYBACK_QUALITY must be 360p, 720p or auto",
);
const viewport = { width: 800, height: 600 };
assert.ok(counts.length > 0 && counts.every((n) => Number.isSafeInteger(n) && n >= 1 && n <= 100));
assert.ok(Number.isSafeInteger(seconds) && seconds >= 10 && seconds <= 3600);
const abort = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => abort.abort());
const ticksPerSecond = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim());
const pageBytes = Number(execFileSync("getconf", ["PAGESIZE"], { encoding: "utf8" }).trim());
type Proc = {
  pid: number;
  parent: number;
  key: string;
  ticks: number;
  rss: number;
  pss: number | null;
};
async function processes() {
  const all = (
    await Promise.all(
      (await readdir("/proc"))
        .filter((name) => /^\d+$/.test(name))
        .map(async (name) => {
          try {
            const stat = await readFile(`/proc/${name}/stat`, "utf8");
            const fields = stat
              .slice(stat.lastIndexOf(")") + 2)
              .trim()
              .split(/\s+/);
            return {
              pid: Number(name),
              parent: Number(fields[1]),
              key: `${name}:${fields[19]}`,
              ticks: Number(fields[11]) + Number(fields[12]),
              rss: Number(fields[21]) * pageBytes,
              pss: null,
            } as Proc;
          } catch {
            return null;
          }
        }),
    )
  ).filter((item): item is Proc => item !== null);
  const members = new Set([process.pid]);
  for (let changed = true; changed;) {
    changed = false;
    for (const item of all)
      if (members.has(item.parent) && !members.has(item.pid)) {
        members.add(item.pid);
        changed = true;
      }
  }
  const selected = all.filter((item) => members.has(item.pid));
  await Promise.all(
    selected.map(async (item) => {
      const rollup = await readFile(`/proc/${item.pid}/smaps_rollup`, "utf8").catch(() => "");
      const match = /^Pss:\s+(\d+)\s+kB$/m.exec(rollup);
      if (match) item.pss = Number(match[1]) * 1024;
    }),
  );
  return selected;
}
const mb = (value: number) => Math.round((value / 1024 / 1024) * 10) / 10;
const optionalText = (path: string) => readFile(path, "utf8").catch(() => null);
const hostMemoryBytes = totalmem();
const configuredLimitMiB =
  process.env.PLAYBACK_MEMORY_LIMIT_MIB === undefined
    ? null
    : Number(process.env.PLAYBACK_MEMORY_LIMIT_MIB);
assert.ok(
  configuredLimitMiB === null ||
    (Number.isSafeInteger(configuredLimitMiB) && configuredLimitMiB > 0),
  "PLAYBACK_MEMORY_LIMIT_MIB must be a positive integer",
);
// A finite parent cgroup limit applies even when a child reports "max".
const cgroupRoot = "/sys/fs/cgroup";
const cgroupPaths = new Set([cgroupRoot]);
const unifiedPath = /^0::(\/[^\r\n]*)$/m.exec((await optionalText("/proc/self/cgroup")) ?? "")?.[1];
if (unifiedPath) {
  let path = resolve(cgroupRoot, `.${unifiedPath}`);
  while (path.startsWith(`${cgroupRoot}/`)) {
    cgroupPaths.add(path);
    path = dirname(path);
  }
}
const cgroups = (
  await Promise.all(
    [...cgroupPaths].map(async (path) => ({
      path,
      limitBytes: parseCgroupMemoryLimit(await optionalText(`${path}/memory.max`)),
    })),
  )
).filter((group): group is { path: string; limitBytes: number } => group.limitBytes !== null);
type CgroupCpuQuota = {
  path: string;
  raw: string | null;
  status: "limited" | "unlimited" | "unavailable" | "invalid";
  quotaMicros: number | null;
  periodMicros: number | null;
  cores: number | null;
};
const cgroupCpuQuotas: CgroupCpuQuota[] = await Promise.all(
  [...cgroupPaths].map(async (path): Promise<CgroupCpuQuota> => {
    const raw = (await optionalText(`${path}/cpu.max`))?.trim() ?? null;
    const match = raw === null ? null : /^(max|[1-9]\d*)\s+([1-9]\d*)$/.exec(raw);
    const quotaMicros = match && match[1] !== "max" ? Number(match[1]) : null;
    const periodMicros = match ? Number(match[2]) : null;
    const valid = periodMicros !== null && Number.isSafeInteger(periodMicros)
      && (quotaMicros === null || Number.isSafeInteger(quotaMicros));
    return {
      path, raw,
      status: raw === null ? "unavailable" : !valid ? "invalid" : quotaMicros === null ? "unlimited" : "limited",
      quotaMicros: valid ? quotaMicros : null,
      periodMicros: valid ? periodMicros : null,
      cores: valid && quotaMicros !== null ? quotaMicros / periodMicros! : null,
    };
  }),
);
const minimumObservedCpuQuota = cgroupCpuQuotas.reduce<CgroupCpuQuota | null>(
  (minimum, group) => group.cores !== null && (minimum === null || group.cores < minimum.cores!) ? group : minimum,
  null,
);
// Missing files (including on cgroup v1) are unknown, never proof of an unlimited CPU budget.
const cpuQuotaObservationComplete = unifiedPath !== undefined
  && cgroupCpuQuotas.every(group => group.status === "limited" || group.status === "unlimited");
const effectiveMemoryLimit = Math.min(
  hostMemoryBytes,
  configuredLimitMiB === null ? Infinity : configuredLimitMiB * 1024 ** 2,
  ...cgroups.map((group) => group.limitBytes),
);
async function checkMemory(list: Proc[]) {
  const bytes = list.reduce((sum, item) => sum + (item.pss ?? item.rss), 0);
  const available = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(await readFile("/proc/meminfo", "utf8"));
  const usage = await Promise.all(
    cgroups.map(async (group) => {
      const text = (await optionalText(`${group.path}/memory.current`))?.trim();
      const parsed = text && /^\d+$/.test(text) ? Number(text) : NaN;
      return {
        limitBytes: group.limitBytes,
        currentBytes: Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null,
      };
    }),
  );
  const failure = memorySafetyFailure({
    workloadBytes: bytes,
    effectiveLimitBytes: effectiveMemoryLimit,
    memAvailableBytes: available ? Number(available[1]) * 1024 : null,
    cgroups: usage,
  });
  if (failure) throw new Error(`${failure}; stopped before OOM`);
}
const fixture = await createPlaybackFixture(directory, { quality });
await fixture.app.listen({ host: "127.0.0.1", port: 0 });
const address = fixture.app.server.address();
assert.ok(address && typeof address !== "string");
const origin = `http://127.0.0.1:${address.port}`;
async function audienceActive(cleanup = false) {
  const response = await fetch(`${origin}/api/audience`, {
    cache: "no-store",
    redirect: "error",
    signal: cleanup
      ? AbortSignal.timeout(3000)
      : AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]),
  });
  assert.ok(response.ok, "Owned audience endpoint did not respond successfully");
  const body = (await response.json()) as { active?: unknown; uniqueIPs?: unknown };
  assert.ok(
    typeof body.active === "number" && Number.isSafeInteger(body.active) && body.active >= 0,
    "Invalid owned audience counter",
  );
  assert.ok(
    typeof body.uniqueIPs === "number" &&
      Number.isSafeInteger(body.uniqueIPs) &&
      body.uniqueIPs >= 0 &&
      body.uniqueIPs <= body.active,
    "Invalid owned audience IP count",
  );
  return { active: body.active, uniqueIPs: body.uniqueIPs };
}
async function waitForEmptyAudience(cleanup = false) {
  const deadline = performance.now() + 16_500;
  do {
    const { active } = await audienceActive(cleanup);
    if (active === 0) return 0;
    await delay(250, undefined, cleanup ? undefined : { signal: abort.signal });
  } while (performance.now() < deadline);
  throw new Error("Owned audience counter did not return to zero after the session TTL");
}
const viewer = new PlaybackViewerPool({
  allowedOrigins: [origin],
  executablePath: process.env.CHROMIUM_PATH,
  viewport,
});
const stages: Record<string, unknown>[] = [];
let error: string | null = null;
const report = {
  schemaVersion: 2,
  measurementCompleted: false,
  cleanupCompleted: false,
  checkedAt: new Date().toISOString(),
  host: {
    node: process.version,
    platform: process.platform,
    cpuModel: cpus()[0]?.model,
    logicalCpus: cpus().length,
    availableParallelism: availableParallelism(),
    memoryMiB: mb(totalmem()),
    effectiveMemoryLimitMiB: mb(effectiveMemoryLimit),
    configuredMemoryLimitMiB: configuredLimitMiB,
    cgroupMemoryLimitMiB: cgroups.length
      ? mb(Math.min(...cgroups.map((group) => group.limitBytes)))
      : null,
    cpuQuota: minimumObservedCpuQuota?.raw
      ?? (cpuQuotaObservationComplete ? cgroupCpuQuotas[0]?.raw ?? null : null),
    cgroupCpuQuotas,
    minimumObservedCpuQuota,
    cpuQuotaObservationComplete,
  },
  scope:
    "Owned loopback HLS source, hls.js pages, real Chromium playback and measurement process. No third-party site, proxies, chat bots or AI.",
  profile: { ...fixture.profile, viewport, selectedQuality: quality },
  stages,
  final: null as unknown,
  error: null as string | null,
  limitations: [
    "Playback observations are not a third-party viewer count or proof of human attention.",
    "Silent HLS with repeated content and discontinuities; chosen quality is recorded. No DRM, ads, remote RTT, audio decoding or proxy cost.",
    "CPU 100% is one logical core. PSS apportions shared pages; summed RSS double counts them. One-second samples can miss brief peaks.",
    "Presented frames are totalVideoFrames minus droppedVideoFrames, not total decoder work. Aggregate quality does not certify every session's FPS.",
    "CDP encoded bytes cover completed responses, not TCP/TLS overhead or unfinished transfers.",
    "A short local measurement and extrapolation do not prove 4-hour stability or capacity on another machine.",
  ],
};

async function saveCheckpoint() {
  await mkdir(dirname(output), { recursive: true });
  const temporary = `${output}.tmp-${process.pid}`;
  await writeFile(temporary, JSON.stringify(summarizePlaybackReport(report), null, 2) + "\n");
  await rename(temporary, output);
}

try {
  for (const count of [0, ...counts]) {
    abort.signal.throwIfAborted();
    // Record an attempt before opening browsers; preserve its partial observations on failure.
    const stage: Record<string, unknown> = {
      requested: count,
      measurementCompleted: false,
      phase: count ? "startup" : "measurement",
      seconds: 0,
      samples: 0,
      samplesDetail: [],
    };
    stages.push(stage);
    await saveCheckpoint();
    let baseline: {
      start: number;
      initial: ReturnType<PlaybackViewerPool["state"]>;
      source: ReturnType<typeof fixture.stats>;
    } | null = null;
    let ticks = 0,
      peakRss = 0,
      peakPss: number | null = 0,
      samples = 0,
      peakProcesses = 0;
    let startupPeakRss = 0,
      startupPeakPss: number | null = 0;
    const openingAt = performance.now();
    const playing = { min: count, max: 0, sum: 0 };
    const audience = { min: Infinity, max: 0, sum: 0 };
    const uniqueIPs = { min: Infinity, max: 0, sum: 0 };
    const details: Record<string, unknown>[] = [];
    try {
      if (count) {
        console.log(`Starting ${count} real HLS players`);
        viewer.start({ url: `${origin}/watch?quality=${quality}`, count });
        const deadline = performance.now() + 180_000;
        let startupSamples = 0;
        while (viewer.state().operation === "starting" && performance.now() < deadline) {
          await delay(1000, undefined, { signal: abort.signal });
          const current = await processes();
          startupPeakRss = Math.max(
            startupPeakRss,
            current.reduce((sum, item) => sum + item.rss, 0),
          );
          startupPeakPss =
            startupPeakPss === null || current.some((item) => item.pss === null)
              ? null
              : Math.max(
                  startupPeakPss,
                  current.reduce((sum, item) => sum + item.pss!, 0),
                );
          stage.startupSeconds = (performance.now() - openingAt) / 1000;
          await checkMemory(current);
          if (++startupSamples % 10 === 0) {
            const state = viewer.state();
            Object.assign(stage, {
              opened: state.opened,
              failed: state.failed,
              browsers: state.browsers,
              contexts: state.contexts,
              lastObservedPlaying: state.playing,
              videoSizes: { ...state.videoSizes },
              startupPeakPssMiB: startupPeakPss === null ? null : mb(startupPeakPss),
              startupPeakSumRssMiB: mb(startupPeakRss),
              startupReceivedBytes: state.networkBytes,
            });
            await saveCheckpoint();
            console.log(
              `Opening ${count}: ${state.opened} opened, ${state.playing} playing, ${state.failed} failed`,
            );
          }
        }
        assert.notEqual(
          viewer.state().operation,
          "starting",
          "Player startup exceeded 180 seconds",
        );
        for (let i = 0; i < 8; i++) {
          await delay(1000, undefined, { signal: abort.signal });
          const current = await processes();
          startupPeakRss = Math.max(
            startupPeakRss,
            current.reduce((sum, item) => sum + item.rss, 0),
          );
          startupPeakPss =
            startupPeakPss === null || current.some((item) => item.pss === null)
              ? null
              : Math.max(
                  startupPeakPss,
                  current.reduce((sum, item) => sum + item.pss!, 0),
                );
          stage.startupSeconds = (performance.now() - openingAt) / 1000;
          await checkMemory(current);
        }
        await viewer.sample();
      }
      const duration = count ? seconds : 10;
      stage.startupSeconds = (performance.now() - openingAt) / 1000;
      stage.phase = "measurement";
      baseline = { start: performance.now(), initial: viewer.state(), source: fixture.stats() };
      let previous = await processes();
      while (performance.now() - baseline.start < duration * 1000) {
        await delay(1000, undefined, { signal: abort.signal });
        const [current, state, counter] = await Promise.all([
          processes(),
          viewer.sample(),
          audienceActive(),
        ]);
        const { active } = counter;
        const old = new Map(previous.map((item) => [item.key, item.ticks]));
        for (const item of current) ticks += Math.max(0, item.ticks - (old.get(item.key) ?? 0));
        const rss = current.reduce((sum, item) => sum + item.rss, 0);
        const pss = current.some((item) => item.pss === null)
          ? null
          : current.reduce((sum, item) => sum + item.pss!, 0);
        peakRss = Math.max(peakRss, rss);
        peakPss = pss === null || peakPss === null ? null : Math.max(peakPss, pss);
        peakProcesses = Math.max(peakProcesses, current.length);
        playing.min = Math.min(playing.min, state.playing);
        playing.max = Math.max(playing.max, state.playing);
        playing.sum += state.playing;
        audience.min = Math.min(audience.min, active);
        audience.max = Math.max(audience.max, active);
        audience.sum += active;
        uniqueIPs.min = Math.min(uniqueIPs.min, counter.uniqueIPs);
        uniqueIPs.max = Math.max(uniqueIPs.max, counter.uniqueIPs);
        uniqueIPs.sum += counter.uniqueIPs;
        details.push({
          seconds: Math.round((performance.now() - baseline.start) / 100) / 10,
          playing: state.playing,
          opened: state.opened,
          stalled: state.stalled,
          failed: state.failed,
          pssMiB: pss === null ? null : mb(pss),
          networkBytes: state.networkBytes,
          serverActive: active,
          uniqueIPs: counter.uniqueIPs,
          videoSizes: { ...state.videoSizes },
        });
        previous = current;
        samples++;
        await checkMemory(current);
        if (samples % 5 === 0) {
          const elapsed = (performance.now() - baseline.start) / 1000;
          const bytes = state.networkBytes - baseline.initial.networkBytes;
          const presented = state.framesDecoded - baseline.initial.framesDecoded;
          Object.assign(stage, {
            seconds: Math.round(elapsed * 10) / 10,
            elapsedSecondsExact: elapsed,
            samples,
            samplesDetail: details,
            opened: state.opened,
            failed: state.failed,
            browsers: state.browsers,
            contexts: state.contexts,
            playing: { min: playing.min, max: playing.max, mean: playing.sum / samples },
            audience: { min: audience.min, max: audience.max, mean: audience.sum / samples },
            uniqueIPs: { min: uniqueIPs.min, max: uniqueIPs.max, mean: uniqueIPs.sum / samples },
            videoSizes: { ...state.videoSizes },
            cpuPercentOfOneCore: Math.round((ticks / ticksPerSecond / elapsed) * 1000) / 10,
            peakPssMiB: peakPss === null ? null : mb(peakPss),
            peakSumRssMiB: mb(peakRss),
            peakProcesses,
            receivedBytes: bytes,
            receivedMbps: Math.round(((bytes * 8) / elapsed / 1e6) * 100) / 100,
            presentedFrames: presented,
            droppedFrames: state.framesDropped - baseline.initial.framesDropped,
            meanPresentedFpsPerRequestedPlayer: count ? presented / elapsed / count : 0,
            mediaBytesOffered:
              fixture.stats().mediaBytesOffered - baseline.source.mediaBytesOffered,
          });
          await saveCheckpoint();
        }
      }
      stage.measurementCompleted = true;
      stage.phase = "completed";
    } catch (cause) {
      stage.failureReason = cause instanceof Error ? cause.message : "Unknown stage failure";
      throw cause;
    } finally {
      const last = viewer.state();
      Object.assign(stage, {
        opened: last.opened,
        failed: last.failed,
        browsers: last.browsers,
        contexts: last.contexts,
        samples,
        errors: last.errors,
        samplesDetail: details,
        videoSizes: { ...last.videoSizes },
        uniqueIPs: {
          min: samples ? uniqueIPs.min : null,
          max: samples ? uniqueIPs.max : null,
          mean: samples ? uniqueIPs.sum / samples : null,
        },
        audience: {
          min: samples ? audience.min : null,
          max: samples ? audience.max : null,
          mean: samples ? audience.sum / samples : null,
        },
        startupPeakPssMiB: startupPeakPss === null ? null : mb(startupPeakPss),
        startupPeakSumRssMiB: mb(startupPeakRss),
      });
      if (baseline) {
        const elapsed = (performance.now() - baseline.start) / 1000;
        const bytes = last.networkBytes - baseline.initial.networkBytes;
        const presented = last.framesDecoded - baseline.initial.framesDecoded,
          dropped = last.framesDropped - baseline.initial.framesDropped;
        Object.assign(stage, {
          seconds: Math.round(elapsed * 10) / 10,
          elapsedSecondsExact: elapsed,
          playing: {
            min: samples ? playing.min : null,
            max: samples ? playing.max : null,
            mean: samples ? playing.sum / samples : null,
          },
          cpuPercentOfOneCore: Math.round((ticks / ticksPerSecond / elapsed) * 1000) / 10,
          peakPssMiB: peakPss === null ? null : mb(peakPss),
          peakSumRssMiB: mb(peakRss),
          peakProcesses,
          receivedBytes: bytes,
          receivedMbps: Math.round(((bytes * 8) / elapsed / 1e6) * 100) / 100,
          presentedFrames: presented,
          droppedFrames: dropped,
          meanPresentedFpsPerRequestedPlayer: count ? presented / elapsed / count : 0,
          mediaBytesOffered: fixture.stats().mediaBytesOffered - baseline.source.mediaBytesOffered,
        });
      } else {
        Object.assign(stage, {
          playing: { min: null, max: null, mean: null },
          lastObservedPlaying: last.playing,
          startupSeconds: (performance.now() - openingAt) / 1000,
          startupReceivedBytes: last.networkBytes,
          presentedFrames: null,
          droppedFrames: null,
        });
      }
      Object.assign(stage, summarizePlaybackStage(stage, false));
      await saveCheckpoint();
      console.log(
        JSON.stringify(stage, (key, value) => (key === "samplesDetail" ? undefined : value)),
      );
    }
    await viewer.stop();
    stage.serverActiveAfterStop = await waitForEmptyAudience();
    await saveCheckpoint();
  }
  report.measurementCompleted = true;
} catch (cause) {
  error = cause instanceof Error ? cause.message : "Unknown measurement failure";
  report.error = error;
  process.exitCode = 1;
} finally {
  // Persist before cleanup: a slow Chromium close must not erase measured stages.
  const cleanupError = (cause: unknown) => {
    const message = cause instanceof Error ? cause.message : "Unknown cleanup failure";
    error = error ? `${error}; cleanup: ${message}` : message;
    report.error = error;
    process.exitCode = 1;
  };
  await saveCheckpoint().catch(cleanupError);
  let serverActive: number | null = null;
  let cleanupPassed = true;
  try {
    await viewer.close();
    serverActive = await waitForEmptyAudience(true);
  } catch (cause) {
    cleanupPassed = false;
    cleanupError(cause);
  }
  try {
    await fixture.app.close();
  } catch (cause) {
    cleanupPassed = false;
    cleanupError(cause);
  }
  report.cleanupCompleted = cleanupPassed;
  report.final = { ...viewer.state(), serverActive };
  await saveCheckpoint();
  console.log(`Playback report: ${output}`);
  if (error) console.error(error);
}
