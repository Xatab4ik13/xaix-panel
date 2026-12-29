import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAuth } from "../lib/auth.js";
import { AiError, complete, lines } from "../lib/ai.js";

export async function aiRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);

  /** ИИ-помощник: варианты фраз для подтемы. В чат ничего не отправляет. */
  app.post("/ai/generate", async (req, reply) => {
    const p = z.object({ prompt: z.string().min(1).max(1000), style: z.string().max(60), count: z.number().int().min(1).max(30), limits: z.string().max(300) }).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: "Неверный запрос" });
    const { prompt, style, count, limits } = p.data;
    try {
      const out = await complete(
        "Ты пишешь короткие реплики зрителей для чата стрима на русском. Живой разговорный стиль, как пишут в чате: строчные буквы, без эмодзи-спама. Каждая реплика на отдельной строке, без нумерации и пояснений.",
        `Ситуация: ${prompt}\nСтиль: ${style}\nОграничения: ${limits || "нет"}\nНапиши ${count} разных реплик.`);
      return { variants: lines(out).slice(0, count) };
    } catch (e) {
      if (e instanceof AiError) return reply.code(409).send({ error: e.message });
      throw e;
    }
  });
}
