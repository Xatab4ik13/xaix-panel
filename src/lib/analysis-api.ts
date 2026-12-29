import { api, type ApiOptions } from "@/lib/api";

export type AnalysisState = {
  active: boolean;
  source: "browser" | "server" | null;
  server: {
    enabled: boolean;
    botId: number | null;
    status: "off" | "waiting" | "starting" | "capturing" | "error";
    error: string | null;
    audioRequested: boolean;
    audioAvailable: boolean;
  };
  visionReady: boolean;
  speechReady: boolean;
  audioEnabled: boolean;
  visual: { text: string; at: number } | null;
  transcript: { id: number; text: string; at: number }[];
  errors: { vision: string | null; speech: string | null };
  busy: { vision: boolean; speech: boolean };
  lastFrameAt: number | null;
  lastAudioAt: number | null;
  fresh: boolean;
  running: boolean;
  paused: boolean;
  streamUrl: string;
  streamVersion: number;
  waitingForContext: boolean;
  aiReady: boolean;
};

export type AnalysisRequest = <T = unknown>(
  path: string,
  body?: unknown,
  options?: ApiOptions,
) => Promise<T>;

// Reuse the main API's Bearer authentication and centralized logout handling.
export const analysisRequest: AnalysisRequest = (path, body, options) =>
  api(body === undefined ? "GET" : "POST", `/analysis/${path}`, body, options);
