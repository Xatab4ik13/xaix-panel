import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAuth } from "../lib/auth.js";
import { listProxies, saveProxy, deleteProxy, importProxies } from "../lib/proxy-store.js";
import { ProxyConfigError } from "../lib/proxies.js";
import { publish } from "../lib/events.js";
import { manager } from "../manager.js";

const input = z.object({ server: z.string().min(1).max(1024), username: z.string().max(256), password: z.string().max(1024).optional() }).strict();
const botId = z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export async function proxyRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);
  app.get("/data/proxies", async (_req, reply) => {
    try { return { ...await listProxies(), running: manager.running }; }
    catch (e) {
      if (e instanceof ProxyConfigError) return reply.code(409).send({ error: e.message });
      return reply.code(500).send({ error: "Не удалось загрузить назначения прокси." });
    }
  });
  app.put<{Params:{id:string}}>("/data/proxies/:id", async (req, reply) => {
    const id = botId.safeParse(req.params.id), body = input.safeParse(req.body);
    if (!id.success || !body.success) return reply.code(400).send({error:"Неверные данные прокси."});
    try {
      await manager.withStopped(() => saveProxy(id.data, body.data));
      publish({type:"changed",section:"proxies"});
      return {ok:true};
    } catch (e) {
      if (e instanceof ProxyConfigError || e instanceof Error && e.name === "RuntimeBusyError") return reply.code(409).send({error:e.message});
      req.log.error("Proxy configuration write failed");
      return reply.code(500).send({error:"Не удалось сохранить прокси."});
    }
  });
  app.delete<{Params:{id:string}}>("/data/proxies/:id", async (req, reply) => {
    const id = botId.safeParse(req.params.id);
    if (!id.success) return reply.code(400).send({error:"Неверный ID аккаунта."});
    try {
      await manager.withStopped(() => deleteProxy(id.data));
      publish({type:"changed",section:"proxies"});
      return {ok:true};
    } catch (e) {
      if (e instanceof ProxyConfigError || e instanceof Error && e.name === "RuntimeBusyError") return reply.code(409).send({error:e.message});
      return reply.code(500).send({error:"Не удалось удалить назначение."});
    }
  });
  app.post("/data/proxies/import", async (_req, reply) => {
    try {
      const imported = await manager.withStopped(importProxies);
      publish({type:"changed",section:"proxies"});
      return {ok:true,imported};
    } catch (e) {
      if (e instanceof ProxyConfigError || e instanceof Error && e.name === "RuntimeBusyError") return reply.code(409).send({error:e.message});
      return reply.code(500).send({error:"Не удалось импортировать назначения."});
    }
  });
}
