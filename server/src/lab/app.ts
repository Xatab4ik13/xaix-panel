import { z } from "zod";
import { aiReady, complete } from "../lib/ai.js";
import { createLabPlatform, type BrowserTestOptions } from "./platform.js";
import { demoMedia } from "./media.js";
import { labPage } from "./page.js";
import { LabRunner, localTransport, type Transport } from "./runner.js";
import { createStreamProviders, type StreamProviders } from "../lib/stream-ai.js";
import { StreamAnalysis, registerAnalysisRoutes } from "./analysis.js";

/** Standalone test site: deliberately independent of PostgreSQL and production bot credentials. */
export function createLabApp(options: { providers?: StreamProviders; complete?: (system: string, user: string) => Promise<string>; now?: () => number; browserTest?: BrowserTestOptions } = {}) {
  const app = createLabPlatform({ pageHtml: labPage, media: demoMedia, ...(options.browserTest ? { browserTest: options.browserTest } : {}) });
  const analysis = new StreamAnalysis(options.providers ?? createStreamProviders(), options.now);
  registerAnalysisRoutes(app, analysis);
  const chatComplete = options.complete ?? (aiReady() ? (system: string, user: string) => complete(system, user, 0.7) : undefined);
  let transport: Transport | undefined;
  const runner = new LabRunner({
    request: (path, method, body, token) => {
      if (!transport) {
        const address = app.server.address();
        if (!address || typeof address === "string") throw new Error("Локальный сервер ещё не запущен");
        transport = localTransport(`http://127.0.0.1:${address.port}`);
      }
      return transport(path, method, body, token);
    },
    ...(chatComplete ? { complete: chatComplete } : {}),
    analysis: () => analysis.context(),
    ...(options.now ? { now: options.now } : {}),
  });

  app.get("/lab/state", async () => runner.state());
  app.post("/lab/viewers/start", async (request, reply) => {
    const parsed = z.object({ count: z.number().int().min(1).max(1000) }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Укажите количество зрителей от 1 до 1000" });
    return runner.startViewers(parsed.data.count);
  });
  app.post("/lab/viewers/stop", async () => runner.stopViewers());
  app.post("/lab/chat/start", async (request, reply) => {
    const parsed = z.object({ count: z.number().int().min(1).max(20), mode: z.enum(["scripted", "ai"]), intervalSeconds: z.number().min(5).max(120) }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Нужны 1–20 чат-ботов, режим scripted/ai и интервал 5–120 секунд" });
    if (parsed.data.mode === "ai" && !chatComplete) return reply.code(409).send({ error: "ИИ не настроен: задайте AI_API_KEY и перезапустите стенд" });
    return runner.startChat(parsed.data.count, parsed.data.mode, parsed.data.intervalSeconds);
  });
  app.post("/lab/chat/stop", async () => runner.stopChat());
  app.post("/lab/stop", async () => { analysis.stopAll(); await Promise.all([runner.stopViewers(), runner.stopChat()]); return runner.state(); });
  app.addHook("onClose", async () => { runner.dispose(); });
  return { app, runner, analysis };
}
