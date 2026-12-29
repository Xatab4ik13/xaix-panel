import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { requireAuth } from "../lib/auth.js";
import { labViewers, LabViewersError, type LabViewersBridge } from "../lib/lab-viewers.js";

export function createViewerRoutes(bridge: Pick<LabViewersBridge, "state" | "start" | "stop" | "close">) {
  return async (app: FastifyInstance) => {
    app.addHook("onRequest", requireAuth);
    app.addHook("preClose", async () => { await bridge.close().catch(() => app.log.error("Не удалось остановить локальный пул зрительских сессий")); });
    const guard = async (reply: FastifyReply, fn: () => Promise<unknown>) => {
      try { return await fn(); }
      catch (error) {
        if (error instanceof LabViewersError) return reply.code(error.status).send({ error: error.message });
        return reply.code(500).send({ error: "Не удалось управлять тестовыми зрительскими сессиями" });
      }
    };
    app.get("/viewers/state", async (_request, reply) => guard(reply, () => bridge.state()));
    app.post("/viewers/start", { bodyLimit: 2048 }, async (request, reply) => {
      const parsed = z.object({ count: z.number().int().min(1).max(1000) }).strict().safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Укажите count от 1 до 1000" });
      return guard(reply, () => bridge.start(parsed.data.count));
    });
    app.post("/viewers/stop", { bodyLimit: 2048 }, async (_request, reply) => guard(reply, () => bridge.stop()));
  };
}
export const viewerRoutes = createViewerRoutes(labViewers);
