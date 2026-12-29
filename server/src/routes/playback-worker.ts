import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { PlaybackError } from "../lib/playback-viewers.js";
import { type PlaybackWorker, workerPrepareSchema, workerRunId } from "../lib/playback-worker.js";

/** Register on the standalone worker app; no database or regular user authentication is loaded. */
export function playbackWorkerRoutes(worker: PlaybackWorker, token: string) {
  if (typeof token !== "string" || token.length < 32 || token.length > 4096 || /\s/.test(token)) throw new Error("Worker bearer token must contain at least 32 non-space characters");
  const expected = Buffer.from(token);
  return async (app: FastifyInstance) => {
    app.addHook("onRequest", async (request, reply) => {
      const authorization = request.headers.authorization;
      const supplied = Buffer.from(typeof authorization === "string" && authorization.startsWith("Bearer ") ? authorization.slice(7) : "");
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return reply.code(401).send({ error: "Unauthorized worker request" });
    });
    app.addHook("preClose", async () => { await worker.close(); });
    const guard = async (reply: FastifyReply, operation: () => unknown | Promise<unknown>) => {
      try { return await operation(); }
      catch (error) {
        if (error instanceof PlaybackError) return reply.code(error.status).send({ error: error.message });
        return reply.code(500).send({ error: "Не удалось выполнить команду worker" });
      }
    };
    app.get("/worker/state", async (_request, reply) => guard(reply, () => worker.state()));
    app.post("/worker/prepare", { bodyLimit: 512 * 1024 }, async (request, reply) => {
      const parsed = workerPrepareSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Неверные параметры подготовки worker" });
      return guard(reply, () => worker.prepare(parsed.data));
    });
    for (const action of ["commit", "stop"] as const) {
      app.post(`/worker/${action}`, { bodyLimit: 2048 }, async (request, reply) => {
        const parsed = z.object({ runId: workerRunId }).strict().safeParse(request.body);
        if (!parsed.success) return reply.code(400).send({ error: "Нужен идентификатор запуска runId" });
        return guard(reply, () => worker[action](parsed.data.runId));
      });
    }
    app.post("/worker/renew", { bodyLimit: 2048 }, async (request, reply) => {
      const parsed = z.object({ runId: workerRunId, leaseUntil: z.number().int().positive() }).strict().safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Нужны runId и срок аренды leaseUntil" });
      return guard(reply, () => worker.renew(parsed.data.runId, parsed.data.leaseUntil));
    });
  };
}
