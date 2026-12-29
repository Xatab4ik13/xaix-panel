import type { FastifyInstance } from "fastify";
import { jwtVerify } from "jose";
import { config } from "../config.js";
import { requireAuth } from "../lib/auth.js";
import { subscribe } from "../lib/events.js";
import { recentLog } from "../lib/log.js";
import { recentChat } from "../lib/chat.js";
import type { ServerResponse } from "node:http";

export async function liveRoutes(app: FastifyInstance) {
  const clients = new Set<ServerResponse>();
  app.addHook("preClose", async () => { for (const client of clients) client.end(); });
  app.get("/data/log", { preHandler: requireAuth }, async (req) => {
    const limit = Math.min(Number((req.query as { limit?: string }).limit ?? 500) || 500, 5000);
    return recentLog(limit);
  });

  app.get("/data/chat", { preHandler: requireAuth }, async () => recentChat());

  /**
   * Поток событий (Server-Sent Events). Браузерный EventSource не умеет ставить заголовки,
   * поэтому токен передаётся параметром ?token=.
   */
  app.get("/live", async (req, reply) => {
    const token = (req.query as { token?: string }).token;
    try { if (!token) throw new Error(); await jwtVerify(token, config.jwtSecret); }
    catch { return reply.code(401).send({ error: "Нужно войти" }); }

    reply.hijack();
    const origin = req.headers.origin;
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...(origin && config.corsOrigin.includes(origin) ? { "access-control-allow-origin": origin } : {}),
    });
    reply.raw.write("retry: 3000\n\n");
    clients.add(reply.raw);
    const write = (message: string) => {
      if (reply.raw.destroyed || reply.raw.writableEnded) return;
      if (reply.raw.writableLength > 1024 * 1024) { reply.raw.destroy(); return; }
      reply.raw.write(message);
    };
    const off = subscribe((e) => write(`data: ${JSON.stringify(e)}\n\n`));
    const ping = setInterval(() => write(": ping\n\n"), 25_000);
    reply.raw.on("close", () => { clients.delete(reply.raw); off(); clearInterval(ping); });
  });
}
