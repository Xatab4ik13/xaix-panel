import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAuth } from "../lib/auth.js";
import { manager } from "../manager.js";
import { BotError } from "../adapter/browser-session.js";
import { RuntimeBusyError } from "../lib/runtime.js";
import { labViewers, LabViewersError } from "../lib/lab-viewers.js";
import { stopPlaybackAndConfirm } from "../lib/playback-service.js";
import { PlaybackError } from "../lib/playback-viewers.js";

export async function controlRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);

  const guard = async (reply: import("fastify").FastifyReply, f: () => Promise<unknown>) => {
    try {
      const result = await f();
      return { ok: true, ...manager.state(), ...(result && typeof result === "object" ? result : {}) };
    }
    catch (e) {
      if (e instanceof BotError || e instanceof RuntimeBusyError) return reply.code(409).send({ error: e.message });
      if (e instanceof LabViewersError || e instanceof PlaybackError) return reply.code(e.status).send({ error: e.message });
      throw e;
    }
  };

  app.get("/control/state", async () => manager.state());
  app.post("/control/start", async (_req, reply) => guard(reply, () => manager.start()));
  app.post("/control/pause", async (_req, reply) => guard(reply, () => manager.pause()));
  app.post("/control/resume", async (_req, reply) => guard(reply, () => manager.resume()));
  app.post("/control/stop", async (_req, reply) => guard(reply, async () => { await Promise.all([manager.stop(), labViewers.stop(), stopPlaybackAndConfirm()]); }));

  /** Ручная отправка сообщения от выбранного бота. */
  app.post("/control/say", async (req, reply) => {
    const p = z.object({ botId: z.number().int(), text: z.string().min(1).max(500) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: "Нужны botId и text" });
    return guard(reply, () => manager.say(p.data.botId, p.data.text));
  });

  /** Код из письма для бота, который ждёт подтверждения входа. */
  app.post("/control/code", async (req, reply) => {
    const p = z.object({ botId: z.number().int(), code: z.string().trim().min(1).max(64) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: "Нужны botId и code" });
    return guard(reply, async () => manager.submitCode(p.data.botId, p.data.code));
  });

  /** Волна по подтеме: размер малая / обычная / усиленная. */
  app.post("/control/wave", async (req, reply) => {
    const p = z.object({ subId: z.number().int(), size: z.enum(["small", "std", "big"]) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: "Нужны subId и size" });
    return guard(reply, () => manager.wave(p.data.subId, p.data.size));
  });
}
