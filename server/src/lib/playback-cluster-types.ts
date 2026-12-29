import type { BotProxy } from "./proxies.js";
import type { PlaybackState } from "./playback-viewers.js";
import type { ScreenshotResponse, ScreenshotState } from "./playback-screenshots.js";

export const CLUSTER_MAX_SESSIONS = 500;
export const WORKER_MAX_SESSIONS = 100;
export const WORKER_PROTOCOL_VERSION = 1;
export const WORKER_LEASE_MS = 45_000;

export type PlaybackAssignment = { slot: number; proxy: BotProxy };
export type WorkerPrepare = {
  runId: string;
  url: string;
  leaseUntil: number;
  assignments: PlaybackAssignment[];
};
export type WorkerPhase = "idle" | "preparing" | "prepared" | "starting" | "running" | "stopping" | "failed";
export type WorkerEgress = { slot: number; ip: string; checkedAt: number };
export type PlaybackWorkerState = {
  protocolVersion: 1;
  workerId: string;
  capacity: number;
  runId: string | null;
  phase: WorkerPhase;
  leaseUntil: number | null;
  assignedSlots: number[];
  prepared: number;
  egress: WorkerEgress[];
  playback: PlaybackState | null;
  error: string | null;
};
export type PlaybackWorkerConfig = { id: string; origin: string; token: string; capacity: number };
export type ClusterWorkerView = {
  id: string;
  capacity: number;
  assigned: number;
  opened: number;
  playing: number;
  failed: number;
  phase: WorkerPhase | "offline" | "unknown";
  reachable: boolean;
  lastSeen: string | null;
  error: string | null;
};
export type PlaybackClusterState = PlaybackState & {
  mode: "local" | "cluster";
  maxSessions: number;
  runId: string | null;
  phase: "idle" | "preparing" | "starting" | "running" | "stopping" | "recovering" | "failed";
  prepared: number;
  verifiedIPs: number;
  uniqueIPs: number | null;
  ipCheckedAt: string | null;
  uncertainSessions: number;
  workers: ClusterWorkerView[];
};
export type PlaybackControl = {
  screenshotState?(): ScreenshotState;
  screenshot?(runId: string, botId: number, refresh: boolean): Promise<ScreenshotResponse>;
  state(): PlaybackState | PlaybackClusterState;
  start(input: { url: string; count: number }): unknown | Promise<unknown>;
  stop(): unknown | Promise<unknown>;
  close(): Promise<unknown>;
};
