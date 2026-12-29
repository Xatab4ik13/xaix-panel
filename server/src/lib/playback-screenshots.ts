import { randomUUID } from "node:crypto";
import type { Page } from "playwright-core";

export type ScreenshotInfo = {
  botId: number;
  capturedAt: string;
  kind: "entry" | "error" | "manual";
};
export type ScreenshotState = { runId: string | null; items: ScreenshotInfo[] };
export type ScreenshotResponse = ScreenshotInfo & { jpegBase64: string };

type Capture = { info: ScreenshotInfo; jpeg: Buffer; origin: string };
const byteLimit = 512 * 1024;
const timeoutMs = 2_000;

/** One in-memory viewport per guest. No URLs, screenshots or paths in polling responses. */
export class PlaybackScreenshots {
  private runId: string | null = null;
  private readonly frames = new Map<number, Capture>();

  constructor(private readonly allowed: ReadonlySet<string>) {}

  reset(start = false) {
    this.runId = start ? randomUUID() : null;
    this.frames.clear();
  }

  matches(runId: string) { return this.runId === runId; }

  state(): ScreenshotState {
    const items: ScreenshotInfo[] = [];
    for (const [id, frame] of this.frames) {
      if (this.allowed.has(frame.origin)) items.push({ ...frame.info });
      else this.frames.delete(id);
    }
    return { runId: this.runId, items: items.sort((a, b) => a.botId - b.botId) };
  }

  read(botId: number): ScreenshotResponse | undefined {
    const frame = this.frames.get(botId);
    if (!frame || !this.allowed.has(frame.origin)) return;
    return { ...frame.info, jpegBase64: frame.jpeg.toString("base64") };
  }

  async capture(page: Page, botId: number, kind: ScreenshotInfo["kind"], current: () => boolean) {
    const run = this.runId;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!run || !current() || page.isClosed()) return false;
      const address = page.url();
      const url = new URL(address);
      if (!this.allowed.has(url.origin) || !["http:", "https:"].includes(url.protocol) ||
          url.username || url.password) return false;
      // Bound both the Playwright operation and our wait for the browser transport.
      const jpeg = await Promise.race([
        page.screenshot({
          type: "jpeg", quality: 76, fullPage: false, scale: "css", timeout: timeoutMs,
          mask: [page.locator('input[type="password"], input[autocomplete="one-time-code"], input[autocomplete^="cc-"]')],
          maskColor: "#303644",
        }),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), timeoutMs + 100); }),
      ]);
      if (!jpeg?.length || jpeg.length > byteLimit || run !== this.runId || !current() ||
          page.isClosed() || page.url() !== address || !this.allowed.has(url.origin)) return false;
      const previous = this.frames.get(botId);
      // A post-consent frame may refresh the initial view, never a manual or error capture.
      if (previous?.info.kind === "error" || (kind === "entry" && previous?.info.kind === "manual")) return false;
      const capturedAt = new Date().toISOString();
      this.frames.set(botId, { info: { botId, kind, capturedAt }, jpeg, origin: url.origin });
      return true;
    } catch {
      // The page may have crashed or closed. Never replace the last good frame with an error.
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
