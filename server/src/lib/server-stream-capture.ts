import { AnalysisError, type StreamAnalysis } from "./stream-analysis.js";
import type { MediaCapture } from "../adapter/browser-media.js";

export type ServerCaptureState = {
  enabled: boolean; botId: number | null;
  status: "off" | "waiting" | "starting" | "capturing" | "error";
  error: string | null; audioRequested: boolean; audioAvailable: boolean;
};
export type CaptureSource = { botId: number; session: { createMediaCapture(audio: boolean): Promise<MediaCapture> } };
type Analysis = Pick<StreamAnalysis, "start" | "stopAll" | "heartbeat" | "frame" | "audio" | "state">;

/** One bounded source feeds the existing shared analysis; browser tabs are not needed. */
export class ServerStreamCapture {
  private stateValue: ServerCaptureState = { enabled: false, botId: null, status: "off", error: null, audioRequested: false, audioAvailable: false };
  private generation = 0;
  private source: CaptureSource | null = null;
  private media: MediaCapture | null = null;
  private captureId: string | null = null;
  private ticking = false;
  private frameBusy = false;
  private audioBusy = false;
  private lastFrameAt = -Infinity;
  private retryAt = 0;
  private frameSequence = 0;
  private audioSequence = 0;
  private timer: ReturnType<typeof setInterval>;

  constructor(
    private analysis: Analysis,
    private selectSource: () => CaptureSource | null,
    private changed: () => void,
    private invalidated: () => void,
    private now: () => number = Date.now,
  ) {
    this.timer = setInterval(() => { void this.tick(); }, 1000);
    this.timer.unref();
  }

  state(): ServerCaptureState { return { ...this.stateValue }; }

  start(audio: boolean) {
    if (this.stateValue.enabled || this.analysis.state().active) throw new AnalysisError(409, "Сначала остановите текущий источник анализа.");
    const state = this.analysis.state();
    if (!state.visionReady) throw new AnalysisError(409, "Анализ кадров не настроен: задайте AI_API_KEY и AI_VISION_MODEL на сервере.");
    if (audio && !state.speechReady) throw new AnalysisError(409, "Распознавание речи не настроено: задайте ASR_API_KEY на сервере.");
    this.stateValue = { enabled: true, botId: null, status: "waiting", error: null, audioRequested: audio, audioAvailable: false };
    this.retryAt = 0;
    this.changed();
    void this.tick();
    return { ok: true as const };
  }

  /** Clears shared observations immediately, without waiting for recorder/provider shutdown. */
  private reset() {
    this.generation++;
    const previous = this.media;
    this.media = null; this.source = null; this.captureId = null;
    this.frameBusy = this.audioBusy = false;
    this.lastFrameAt = -Infinity; this.frameSequence = this.audioSequence = 0;
    this.analysis.stopAll();
    this.invalidated();
    if (previous) void previous.stop().catch(() => undefined);
    this.stateValue.botId = null; this.stateValue.audioAvailable = false;
  }

  stop() {
    if (this.stateValue.enabled) this.reset();
    this.stateValue = { enabled: false, botId: null, status: "off", error: null, audioRequested: false, audioAvailable: false };
    this.changed();
    return { ok: true as const };
  }

  dispose() { this.stop(); clearInterval(this.timer); }

  refreshSource() {
    if (!this.stateValue.enabled) return;
    const selected = this.selectSource();
    if (this.source && (this.source.botId !== selected?.botId || this.source.session !== selected.session)) {
      this.reset(); this.stateValue.status = "waiting"; this.changed();
    }
    void this.tick();
  }

  async tick(): Promise<void> {
    if (!this.stateValue.enabled || this.ticking) return;
    this.ticking = true;
    let generation = this.generation;
    try {
      const selected = this.selectSource();
      if (this.source && (this.source.botId !== selected?.botId || this.source.session !== selected.session)) {
        this.reset(); generation = this.generation;
      }
      if (!selected) {
        this.stateValue.status = "waiting"; this.stateValue.error = null; this.changed(); return;
      }
      if (!this.media) {
        if (this.now() < this.retryAt) return;
        this.stateValue.status = "starting"; this.stateValue.botId = selected.botId; this.stateValue.error = null;
        this.changed();
        const media = await selected.session.createMediaCapture(this.stateValue.audioRequested);
        if (!this.stateValue.enabled || generation !== this.generation) { void media.stop().catch(() => undefined); return; }
        const current = this.selectSource();
        if (current?.botId !== selected.botId || current.session !== selected.session) { void media.stop().catch(() => undefined); return; }
        this.media = media; this.source = selected;
        this.captureId = this.analysis.start(this.stateValue.audioRequested).sessionId;
      }
      const id = this.captureId!;
      this.analysis.heartbeat(id);
      const frame = this.now() - this.lastFrameAt >= 5000 && !this.frameBusy;
      const sample = await this.media.poll(frame);
      if (!this.stateValue.enabled || generation !== this.generation) return;
      const current = this.selectSource();
      if (current?.session !== this.source?.session || current?.botId !== this.source?.botId) { this.refreshSource(); return; }
      this.stateValue.status = "capturing";
      this.stateValue.audioAvailable = sample.audioAvailable;
      this.stateValue.error = sample.error;
      if (frame) this.lastFrameAt = this.now();
      if (sample.frame && sample.frame.ageMs <= 30_000 && !this.frameBusy) {
        this.frameBusy = true;
        void this.analysis.frame(id, ++this.frameSequence, sample.frame.bytes, sample.frame.ageMs)
          .catch(() => undefined) // Provider errors already live in analysis.errors.
          .finally(() => { if (generation === this.generation) { this.frameBusy = false; this.changed(); } });
      }
      if (sample.audio && sample.audio.ageMs <= 30_000 && !this.audioBusy) {
        this.audioBusy = true;
        void this.analysis.audio(id, ++this.audioSequence, sample.audio.mimeType, sample.audio.bytes, sample.audio.ageMs)
          .catch(() => undefined)
          .finally(() => { if (generation === this.generation) { this.audioBusy = false; this.changed(); } });
      }
      this.changed();
    } catch (error) {
      if (generation !== this.generation || !this.stateValue.enabled) return;
      this.reset();
      this.stateValue.status = "error";
      this.stateValue.error = error instanceof AnalysisError ? error.message : "Захват плеера прерван. Повторная попытка через 5 секунд.";
      this.retryAt = this.now() + 5000;
      this.changed();
    } finally { this.ticking = false; }
  }
}
