import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type ApiOptions } from "@/lib/api";
import type { AnalysisRequest } from "@/lib/analysis-api";
import { StreamCapture } from "@/lib/stream-capture";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

class Track extends EventTarget {
  readyState = "live";
  stop = vi.fn(() => {
    this.readyState = "ended";
  });
  end() {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
}

class Recorder {
  state: RecordingState = "inactive";
  ondataavailable: ((event: BlobEvent) => void) | null = null;
  onstop: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  start = vi.fn(() => {
    this.state = "recording";
    this.chunk("container-header");
  });
  stop = vi.fn(() => {
    this.chunk("container-footer");
    this.state = "inactive";
    this.onstop?.(new Event("stop"));
  });
  chunk(value: string) {
    this.ondataavailable?.({ data: new Blob([value]) } as BlobEvent);
  }
}

const controllers: StreamCapture[] = [];
function fixture(audio = false) {
  const videoTrack = new Track();
  const audioTrack = new Track();
  const tracks = audio ? [videoTrack, audioTrack] : [videoTrack];
  const stream = {
    getTracks: () => tracks,
    getVideoTracks: () => [videoTrack],
    getAudioTracks: () => (audio ? [audioTrack] : []),
  } as unknown as MediaStream;
  const video = document.createElement("video");
  video.play = vi.fn().mockResolvedValue(undefined);
  const request = vi.fn<(path: string, body?: unknown, options?: ApiOptions) => Promise<unknown>>();
  request.mockImplementation(async (path) =>
    path === "start" ? { sessionId: "owned-session" } : {},
  );
  const picker = vi.fn().mockResolvedValue(stream);
  const recorders: Recorder[] = [];
  const encode = vi.fn<(blob: Blob) => Promise<string>>().mockResolvedValue("encoded-media");
  const captureFrame = vi
    .fn<(video: HTMLVideoElement) => Promise<Blob | null>>()
    .mockResolvedValue(null);
  const onChange = vi.fn();
  const controller = new StreamCapture({
    video,
    onChange,
    request: request as AnalysisRequest,
    getDisplayMedia: picker,
    encode,
    captureFrame,
    now: () => Date.now(),
    audioMimeType: () => "audio/webm;codecs=opus",
    createAudioStream: () => stream,
    createRecorder: () => {
      const recorder = new Recorder();
      recorders.push(recorder);
      return recorder as unknown as MediaRecorder;
    },
  });
  controllers.push(controller);
  return {
    controller,
    request,
    videoTrack,
    audioTrack,
    video,
    stream,
    picker,
    recorders,
    encode,
    captureFrame,
    onChange,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  controllers.splice(0).forEach((controller) => controller.dispose());
  vi.useRealTimers();
});

describe("main stream capture lifecycle", () => {
  it("opens the picker before network traffic and binds the lease to the manager stream version", async () => {
    const f = fixture();
    const start = f.controller.start({ audio: false, streamVersion: 7 });
    expect(f.picker).toHaveBeenCalledWith({ video: true, audio: false });
    expect(f.request).not.toHaveBeenCalled();
    await start;
    expect(f.request).toHaveBeenCalledWith(
      "start",
      { audio: false, streamVersion: 7 },
      { signal: expect.any(AbortSignal) },
    );
    expect(f.video.srcObject).toBe(f.stream);
    expect(f.controller.state.capturing).toBe(true);
  });

  it.each([
    { running: false, streamVersion: 7 },
    { running: true, streamVersion: 8 },
  ])("stops tracks and revokes only its own lease when control changes: %j", async (state) => {
    const f = fixture();
    await f.controller.start({ audio: false, streamVersion: 7 });
    f.controller.synchronize(state);
    expect(f.videoTrack.stop).toHaveBeenCalledOnce();
    expect(f.video.srcObject).toBeNull();
    expect(f.request).toHaveBeenCalledWith(
      "stop",
      { sessionId: "owned-session" },
      { keepalive: true },
    );
    expect(f.controller.state.capturing).toBe(false);
    expect(f.request.mock.calls.some(([path]) => path.includes("control"))).toBe(false);
  });

  it("discards media returned after a pending picker was cancelled by a new stream", async () => {
    const f = fixture();
    const selection = deferred<MediaStream>();
    f.picker.mockReturnValue(selection.promise);
    const start = f.controller.start({ audio: false, streamVersion: 7 });
    f.controller.synchronize({ running: true, streamVersion: 8 });
    selection.resolve(f.stream);
    await start;
    expect(f.videoTrack.stop).toHaveBeenCalledOnce();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.video.srcObject).toBeNull();
  });

  it("revokes a late start response after the source ends while creating the lease", async () => {
    const f = fixture();
    const response = deferred<{ sessionId: string }>();
    f.request.mockImplementation(async (path) => (path === "start" ? response.promise : {}));
    const start = f.controller.start({ audio: false, streamVersion: 7 });
    await Promise.resolve();
    expect(f.request).toHaveBeenCalledOnce();
    f.videoTrack.end();
    expect(f.controller.state.starting).toBe(false);
    response.resolve({ sessionId: "late-session" });
    await start;
    expect(f.request).toHaveBeenCalledWith(
      "stop",
      { sessionId: "late-session" },
      { keepalive: true },
    );
    expect(f.video.play).not.toHaveBeenCalled();
    expect(f.controller.sessionId).toBeNull();
  });

  it("does not restart capture when video.play resolves after unmount", async () => {
    const f = fixture();
    const playing = deferred<void>();
    f.video.play = vi.fn().mockReturnValue(playing.promise);
    const start = f.controller.start({ audio: false, streamVersion: 7 });
    await vi.advanceTimersByTimeAsync(0);
    f.controller.dispose();
    playing.resolve();
    await start;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.controller.state.capturing).toBe(false);
    expect(f.request.mock.calls.map(([path]) => path)).toEqual(["start", "stop"]);
  });

  it("cancels media requests and stops local tracks when the lease expires", async () => {
    const f = fixture();
    f.captureFrame.mockResolvedValue(new Blob(["jpeg"], { type: "image/jpeg" }));
    f.request.mockImplementation(async (path) => {
      if (path === "start") return { sessionId: "owned-session" };
      if (path === "frame") throw new ApiError(409, "Сессия истекла");
      return {};
    });
    await f.controller.start({ audio: false, streamVersion: 7 });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.videoTrack.stop).toHaveBeenCalledOnce();
    expect(f.controller.state.capturing).toBe(false);
    expect(f.controller.state.error).toContain("Сессия истекла");
  });
});

describe("complete audio clips and bounded queue", () => {
  it("uploads only whole recordings and keeps just the newest waiting clip under backpressure", async () => {
    const f = fixture(true);
    const firstUpload = deferred<unknown>();
    f.request.mockImplementation(async (path, body) => {
      if (path === "start") return { sessionId: "owned-session" };
      if (path === "audio" && (body as { sequence: number }).sequence === 1)
        return firstUpload.promise;
      return {};
    });
    await f.controller.start({ audio: true, streamVersion: 7 });
    f.recorders[0]!.chunk("middle");
    expect(f.request.mock.calls.filter(([path]) => path === "audio")).toHaveLength(0);
    expect(f.recorders[0]!.start).toHaveBeenCalledWith();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(f.recorders).toHaveLength(2);
    expect(f.encode.mock.calls[0]![0].size).toBe("container-headermiddlecontainer-footer".length);
    expect(f.request).toHaveBeenCalledWith(
      "audio",
      {
        sessionId: "owned-session",
        sequence: 1,
        mimeType: "audio/webm",
        ageMs: 0,
        data: "encoded-media",
      },
      { signal: expect.any(AbortSignal) },
    );
    await vi.advanceTimersByTimeAsync(12_000);
    expect(f.recorders).toHaveLength(4);
    expect(f.controller.state.droppedAudio).toBe(1);
    expect(f.request.mock.calls.filter(([path]) => path === "audio")).toHaveLength(1);
    firstUpload.resolve({});
    await vi.advanceTimersByTimeAsync(0);
    const sequences = f.request.mock.calls
      .filter(([path]) => path === "audio")
      .map(([, body]) => (body as { sequence: number }).sequence);
    expect(sequences).toEqual([1, 3]);
    f.controller.stop();
    expect(f.videoTrack.stop).toHaveBeenCalledOnce();
    expect(f.audioTrack.stop).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(f.recorders).toHaveLength(4);
  });

  it("drops stale media before transfer and still closes tracks if recorder.stop fails", async () => {
    const f = fixture(true);
    const encoded = deferred<string>();
    f.encode.mockReturnValue(encoded.promise);
    await f.controller.start({ audio: true, streamVersion: 7 });
    await vi.advanceTimersByTimeAsync(6_000);
    await vi.advanceTimersByTimeAsync(16_000);
    encoded.resolve("stale-data");
    await vi.advanceTimersByTimeAsync(0);
    const uploads = f.request.mock.calls.filter(([path]) => path === "audio");
    expect(uploads.every(([, body]) => (body as { sequence: number }).sequence !== 1)).toBe(true);
    f.recorders.at(-1)!.stop.mockImplementation(() => {
      throw new Error("recorder failed");
    });
    expect(() => f.controller.stop()).not.toThrow();
    expect(f.videoTrack.stop).toHaveBeenCalledOnce();
    expect(f.audioTrack.stop).toHaveBeenCalledOnce();
  });
});
