import { ApiError } from "@/lib/api";
import { analysisRequest, type AnalysisRequest } from "@/lib/analysis-api";

export type CaptureSnapshot = {
  starting: boolean;
  capturing: boolean;
  audio: boolean;
  notice: string;
  error: string | null;
  droppedAudio: number;
};

export const idleCapture: CaptureSnapshot = {
  starting: false,
  capturing: false,
  audio: false,
  notice: "Захват не запущен. ИИ-боты ждут свежего контекста.",
  error: null,
  droppedAudio: 0,
};

type AudioClip = {
  blob: Blob;
  mimeType: string;
  sequence: number;
  capturedAt: number;
};

type CaptureDependencies = {
  video: HTMLVideoElement;
  onChange: (snapshot: CaptureSnapshot) => void;
  request?: AnalysisRequest;
  getDisplayMedia?: (options: DisplayMediaStreamOptions) => Promise<MediaStream>;
  captureFrame?: (video: HTMLVideoElement) => Promise<Blob | null>;
  createAudioStream?: (tracks: MediaStreamTrack[]) => MediaStream;
  createRecorder?: (stream: MediaStream, options: MediaRecorderOptions) => MediaRecorder;
  audioMimeType?: () => string | undefined;
  encode?: (blob: Blob) => Promise<string>;
  now?: () => number;
};

const MAX_AUDIO_BYTES = 2 * 1024 * 1024;
const MAX_AGE_MS = 15_000;

async function encodeBlob(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 32_768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  }
  return btoa(binary);
}

async function captureVideoFrame(video: HTMLVideoElement): Promise<Blob | null> {
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
  const canvas = document.createElement("canvas");
  const ratio = Math.min(640 / video.videoWidth, 360 / video.videoHeight, 1);
  canvas.width = Math.max(1, Math.round(video.videoWidth * ratio));
  canvas.height = Math.max(1, Math.round(video.videoHeight * ratio));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Не удалось подготовить кадр");
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.7));
}

function supportedAudioMime(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  return ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"].find((type) =>
    MediaRecorder.isTypeSupported(type),
  );
}

/** Owns only user-selected tab media. No microphone or media persistence. */
export class StreamCapture {
  private snapshot: CaptureSnapshot = { ...idleCapture };
  private epoch = 0;
  private disposed = false;
  private id: string | null = null;
  private streamVersion: number | null = null;
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private frameTimer: ReturnType<typeof setInterval> | null = null;
  private leaseTimer: ReturnType<typeof setInterval> | null = null;
  private recordTimer: ReturnType<typeof setTimeout> | null = null;
  private requests = new Set<AbortController>();
  private frameBusy = false;
  private audioBusy = false;
  private heartbeatBusy = false;
  private pendingAudio: AudioClip | null = null;
  private frameSequence = 0;
  private audioSequence = 0;
  private readonly request: AnalysisRequest;
  private readonly now: () => number;
  private readonly encode: (blob: Blob) => Promise<string>;

  constructor(private readonly deps: CaptureDependencies) {
    this.request = deps.request ?? analysisRequest;
    this.now = deps.now ?? (() => performance.now());
    this.encode = deps.encode ?? encodeBlob;
  }

  get revision() {
    return this.epoch;
  }
  get sessionId() {
    return this.id;
  }
  get state() {
    return this.snapshot;
  }

  private update(patch: Partial<CaptureSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    if (!this.disposed) this.deps.onChange(this.snapshot);
  }

  private current(generation: number) {
    return generation === this.epoch && !this.disposed;
  }

  private async call<T>(path: string, body: unknown, timeout = 40_000, cancel = true): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    if (cancel) this.requests.add(controller);
    try {
      return await this.request<T>(path, body, { signal: controller.signal });
    } finally {
      clearTimeout(timer);
      this.requests.delete(controller);
    }
  }

  private revoke(id: string | null) {
    if (id)
      void this.request("stop", { sessionId: id }, { keepalive: true }).catch(() => undefined);
  }

  stop(reason = "Анализ остановлен. ИИ-боты ждут нового контекста.") {
    this.epoch++;
    this.streamVersion = null;
    if (this.recordTimer !== null) clearTimeout(this.recordTimer);
    if (this.frameTimer !== null) clearInterval(this.frameTimer);
    if (this.leaseTimer !== null) clearInterval(this.leaseTimer);
    this.recordTimer = this.frameTimer = this.leaseTimer = null;
    if (this.recorder) {
      this.recorder.ondataavailable = this.recorder.onstop = this.recorder.onerror = null;
      if (this.recorder.state !== "inactive") {
        try {
          this.recorder.stop();
        } catch {
          /* Track cleanup must still run. */
        }
      }
      this.recorder = null;
    }
    const previousStream = this.stream;
    this.stream = null;
    previousStream?.getTracks().forEach((track) => track.stop());
    this.deps.video.srcObject = null;
    this.requests.forEach((controller) => controller.abort());
    this.requests.clear();
    // Clear ownership before revoke: a 401 can synchronously cause global logout.
    const previousId = this.id;
    this.id = null;
    this.revoke(previousId);
    this.frameBusy = this.audioBusy = this.heartbeatBusy = false;
    this.pendingAudio = null;
    this.update({ starting: false, capturing: false, audio: false, notice: reason });
  }

  dispose() {
    this.disposed = true;
    this.stop("Захват остановлен при закрытии страницы.");
  }

  synchronize(state: { running: boolean; streamVersion: number; active?: boolean }) {
    if (this.streamVersion === null) return;
    if (!state.running || state.streamVersion !== this.streamVersion) {
      this.stop("Менеджер остановлен или трансляция изменилась. Выбери источник заново.");
    } else if (this.id && state.active === false) {
      this.stop("Сессия анализа завершилась. Выбери трансляцию заново.");
    }
  }

  private failed(error: unknown, generation: number, prefix: string) {
    if (!this.current(generation)) return;
    if (error instanceof ApiError && [401, 404, 409].includes(error.status)) {
      this.stop("Сессия анализа завершилась. Выбери трансляцию заново.");
    }
    this.update({
      error: `${prefix}: ${error instanceof Error ? error.message : "Неизвестная ошибка"}`,
    });
  }

  private recovered(prefix: string, generation: number) {
    if (this.current(generation) && this.snapshot.error?.startsWith(`${prefix}:`)) {
      this.update({ error: null });
    }
  }

  async start(options: { audio: boolean; streamVersion: number }) {
    if (this.disposed || this.snapshot.starting || this.id) return;
    const generation = ++this.epoch;
    this.streamVersion = options.streamVersion;
    this.frameSequence = this.audioSequence = 0;
    this.update({
      starting: true,
      error: null,
      droppedAudio: 0,
      notice: "Выбери вкладку со своей трансляцией и разреши передачу её звука.",
    });
    let chosen: MediaStream | null = null;
    try {
      // Must be invoked in the click gesture, before any network await.
      chosen = await (
        this.deps.getDisplayMedia ?? ((args) => navigator.mediaDevices.getDisplayMedia(args))
      )({ video: true, audio: options.audio });
      if (!this.current(generation)) {
        chosen.getTracks().forEach((track) => track.stop());
        return;
      }
      this.stream = chosen;
      if (!chosen.getVideoTracks().some((track) => track.readyState !== "ended")) {
        throw new Error("Источник не содержит активную видеодорожку");
      }
      const audioTracks = chosen.getAudioTracks().filter((track) => track.readyState !== "ended");
      const mimeType = (this.deps.audioMimeType ?? supportedAudioMime)();
      const withAudio = options.audio && audioTracks.length > 0 && !!mimeType;
      if (!withAudio) audioTracks.forEach((track) => track.stop());
      chosen
        .getTracks()
        .filter((track) => track.readyState !== "ended")
        .forEach((track) =>
          track.addEventListener(
            "ended",
            () => {
              if (this.current(generation))
                this.stop("Передача вкладки завершена. Для продолжения выбери её снова.");
            },
            { once: true },
          ),
        );
      // Keep the start response readable after local cancellation so its lease can be revoked.
      const created = await this.call<{ sessionId: string }>(
        "start",
        { audio: withAudio, streamVersion: options.streamVersion },
        5_000,
        false,
      );
      if (!this.current(generation)) {
        this.revoke(created.sessionId);
        chosen.getTracks().forEach((track) => track.stop());
        return;
      }
      this.id = created.sessionId;
      this.deps.video.srcObject = chosen;
      this.deps.video.muted = true;
      await this.deps.video.play();
      if (!this.current(generation)) return;
      this.update({
        starting: false,
        capturing: true,
        audio: withAudio,
        notice: withAudio
          ? "Кадры передаются раз в 5 секунд, речь — целыми фрагментами по 6 секунд."
          : "Передаются только кадры. Для речи выбери вкладку со звуком и включи передачу её звука.",
      });
      this.frameTimer = setInterval(() => void this.sendFrame(generation), 5_000);
      this.leaseTimer = setInterval(() => void this.heartbeat(generation), 5_000);
      void this.sendFrame(generation);
      if (withAudio && mimeType) this.recordSegment(generation, mimeType);
    } catch (error) {
      if (!this.current(generation)) {
        chosen?.getTracks().forEach((track) => track.stop());
        return;
      }
      this.stop();
      this.update({
        error:
          error instanceof Error && error.name === "NotAllowedError"
            ? "Выбор трансляции отменён или браузер не разрешил передачу."
            : error instanceof Error
              ? error.message
              : "Не удалось запустить захват",
      });
    }
  }

  private async sendFrame(generation: number) {
    if (!this.current(generation) || !this.id || this.frameBusy) return;
    this.frameBusy = true;
    try {
      const capturedAt = this.now();
      const image = await (this.deps.captureFrame ?? captureVideoFrame)(this.deps.video);
      if (!this.current(generation) || !image) return;
      if (image.size > 300_000) throw new Error("Кадр слишком большой");
      const data = await this.encode(image);
      if (!this.current(generation) || !this.id) return;
      const ageMs = Math.max(0, Math.round(this.now() - capturedAt));
      if (ageMs > MAX_AGE_MS) return;
      await this.call("frame", { sessionId: this.id, sequence: ++this.frameSequence, ageMs, data });
      this.recovered("Захват кадра", generation);
    } catch (error) {
      this.failed(error, generation, "Захват кадра");
    } finally {
      if (this.current(generation)) this.frameBusy = false;
    }
  }

  private dropAudio() {
    this.update({ droppedAudio: this.snapshot.droppedAudio + 1 });
  }

  private async uploadAudio(item: AudioClip, generation: number) {
    if (!this.current(generation) || !this.id) return;
    this.audioBusy = true;
    try {
      if (this.now() - item.capturedAt > MAX_AGE_MS) {
        this.dropAudio();
        return;
      }
      const data = await this.encode(item.blob);
      if (!this.current(generation) || !this.id) return;
      const ageMs = Math.max(0, Math.round(this.now() - item.capturedAt));
      if (ageMs > MAX_AGE_MS) {
        this.dropAudio();
        return;
      }
      await this.call("audio", {
        sessionId: this.id,
        sequence: item.sequence,
        mimeType: item.mimeType,
        ageMs,
        data,
      });
      this.recovered("Распознавание речи", generation);
    } catch (error) {
      this.failed(error, generation, "Распознавание речи");
    } finally {
      if (this.current(generation)) {
        this.audioBusy = false;
        const next = this.pendingAudio;
        this.pendingAudio = null;
        if (next) void this.uploadAudio(next, generation);
      }
    }
  }

  private recordSegment(generation: number, mimeType: string) {
    if (!this.current(generation) || !this.stream || !this.id) return;
    try {
      const audio = (this.deps.createAudioStream ?? ((tracks) => new MediaStream(tracks)))(
        this.stream.getAudioTracks(),
      );
      const next = (
        this.deps.createRecorder ?? ((stream, options) => new MediaRecorder(stream, options))
      )(audio, { mimeType, audioBitsPerSecond: 64_000 });
      this.recorder = next;
      const parts: Blob[] = [];
      let bytes = 0;
      next.ondataavailable = (event) => {
        if (!this.current(generation) || !event.data.size) return;
        bytes += event.data.size;
        if (bytes <= MAX_AUDIO_BYTES) parts.push(event.data);
      };
      next.onerror = () => {
        if (!this.current(generation)) return;
        this.stop();
        this.update({ error: "Браузер не смог записать звук выбранной вкладки." });
      };
      next.onstop = () => {
        if (!this.current(generation)) return;
        const capturedAt = this.now();
        if (this.recordTimer !== null) clearTimeout(this.recordTimer);
        this.recorder = null;
        // New recorder per clip: every upload has its own complete media container.
        this.recordSegment(generation, mimeType);
        if (!this.current(generation)) return;
        if (bytes > MAX_AUDIO_BYTES) {
          this.dropAudio();
          return;
        }
        const blob = new Blob(parts, { type: mimeType });
        if (!blob.size) return;
        const item = {
          blob,
          mimeType: mimeType.split(";")[0]!,
          sequence: ++this.audioSequence,
          capturedAt,
        };
        if (this.audioBusy) {
          if (this.pendingAudio) this.dropAudio();
          this.pendingAudio = item;
        } else void this.uploadAudio(item, generation);
      };
      next.start();
      this.recordTimer = setTimeout(() => {
        if (this.current(generation) && next.state !== "inactive") next.stop();
      }, 6_000);
    } catch (error) {
      if (!this.current(generation)) return;
      this.stop();
      this.update({
        error: `Запись звука: ${error instanceof Error ? error.message : "Неизвестная ошибка"}`,
      });
    }
  }

  private async heartbeat(generation: number) {
    if (!this.current(generation) || !this.id || this.heartbeatBusy) return;
    this.heartbeatBusy = true;
    try {
      await this.call("heartbeat", { sessionId: this.id }, 5_000);
      this.recovered("Связь с анализатором", generation);
    } catch (error) {
      this.failed(error, generation, "Связь с анализатором");
    } finally {
      if (this.current(generation)) this.heartbeatBusy = false;
    }
  }
}
