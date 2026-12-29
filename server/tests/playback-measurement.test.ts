import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluatePlaybackQuality,
  memorySafetyFailure,
  parseCgroupMemoryLimit,
  summarizePlaybackReport,
  summarizePlaybackStage,
} from "../src/lib/playback-measurement.js";

const stage = {
  requested: 100,
  measurementCompleted: true,
  seconds: 60,
  elapsedSecondsExact: 60,
  samples: 60,
  opened: 100,
  failed: 0,
  playing: { min: 99, max: 100, mean: 99.5 },
  presentedFrames: 180_000,
  droppedFrames: 500,
};

test("completed 100-player measurement passes the documented aggregate thresholds", () => {
  const result = evaluatePlaybackQuality(stage);
  assert.equal(result.capacityPassed, true);
  assert.equal(result.measured.meanPresentedFpsPerRequestedPlayer, 30);
  assert.equal(result.measured.meanPlayingFraction, 0.995);
  assert.match(result.limitation, /do not prove every session/);
});

test("failed, stalled, slow and heavily dropping players do not produce a capacity pass", () => {
  for (const change of [
    { failed: 1 },
    { opened: 99 },
    { playing: { mean: 98.9 } },
    { presentedFrames: 170_000 },
    { droppedFrames: 2000 },
    { samples: 0 },
    { measurementCompleted: false },
  ])
    assert.equal(evaluatePlaybackQuality({ ...stage, ...change }).capacityPassed, false);
});

test("uses exact totals instead of a misleading rounded FPS and accepts threshold boundaries", () => {
  const exact = evaluatePlaybackQuality({
    ...stage,
    presentedFrames: 170_970,
    meanPresentedFpsPerRequestedPlayer: 28.5,
  });
  assert.equal(exact.capacityPassed, false);
  const boundary = evaluatePlaybackQuality({
    ...stage,
    playing: { mean: 99 },
    presentedFrames: 171_000,
    droppedFrames: 0,
  });
  assert.equal(boundary.capacityPassed, true);
});

test("legacy report summarization renames frame observations without changing its raw data", () => {
  const legacyStage = {
    requested: 100,
    seconds: 60.1,
    samples: 60,
    opened: 100,
    failed: 0,
    playing: { min: 98, max: 100, mean: 99.5 },
    decodedFrames: 180_000,
    droppedFrames: 500,
    meanDecodedFpsPerRequestedPlayer: 29.95,
    cpuPercentOfOneCore: 250,
    peakPssMiB: 2048,
  };
  const raw = { ok: true, error: null, stages: [legacyStage] };
  const before = JSON.stringify(raw);
  const result = summarizePlaybackReport(raw);
  assert.equal(JSON.stringify(raw), before);
  assert.equal(result.measurementCompleted, true);
  assert.equal(result.capacityPassed, true);
  assert.equal("ok" in result, false);
  const values = result.stages as Record<string, unknown>[];
  assert.equal(values[0].presentedFrames, 180_000);
  assert.equal(values[0].meanPresentedFpsPerRequestedPlayer, 29.95);
  assert.equal(values[0].cpuPercentOfOneCore, 250);
  assert.equal("decodedFrames" in values[0], false);
  assert.match(JSON.stringify(values[0].quality), /potentially rounded/);
});

test("a legacy ok flag means measurement completion, not successful capacity", () => {
  const result = summarizePlaybackReport({
    ok: true,
    error: null,
    stages: [{ ...stage, failed: 100, opened: 0, presentedFrames: 0 }],
  });
  assert.equal(result.measurementCompleted, true);
  assert.equal(result.capacityPassed, false);
});

test("partial stages preserve observations and cannot pass; idle alone proves no capacity", () => {
  const partial = summarizePlaybackStage({
    ...stage,
    measurementCompleted: false,
    samplesDetail: [{ playing: 97 }],
    failureReason: "memory limit",
  });
  assert.equal(partial.capacityPassed, false);
  assert.deepEqual(partial.samplesDetail, [{ playing: 97 }]);
  assert.equal(partial.failureReason, "memory limit");
  const idle = summarizePlaybackReport({
    measurementCompleted: true,
    error: null,
    stages: [{ ...stage, requested: 0 }],
  });
  assert.equal(idle.capacityPassed, false);
  assert.equal((idle.stages as Record<string, unknown>[])[0].capacityPassed, null);
  assert.equal(
    summarizePlaybackReport({ measurementCompleted: false, stages: [stage] }).capacityPassed,
    false,
  );
  assert.equal(
    summarizePlaybackReport({
      measurementCompleted: true,
      cleanupCompleted: false,
      stages: [stage],
    }).capacityPassed,
    false,
  );
});

test("cgroup limits parse only finite positive byte counts", () => {
  assert.equal(parseCgroupMemoryLimit("1073741824\n"), 1024 ** 3);
  for (const value of [null, "max", "0", "-1", "invalid", "9007199254740992"])
    assert.equal(parseCgroupMemoryLimit(value), null);
});

test("owned audience count is evaluated independently of frame quality", () => {
  const counted = summarizePlaybackStage({
    ...stage,
    presentedFrames: 90_000,
    audience: { min: 100, max: 100, mean: 100 },
  });
  assert.equal(counted.capacityPassed, false);
  assert.equal(counted.sessionCountPassed, true);
  const lost = summarizePlaybackStage({ ...stage, audience: { min: 99, max: 100, mean: 99.99 } });
  assert.equal(lost.capacityPassed, true);
  assert.equal(lost.sessionCountPassed, false);
  const unknown = summarizePlaybackReport({ ok: true, error: null, stages: [stage] });
  assert.equal(unknown.sessionCountPassed, null);
});

test("all recorded owned-counter samples must match the requested stage count", () => {
  const idle = { ...stage, requested: 0, opened: 0, audience: { min: 0, max: 0, mean: 0 } };
  const active = { ...stage, audience: { min: 100, max: 100, mean: 100 } };
  const passed = summarizePlaybackReport({
    measurementCompleted: true,
    error: null,
    stages: [idle, active],
  });
  assert.equal(passed.sessionCountPassed, true);
  assert.equal(
    summarizePlaybackReport({ measurementCompleted: false, stages: [idle, active] })
      .sessionCountPassed,
    false,
  );
  assert.equal(
    summarizePlaybackStage({ ...active, measurementCompleted: false }).sessionCountPassed,
    false,
  );
});

test("memory safety covers effective limits, host availability and shared cgroup remaining budget", () => {
  const GiB = 1024 ** 3;
  const safe = {
    workloadBytes: GiB,
    effectiveLimitBytes: 8 * GiB,
    memAvailableBytes: 4 * GiB,
    cgroups: [],
  };
  assert.equal(memorySafetyFailure(safe), null);
  assert.match(memorySafetyFailure({ ...safe, effectiveLimitBytes: GiB })!, /80%/);
  assert.match(
    memorySafetyFailure({ ...safe, memAvailableBytes: 128 * 1024 ** 2 })!,
    /MemAvailable/,
  );
  assert.match(
    memorySafetyFailure({ ...safe, cgroups: [{ limitBytes: 8 * GiB, currentBytes: 7.75 * GiB }] })!,
    /cgroup/,
  );
  assert.equal(
    memorySafetyFailure({ ...safe, cgroups: [{ limitBytes: 8 * GiB, currentBytes: null }] }),
    null,
  );
});
