/** Pure summaries for both new measurements and already recorded legacy results.
 * No browser, network, filesystem or clock access is performed here.
 */
type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
const finite = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const nonnegative = (value: unknown): number | null => {
  const number = finite(value);
  return number !== null && number >= 0 ? number : null;
};

export const PLAYBACK_QUALITY_THRESHOLDS = {
  minimumMeanPlayingFraction: 0.99,
  minimumMeanPresentedFps: 28.5,
  maximumDroppedFrameFraction: 0.01,
} as const;

function presentedMetrics(stage: RecordValue) {
  const frames = nonnegative(stage.presentedFrames) ?? nonnegative(stage.decodedFrames);
  const dropped = nonnegative(stage.droppedFrames);
  const exactSeconds = finite(stage.elapsedSecondsExact);
  const recordedFps =
    nonnegative(stage.meanPresentedFpsPerRequestedPlayer) ??
    nonnegative(stage.meanDecodedFpsPerRequestedPlayer);
  const seconds = finite(stage.seconds);
  const requested = nonnegative(stage.requested);
  let fps: number | null = null;
  let fpsBasis = "unavailable";
  if (
    frames !== null &&
    exactSeconds !== null &&
    exactSeconds > 0 &&
    requested !== null &&
    requested > 0
  ) {
    fps = frames / exactSeconds / requested;
    fpsBasis = "frame totals and exact elapsed seconds";
  } else if (recordedFps !== null) {
    fps = recordedFps;
    fpsBasis = "previously recorded, potentially rounded FPS";
  } else if (
    frames !== null &&
    seconds !== null &&
    seconds > 0 &&
    requested !== null &&
    requested > 0
  ) {
    fps = frames / seconds / requested;
    fpsBasis = "frame totals and previously rounded elapsed seconds";
  }
  const frameTotal = frames !== null && dropped !== null ? frames + dropped : null;
  return {
    frames,
    dropped,
    fps,
    fpsBasis,
    droppedFraction:
      frameTotal !== null && frameTotal > 0 && dropped !== null ? dropped / frameTotal : null,
  };
}

export function evaluatePlaybackQuality(stage: RecordValue) {
  const requested = nonnegative(stage.requested);
  const metrics = presentedMetrics(stage);
  const playingMean = nonnegative(record(stage.playing).mean);
  const playingFraction =
    requested !== null && requested > 0 && playingMean !== null ? playingMean / requested : null;
  const applicable = requested !== null && requested > 0;
  const completed = stage.measurementCompleted === true;
  const checks = {
    measurementCompleted: completed,
    observationsAvailable:
      (nonnegative(stage.samples) ?? 0) > 0 && (finite(stage.seconds) ?? 0) > 0,
    allPlayersOpened:
      requested !== null && Number.isSafeInteger(requested) && finite(stage.opened) === requested,
    noFailedPlayers: finite(stage.failed) === 0,
    meanPlayingAtLeast99Percent:
      playingFraction !== null &&
      playingFraction >= PLAYBACK_QUALITY_THRESHOLDS.minimumMeanPlayingFraction &&
      playingFraction <= 1,
    meanPresentedFpsAtLeast28_5:
      metrics.fps !== null && metrics.fps >= PLAYBACK_QUALITY_THRESHOLDS.minimumMeanPresentedFps,
    droppedFramesAtMost1Percent:
      metrics.droppedFraction !== null &&
      metrics.droppedFraction <= PLAYBACK_QUALITY_THRESHOLDS.maximumDroppedFrameFraction,
  };
  return {
    scope: "aggregate playback observations only",
    applicable,
    capacityPassed: applicable ? Object.values(checks).every(Boolean) : null,
    thresholds: { ...PLAYBACK_QUALITY_THRESHOLDS },
    checks,
    measured: {
      meanPlayingFraction: playingFraction,
      meanPresentedFpsPerRequestedPlayer: metrics.fps,
      droppedFrameFraction: metrics.droppedFraction,
      fpsBasis: metrics.fpsBasis,
    },
    limitation:
      "Aggregate checks do not prove every session sustained 30 FPS, four-hour stability, capacity on another host, or a third-party audience count.",
  };
}

export function summarizePlaybackStage(value: RecordValue, completed = true): RecordValue {
  // Legacy API framesDecoded meant totalVideoFrames minus droppedVideoFrames.
  // Rename the observation; do not pretend to have measured decoder throughput.
  const {
    decodedFrames: _decoded,
    meanDecodedFpsPerRequestedPlayer: _decodedFps,
    ...stage
  } = value;
  const metrics = presentedMetrics(value);
  const result: RecordValue = {
    ...stage,
    measurementCompleted:
      typeof value.measurementCompleted === "boolean" ? value.measurementCompleted : completed,
    presentedFrames: metrics.frames,
    droppedFrames: metrics.dropped,
    meanPresentedFpsPerRequestedPlayer: metrics.fps,
  };
  const quality = evaluatePlaybackQuality(result);
  const audience = record(value.audience);
  const hasAudience = Object.keys(audience).length > 0;
  const sessionCountPassed = hasAudience
    ? result.measurementCompleted === true &&
      (nonnegative(value.samples) ?? 0) > 0 &&
      finite(audience.min) === finite(value.requested) &&
      finite(audience.max) === finite(value.requested) &&
      finite(value.requested) !== null
    : null;
  // Keep the source precision visible when a saved, rounded legacy report is summarized.
  quality.measured.fpsBasis = metrics.fpsBasis;
  return { ...result, capacityPassed: quality.capacityPassed, sessionCountPassed, quality };
}

export function summarizePlaybackReport(value: RecordValue): RecordValue {
  const { ok: legacyCompleted, ...report } = value;
  const measurementCompleted =
    typeof value.measurementCompleted === "boolean"
      ? value.measurementCompleted
      : legacyCompleted === true;
  const stages = (Array.isArray(value.stages) ? value.stages : []).map((stage) =>
    summarizePlaybackStage(record(stage)),
  );
  const playbackStages = stages.filter((stage) => (nonnegative(stage.requested) ?? 0) > 0);
  const anyAudienceObserved = stages.some((stage) => stage.sessionCountPassed !== null);
  return {
    ...report,
    schemaVersion: 2,
    measurementCompleted,
    capacityPassed:
      measurementCompleted &&
      value.error == null &&
      value.cleanupCompleted !== false &&
      playbackStages.length > 0 &&
      playbackStages.every((stage) => stage.capacityPassed === true),
    capacityScope:
      "Aggregate quality for measured local playback stages, not a per-session or production capacity guarantee",
    sessionCountPassed: anyAudienceObserved
      ? measurementCompleted &&
        value.error == null &&
        stages.length > 0 &&
        stages.every((stage) => stage.sessionCountPassed === true)
      : null,
    sessionCountScope:
      "Active-session counter returned by our owned fixture; no third-party audience counter is tested",
    frameMetric:
      "Presented/non-dropped frames: delta(totalVideoFrames - droppedVideoFrames); not total decoder work",
    stages,
  };
}

export function parseCgroupMemoryLimit(text: string | null): number | null {
  if (text === null || text.trim() === "max" || !/^\d+$/.test(text.trim())) return null;
  const bytes = Number(text.trim());
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

export function memorySafetyFailure(input: {
  workloadBytes: number;
  effectiveLimitBytes: number;
  memAvailableBytes: number | null;
  cgroups: { limitBytes: number; currentBytes: number | null }[];
}): string | null {
  const reserve = 512 * 1024 ** 2;
  if (input.workloadBytes > input.effectiveLimitBytes * 0.8)
    return "Playback workload exceeded 80% of the effective memory limit";
  if (input.memAvailableBytes !== null && input.memAvailableBytes < reserve)
    return "Host MemAvailable fell below the 512 MiB safety reserve";
  if (
    input.cgroups.some(
      (group) => group.currentBytes !== null && group.limitBytes - group.currentBytes < reserve,
    )
  ) {
    return "A cgroup memory budget has less than 512 MiB remaining";
  }
  return null;
}
