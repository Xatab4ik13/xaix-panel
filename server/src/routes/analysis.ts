import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { requireAuth } from "../lib/auth.js";
import { AnalysisError, FRAME_BYTES, AUDIO_BYTES, decodeMediaBase64 } from "../lib/stream-analysis.js";
import { BotError } from "../adapter/browser-session.js";
import { RuntimeBusyError } from "../lib/runtime.js";
import { manager } from "../manager.js";

/** Calls the same manager which owns browser accounts, not the standalone lab. */
export type AnalysisManager = {
  analysisState(): unknown;
  startAnalysis(audio: boolean, streamVersion: number): unknown | Promise<unknown>;
  startServerAnalysis(audio: boolean, streamVersion: number): unknown | Promise<unknown>;
  stopServerAnalysis(): unknown | Promise<unknown>;
  heartbeatAnalysis(id: string): unknown | Promise<unknown>;
  stopAnalysis(id: string): unknown | Promise<unknown>;
  frameAnalysis(id: string, sequence: number, jpeg: Buffer, ageMs?: number): unknown | Promise<unknown>;
  audioAnalysis(id: string, sequence: number, mimeType: string, audio: Buffer, ageMs?: number): unknown | Promise<unknown>;
};

export function createAnalysisRoutes(target: AnalysisManager) {
  return async (app: FastifyInstance) => {
    // Authenticate before accepting/parsing large media bodies.
    app.addHook("onRequest", requireAuth);
    const session = z.object({ sessionId: z.string().uuid() }).strict();
    const chunk = z.object({
      sessionId: z.string().uuid(), sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
      data: z.string(), ageMs: z.number().finite().min(0).max(30_000).optional(),
    });
    const guard = async (reply: FastifyReply, run: () => unknown | Promise<unknown>) => {
      try { return await run(); }
      catch (error) {
        if (error instanceof AnalysisError) return reply.code(error.status).send({ error: error.message });
        if (error instanceof BotError || error instanceof RuntimeBusyError) return reply.code(409).send({ error: error.message });
        // Unexpected errors must not expose credentials or media in a response.
        app.log.error("Не удалось выполнить команду анализа трансляции");
        return reply.code(500).send({ error: "Не удалось выполнить команду анализа трансляции" });
      }
    };
    app.get("/analysis/state", async (_request, reply) => guard(reply, () => target.analysisState()));
    app.post("/analysis/start", async (request, reply) => {
      const parsed = z.object({ audio: z.boolean(), streamVersion: z.number().int().nonnegative() }).strict().safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Нужны audio и текущая версия трансляции streamVersion" });
      return guard(reply, () => target.startAnalysis(parsed.data.audio, parsed.data.streamVersion));
    });
    app.post("/analysis/server/start", async (request, reply) => {
      const parsed = z.object({ audio: z.boolean(), streamVersion: z.number().int().nonnegative() }).strict().safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Нужны audio и текущая версия трансляции streamVersion" });
      return guard(reply, () => target.startServerAnalysis(parsed.data.audio, parsed.data.streamVersion));
    });
    app.post("/analysis/server/stop", async (request, reply) => {
      if (!z.object({}).strict().safeParse(request.body ?? {}).success) return reply.code(400).send({ error: "Команда остановки не принимает параметры" });
      return guard(reply, () => target.stopServerAnalysis());
    });
    for (const action of ["heartbeat", "stop"] as const) {
      app.post(`/analysis/${action}`, async (request, reply) => {
        const parsed = session.safeParse(request.body);
        if (!parsed.success) return reply.code(400).send({ error: "Нужен sessionId захвата" });
        return guard(reply, () => action === "heartbeat" ? target.heartbeatAnalysis(parsed.data.sessionId) : target.stopAnalysis(parsed.data.sessionId));
      });
    }
    app.post("/analysis/frame", { bodyLimit: 540_000 }, async (request, reply) => {
      const parsed = chunk.strict().safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Нужны sessionId, sequence и base64 data кадра" });
      return guard(reply, () => target.frameAnalysis(parsed.data.sessionId, parsed.data.sequence, decodeMediaBase64(parsed.data.data, FRAME_BYTES), parsed.data.ageMs));
    });
    app.post("/analysis/audio", { bodyLimit: 2_800_000 }, async (request, reply) => {
      const parsed = chunk.extend({ mimeType: z.enum(["audio/webm", "audio/ogg", "audio/wav", "audio/mp4"]) }).strict().safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Нужны sessionId, sequence, mimeType и base64 data аудио" });
      return guard(reply, () => target.audioAnalysis(parsed.data.sessionId, parsed.data.sequence, parsed.data.mimeType, decodeMediaBase64(parsed.data.data, AUDIO_BYTES), parsed.data.ageMs));
    });
  };
}

export const analysisRoutes = createAnalysisRoutes(manager);
