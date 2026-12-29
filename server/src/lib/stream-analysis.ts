import { randomUUID } from "node:crypto";
import type { StreamProviders } from "./stream-ai.js";

const FRESH_MS = 45_000;
const LEASE_MS = 20_000;
export const FRAME_BYTES = 384 * 1024;
export const AUDIO_BYTES = 2 * 1024 * 1024;
type Observation = { text: string; at: number };
type Transcript = Observation & { id: number };
type Channel = "vision" | "speech";
type Capture = {
  id: string;
  audio: boolean;
  touchedAt: number;
  controller: AbortController;
  sequence: Record<Channel, number>;
};

export class AnalysisError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** One bounded, ephemeral context for all chat accounts watching a single capture. */
export class StreamAnalysis {
  private capture?: Capture;
  private visual: Observation | null = null;
  private transcript: Transcript[] = [];
  private lastFrameAt: number | null = null;
  private lastAudioAt: number | null = null;
  private errors: Record<Channel, string | null> = { vision: null, speech: null };
  private busy: Record<Channel, boolean> = { vision: false, speech: false };
  private transcriptId = 0;
  private closed = false;
  private timer: ReturnType<typeof setInterval>;

  constructor(private providers: StreamProviders, private now: () => number = Date.now) {
    this.timer = setInterval(() => this.expire(), 1000);
    this.timer.unref();
  }

  private expire() {
    if (this.capture && this.now() - this.capture.touchedAt >= LEASE_MS) this.clear();
  }

  private clear() {
    this.capture?.controller.abort();
    this.capture = undefined;
    this.visual = null;
    this.transcript = [];
    this.lastFrameAt = this.lastAudioAt = null;
    this.errors = { vision: null, speech: null };
    this.busy = { vision: false, speech: false };
  }

  private require(id: string): Capture {
    this.expire();
    if (this.closed || !this.capture || this.capture.id !== id) throw new AnalysisError(409, "Захват завершён или заменён. Выберите трансляцию заново.");
    return this.capture;
  }

  start(audio: boolean) {
    if (this.closed) throw new AnalysisError(409, "Сервис анализа остановлен");
    this.expire();
    if (this.capture) throw new AnalysisError(409, "Анализ уже запущен в другой вкладке. Сначала остановите текущий захват.");
    if (!this.providers.visionReady) throw new AnalysisError(409, "Анализ кадров не настроен: задайте AI_API_KEY и AI_VISION_MODEL на сервере.");
    if (audio && !this.providers.speechReady) throw new AnalysisError(409, "Распознавание речи не настроено: задайте ASR_API_KEY на сервере.");
    this.clear();
    this.capture = { id: randomUUID(), audio, touchedAt: this.now(), controller: new AbortController(), sequence: { vision: 0, speech: 0 } };
    return { sessionId: this.capture.id };
  }

  heartbeat(id: string) { this.require(id).touchedAt = this.now(); return { ok: true }; }
  stop(id: string) { this.require(id); this.clear(); return { ok: true }; }
  stopAll() { this.clear(); }
  dispose() { this.closed = true; clearInterval(this.timer); this.clear(); }

  context() {
    this.expire();
    if (!this.capture) return null;
    const cutoff = this.now() - FRESH_MS;
    const visual = this.visual && this.visual.at > cutoff ? { ...this.visual } : null;
    const transcript = this.transcript.filter(item => item.at > cutoff).map(item => ({ ...item }));
    if (!visual && !transcript.length) return null;
    const observedAt = Math.max(visual?.at ?? -Infinity, ...transcript.map(item => item.at));
    return { captureId: this.capture.id, observedAt, visual, transcript };
  }

  state() {
    const context = this.context();
    return {
      active: !!this.capture,
      visionReady: this.providers.visionReady,
      speechReady: this.providers.speechReady,
      audioEnabled: this.capture?.audio ?? false,
      visual: this.visual ? { ...this.visual } : null,
      transcript: this.transcript.map(item => ({ ...item })),
      errors: { ...this.errors }, busy: { ...this.busy },
      lastFrameAt: this.lastFrameAt, lastAudioAt: this.lastAudioAt,
      fresh: !!context,
    };
  }

  private begin(id: string, channel: Channel, sequence: number, ageMs: number) {
    const capture = this.require(id);
    if (channel === "speech" && !capture.audio) throw new AnalysisError(409, "В этом захвате звук не включён.");
    if (!Number.isSafeInteger(sequence) || sequence < 1) throw new AnalysisError(400, "Недопустимый номер фрагмента");
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > 30_000) throw new AnalysisError(400, "Недопустимый возраст медиафрагмента");
    if (sequence <= capture.sequence[channel]) throw new AnalysisError(409, "Фрагмент уже обработан или устарел");
    if (this.busy[channel]) throw new AnalysisError(429, "Предыдущий фрагмент ещё обрабатывается");
    const at = this.now();
    const previous = channel === "vision" ? this.lastFrameAt : this.lastAudioAt;
    if (previous !== null && at - previous < (channel === "vision" ? 3000 : 2000)) throw new AnalysisError(429, "Слишком частая отправка фрагментов");
    capture.sequence[channel] = sequence;
    capture.touchedAt = at;
    this.busy[channel] = true;
    if (channel === "vision") this.lastFrameAt = at;
    else this.lastAudioAt = at;
    return { capture, at: at - ageMs };
  }

  private async analyze(id: string, channel: Channel, sequence: number, ageMs: number, run: (signal: AbortSignal) => Promise<string>) {
    const { capture, at } = this.begin(id, channel, sequence, ageMs);
    try {
      const text = (await run(capture.controller.signal)).trim();
      this.require(id);
      this.errors[channel] = null;
      if (channel === "vision") {
        if (!text) throw new Error("Модель не вернула описание кадра");
        this.visual = { text: text.slice(0, 1000), at };
      } else if (text) {
        this.transcript.push({ id: ++this.transcriptId, text: text.slice(0, 4000), at });
        this.transcript = this.transcript.filter(item => this.now() - item.at < 90_000).slice(-8);
        while (this.transcript.reduce((length, item) => length + item.text.length, 0) > 12_000) this.transcript.shift();
      }
      return { ok: true, state: this.state() };
    } catch (error) {
      this.expire();
      if (this.capture?.id !== id) throw new AnalysisError(409, "Захват завершён. Ответ анализа отброшен.");
      const message = error instanceof Error ? error.message : "Ошибка анализа трансляции";
      this.errors[channel] = message;
      throw new AnalysisError(error instanceof AnalysisError ? error.status : 502, message);
    } finally {
      if (this.capture?.id === id) this.busy[channel] = false;
    }
  }

  frame(id: string, sequence: number, jpeg: Buffer, ageMs = 0) {
    if (jpeg.length < 4 || jpeg.length > FRAME_BYTES || jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) throw new AnalysisError(400, "Нужен JPEG-кадр до 384 КБ");
    return this.analyze(id, "vision", sequence, ageMs, signal => this.providers.describeFrame(jpeg, signal));
  }

  audio(id: string, sequence: number, mimeType: string, audio: Buffer, ageMs = 0) {
    const valid = mimeType === "audio/webm" ? audio.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
      : mimeType === "audio/ogg" ? audio.subarray(0, 4).toString() === "OggS"
        : mimeType === "audio/wav" ? audio.subarray(0, 4).toString() === "RIFF" && audio.subarray(8, 12).toString() === "WAVE"
          : mimeType === "audio/mp4" ? audio.subarray(4, 8).toString() === "ftyp" : false;
    if (!valid || audio.length < 12 || audio.length > AUDIO_BYTES) throw new AnalysisError(400, "Нужен самостоятельный аудиофайл WebM, OGG, MP4 или WAV до 2 МБ");
    return this.analyze(id, "speech", sequence, ageMs, signal => this.providers.transcribe(audio, mimeType, signal));
  }
}

export function decodeMediaBase64(data: string, limit: number) {
  if (data.length > Math.ceil(limit / 3) * 4 || !data.length || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new AnalysisError(400, "Некорректный или слишком большой медиафрагмент");
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > limit || bytes.toString("base64") !== data) throw new AnalysisError(400, "Некорректный медиафрагмент");
  return bytes;
}

export type AnalysisState = ReturnType<StreamAnalysis["state"]>;
export type AnalysisContext = NonNullable<ReturnType<StreamAnalysis["context"]>>;
