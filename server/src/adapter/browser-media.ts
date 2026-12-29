import { randomUUID } from "node:crypto";
import type { Page } from "playwright-core";

export type MediaSample = {
  frame?: { bytes: Buffer; ageMs: number };
  audio?: { bytes: Buffer; mimeType: string; ageMs: number };
  audioAvailable: boolean;
  error: string | null;
};
export interface MediaCapture {
  poll(frame: boolean): Promise<MediaSample>;
  stop(): Promise<void>;
}

/** Reads only the page's existing video. No microphone, synthesized media or page screenshot. */
export class BrowserMediaCapture implements MediaCapture {
  private readonly id = randomUUID();
  private stopped = false;
  constructor(private page: Page, private timeoutMs = 4000) {}

  private async bounded<T>(task: Promise<T>, ms = this.timeoutMs): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([task, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Плеер не отвечает на захват медиа")), ms);
      })]);
    } finally { clearTimeout(timer); }
  }

  async start(audio: boolean): Promise<this> {
    try { await this.bounded(this.page.evaluate(({ id, audio }) => {
      type Clip = { data: string; mimeType: string; at: number };
      type State = {
        id: string; stopped: boolean; video: HTMLVideoElement | null;
        recorder: MediaRecorder | null; stream: MediaStream | null;
        timer: ReturnType<typeof setTimeout> | null; clip: Clip | null;
        audioAvailable: boolean; error: string | null; previousTime: number | null;
        clipVersion: number; stop(): void; poll(frame: boolean): unknown;
      };
      const win = window as unknown as { __streamMedia?: State };
      win.__streamMedia?.stop();
      const state: State = {
        id, stopped: false, video: null, recorder: null, stream: null, timer: null,
        clip: null, audioAvailable: false, error: null, previousTime: null, clipVersion: 0,
        stop() {
          this.stopped = true; this.clipVersion += 2; this.clip = null;
          if (this.timer !== null) clearTimeout(this.timer);
          if (this.recorder) {
            this.recorder.ondataavailable = null; this.recorder.onstop = null; this.recorder.onerror = null;
            if (this.recorder.state !== "inactive") { try { this.recorder.stop(); } catch { /* already stopped */ } }
          }
          this.stream?.getTracks().forEach(track => track.stop());
          this.recorder = null; this.stream = null;
        },
        poll: () => ({}),
      };
      const stopAudio = () => {
        state.clipVersion += 2; state.clip = null;
        if (state.timer !== null) clearTimeout(state.timer);
        const recorder = state.recorder;
        if (recorder) {
          recorder.ondataavailable = null; recorder.onstop = null; recorder.onerror = null;
          if (recorder.state !== "inactive") { try { recorder.stop(); } catch { /* already stopped */ } }
        }
        state.stream?.getTracks().forEach(track => track.stop());
        state.recorder = null; state.stream = null; state.audioAvailable = false;
      };
      const beginAudio = () => {
        if (!audio || state.stopped || state.recorder || !state.video) return;
        const video = state.video as HTMLVideoElement & { captureStream?: () => MediaStream };
        if (typeof video.captureStream !== "function" || typeof MediaRecorder === "undefined") {
          state.error = "Этот плеер не поддерживает захват существующей аудиодорожки"; return;
        }
        try {
          const stream = video.captureStream();
          stream.getVideoTracks().forEach(track => { track.stop(); stream.removeTrack(track); });
          const tracks = stream.getAudioTracks().filter(track => track.readyState === "live");
          if (!tracks.length) { stream.getTracks().forEach(track => track.stop()); state.audioAvailable = false; return; }
          state.stream = stream; state.audioAvailable = true;
          const mimeType = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"].find(type => MediaRecorder.isTypeSupported(type));
          if (!mimeType) { stopAudio(); state.error = "Браузер не поддерживает формат записи аудио"; return; }
          const record = () => {
            if (state.stopped || !state.stream || !state.video || state.video.paused || state.video.ended) { stopAudio(); return; }
            const version = ++state.clipVersion;
            const chunks: Blob[] = [];
            let bytes = 0;
            const recorder = new MediaRecorder(state.stream, { mimeType, audioBitsPerSecond: 64000 });
            state.recorder = recorder;
            recorder.ondataavailable = event => { bytes += event.data.size; if (bytes <= 2 * 1024 * 1024) chunks.push(event.data); };
            recorder.onerror = () => { stopAudio(); state.error = "Запись аудиодорожки прервана"; };
            recorder.onstop = () => {
              if (state.stopped || state.recorder !== recorder) return;
              const at = Date.now();
              const blob = new Blob(chunks, { type: mimeType });
              if (blob.size >= 12 && bytes <= 2 * 1024 * 1024) {
                void blob.arrayBuffer().then(buffer => {
                  if (state.stopped || version < state.clipVersion - 1) return;
                  const data = new Uint8Array(buffer);
                  let binary = "";
                  for (let offset = 0; offset < data.length; offset += 32768) binary += String.fromCharCode(...data.subarray(offset, offset + 32768));
                  state.clip = { data: btoa(binary), mimeType: mimeType.split(";")[0]!, at };
                }).catch(() => { if (!state.stopped) state.error = "Не удалось прочитать аудиофрагмент"; });
              }
              state.recorder = null;
              try { record(); } catch { stopAudio(); state.error = "Запись аудиодорожки прервана"; }
            };
            recorder.start();
            state.timer = setTimeout(() => { if (recorder.state !== "inactive") { try { recorder.stop(); } catch { stopAudio(); } } }, 6000);
          };
          record();
        } catch { stopAudio(); state.error = "Не удалось захватить существующую аудиодорожку плеера"; }
      };
      state.poll = frame => {
        if (state.stopped) throw new Error("Захват медиа остановлен");
        const videos = Array.from(document.querySelectorAll("video")).filter(video => {
          const bounds = video.getBoundingClientRect();
          return bounds.width > 0 && bounds.height > 0;
        }).sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
        const video = videos[0] ?? null;
        if (video !== state.video) { stopAudio(); state.video = video; state.previousTime = null; }
        state.error = null;
        let captured: { data: string; at: number } | undefined;
        if (!video || !video.videoWidth || video.readyState < 2 || video.paused || video.ended) {
          stopAudio(); state.error = "Нет воспроизводимого видео: кадры и звук ещё не получены";
        } else {
          beginAudio();
          if (frame) {
            if (state.previousTime === video.currentTime) state.error = "Плеер не продвигается: новый кадр ещё не получен";
            else {
              try {
                const canvas = document.createElement("canvas");
                const scale = Math.min(1, 640 / video.videoWidth, 360 / video.videoHeight);
                canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
                canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
                const context = canvas.getContext("2d");
                if (!context) throw new Error("canvas unavailable");
                context.drawImage(video, 0, 0, canvas.width, canvas.height);
                const data = canvas.toDataURL("image/jpeg", 0.7).split(",")[1];
                if (data && data.length <= 524288) captured = { data, at: Date.now() };
                else state.error = "Не удалось получить ограниченный JPEG-кадр";
              } catch { state.error = "Плеер не разрешает чтение кадра (CORS или защищённое видео)"; }
            }
            state.previousTime = video.currentTime;
          }
        }
        const clip = state.clip; state.clip = null;
        return { frame: captured, audio: clip, audioAvailable: state.audioAvailable, error: state.error };
      };
      win.__streamMedia = state;
    }, { id: this.id, audio })); }
    catch (error) { await this.stop(); throw error; }
    if (this.stopped) await this.stop();
    return this;
  }

  async poll(frame: boolean): Promise<MediaSample> {
    if (this.stopped) throw new Error("Захват медиа остановлен");
    const sample = await this.bounded(this.page.evaluate(({ id, frame }) => {
      const state = (window as unknown as { __streamMedia?: { id: string; poll(frame: boolean): unknown } }).__streamMedia;
      if (!state || state.id !== id) throw new Error("Плеер или страница изменились; требуется новый захват");
      return state.poll(frame) as { frame?: { data: string; at: number }; audio?: { data: string; at: number; mimeType: string }; audioAvailable: boolean; error: string | null };
    }, { id: this.id, frame }));
    const age = (at: number) => Math.max(0, Date.now() - at);
    return {
      frame: sample.frame ? { bytes: Buffer.from(sample.frame.data, "base64"), ageMs: age(sample.frame.at) } : undefined,
      audio: sample.audio ? { bytes: Buffer.from(sample.audio.data, "base64"), mimeType: sample.audio.mimeType, ageMs: age(sample.audio.at) } : undefined,
      audioAvailable: sample.audioAvailable, error: sample.error,
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.bounded(this.page.evaluate(id => {
      const state = (window as unknown as { __streamMedia?: { id: string; stop(): void } }).__streamMedia;
      if (state?.id === id) state.stop();
    }, this.id), Math.min(1500, this.timeoutMs)).catch(() => undefined);
  }
}
