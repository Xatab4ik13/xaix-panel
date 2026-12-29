import { z } from "zod";

const viewerPool = z.object({
  running: z.boolean(), target: z.number().int().min(0).max(1000), connected: z.number().int().min(0).max(1000),
  errors: z.number().int().nonnegative(), lastError: z.string().nullable(),
});
const runnerState = z.object({ viewers: viewerPool });
const platformState = z.object({
  viewers: z.object({ total: z.number().int().nonnegative(), browser: z.number().int().nonnegative(), synthetic: z.number().int().nonnegative() }),
  chatOnline: z.number().int().nonnegative(),
});
export type LabViewersState = {
  enabled: boolean;
  origin: string | null;
  operation: "starting" | "stopping" | null;
  viewers: z.infer<typeof viewerPool> | null;
  counter: z.infer<typeof platformState>["viewers"] | null;
  chatOnline: number | null;
};
export class LabViewersError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** A main-panel bridge to the existing local lab pool, never to a user-supplied site. */
export class LabViewersBridge {
  readonly origin: string | null;
  private queue: Promise<unknown> = Promise.resolve();
  private command = 0;
  private closed = false;
  private operation: LabViewersState["operation"] = null;
  private readonly request: typeof fetch;

  constructor(options: { origin?: string; fetch?: typeof fetch } = {}) {
    this.request = options.fetch ?? fetch;
    const configured = options.origin?.trim();
    if (!configured) { this.origin = null; return; }
    try {
      const parsed = new URL(configured);
      if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
        || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) throw new Error();
      this.origin = parsed.origin;
    } catch { throw new LabViewersError(400, "LOCAL_LAB_ORIGIN должен содержать только HTTP-адрес локального стенда на localhost/127.0.0.1/::1"); }
  }

  private disabled(): LabViewersState { return { enabled: false, origin: null, operation: null, viewers: null, counter: null, chatOnline: null }; }
  private async call(path: string, body?: object) {
    let response: Response;
    try {
      response = await this.request(`${this.origin}${path}`, {
        method: body === undefined ? "GET" : "POST", redirect: "error",
        headers: body === undefined ? {} : { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(path.endsWith("/start") ? 30_000 : 10_000),
      });
    } catch { throw new LabViewersError(502, "Нет связи с локальной тестовой площадкой"); }
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok) throw new LabViewersError(502, `Локальная площадка вернула HTTP ${response.status}`);
    return data;
  }
  private async verify() {
    const data = await this.call("/api/health");
    if (!data || typeof data !== "object" || !("service" in data) || data.service !== "first-page-local-lab") {
      throw new LabViewersError(502, "По LOCAL_LAB_ORIGIN не обнаружена наша тестовая площадка");
    }
  }
  private async snapshot(): Promise<LabViewersState> {
    const [runner, platform] = await Promise.all([this.call("/lab/state"), this.call("/api/state")]);
    const parsedRunner = runnerState.safeParse(runner), parsedPlatform = platformState.safeParse(platform);
    if (!parsedRunner.success || !parsedPlatform.success) throw new LabViewersError(502, "Локальная площадка вернула некорректное состояние");
    return { enabled: true, origin: this.origin, operation: this.operation,
      viewers: parsedRunner.data.viewers, counter: parsedPlatform.data.viewers, chatOnline: parsedPlatform.data.chatOnline };
  }
  async state(): Promise<LabViewersState> {
    if (!this.origin) return this.disabled();
    await this.verify();
    return this.snapshot();
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn);
    this.queue = result.catch(() => undefined);
    return result;
  }
  start(count: number): Promise<LabViewersState> {
    if (!Number.isSafeInteger(count) || count < 1 || count > 1000) return Promise.reject(new LabViewersError(400, "Укажите 1–1000 тестовых зрительских сессий"));
    if (!this.origin) return Promise.reject(new LabViewersError(409, "Локальный стенд не подключён: задайте LOCAL_LAB_ORIGIN на сервере"));
    if (this.closed) return Promise.reject(new LabViewersError(409, "Управление тестовым пулом остановлено"));
    const command = ++this.command;
    this.operation = "starting";
    return this.serial(async () => {
      if (command !== this.command || this.closed) throw new LabViewersError(409, "Запуск тестового пула отменён");
      await this.verify();
      if (command !== this.command || this.closed) throw new LabViewersError(409, "Запуск тестового пула отменён");
      await this.call("/lab/viewers/start", { count });
      if (command !== this.command || this.closed) {
        // Stop runs after this command, including a late response from its POST.
        throw new LabViewersError(409, "Запуск тестового пула отменён");
      }
      this.operation = null;
      return this.snapshot();
    }).finally(() => { if (command === this.command) this.operation = null; });
  }
  stop(): Promise<LabViewersState> {
    if (!this.origin) return Promise.resolve(this.disabled());
    const command = ++this.command;
    this.operation = "stopping";
    return this.serial(async () => {
      await this.verify();
      await this.call("/lab/viewers/stop", {});
      if (command === this.command) this.operation = null;
      return this.snapshot();
    }).finally(() => { if (command === this.command) this.operation = null; });
  }
  async close() { this.closed = true; await this.stop(); }
}

export const labViewers = new LabViewersBridge({ origin: process.env.LOCAL_LAB_ORIGIN });
