import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { StreamAnalysis, AnalysisError, FRAME_BYTES, AUDIO_BYTES, decodeMediaBase64 } from "../lib/stream-analysis.js";
export { StreamAnalysis, AnalysisError } from "../lib/stream-analysis.js";

export function registerAnalysisRoutes(app: FastifyInstance, analysis: StreamAnalysis) {
  const session = z.object({ sessionId: z.string().uuid() }).strict();
  const chunk = z.object({ sessionId: z.string().uuid(), sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), data: z.string(), ageMs: z.number().finite().min(0).max(30_000).optional() });
  const guard = async (reply: FastifyReply, run: () => unknown | Promise<unknown>) => {
    try { return await run(); }
    catch (error) {
      if (error instanceof AnalysisError) return reply.code(error.status).send({ error: error.message });
      throw error;
    }
  };
  app.get("/lab/analysis/state", async () => analysis.state());
  app.post("/lab/analysis/start", async (request, reply) => {
    const parsed = z.object({ audio: z.boolean() }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Укажите audio: true или false" });
    return guard(reply, () => analysis.start(parsed.data.audio));
  });
  for (const action of ["heartbeat", "stop"] as const) {
    app.post(`/lab/analysis/${action}`, async (request, reply) => {
      const parsed = session.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Нужен sessionId захвата" });
      return guard(reply, () => analysis[action](parsed.data.sessionId));
    });
  }
  app.post("/lab/analysis/frame", { bodyLimit: 540_000 }, async (request, reply) => {
    const parsed = chunk.strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Нужны sessionId, sequence и base64 data кадра" });
    return guard(reply, () => analysis.frame(parsed.data.sessionId, parsed.data.sequence, decodeMediaBase64(parsed.data.data, FRAME_BYTES), parsed.data.ageMs));
  });
  app.post("/lab/analysis/audio", { bodyLimit: 2_800_000 }, async (request, reply) => {
    const parsed = chunk.extend({ mimeType: z.enum(["audio/webm", "audio/ogg", "audio/wav", "audio/mp4"]) }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Нужны sessionId, sequence, mimeType и base64 data аудио" });
    return guard(reply, () => analysis.audio(parsed.data.sessionId, parsed.data.sequence, parsed.data.mimeType, decodeMediaBase64(parsed.data.data, AUDIO_BYTES), parsed.data.ageMs));
  });
  app.addHook("preClose", async () => analysis.dispose());
  app.addHook("onClose", async () => analysis.dispose());
}
