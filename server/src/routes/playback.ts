import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireAuth } from "../lib/auth.js";
import { PlaybackError } from "../lib/playback-viewers.js";
import { playbackOrigins, playbackProxies, playbackViewers } from "../lib/playback-service.js";
import type { PlaybackOriginSettings } from "../lib/playback-origins.js";
import {
  guestProxyInput,
  type GuestProxyChange,
  type PlaybackProxySettings,
} from "../lib/playback-proxy-settings.js";
import { CLUSTER_MAX_SESSIONS, type PlaybackControl } from "../lib/playback-cluster-types.js";

const originInput = z.object({ origin: z.string().trim().min(1).max(2048) }).strict();
const owner = (request: FastifyRequest) => request.session?.role === "owner";

export function createPlaybackRoutes(
  pool: PlaybackControl,
  proxies?: PlaybackProxySettings,
  sites?: PlaybackOriginSettings,
) {
  return async (app: FastifyInstance) => {
    app.addHook("onRequest", requireAuth);
    app.addHook("preClose", async () => {
      await pool.close().catch(() => app.log.error("Не удалось остановить видеоплееры"));
    });
    const guard = async (reply: FastifyReply, fn: () => unknown | Promise<unknown>) => {
      try {
        return await fn();
      } catch (error) {
        if (error instanceof PlaybackError) return reply.code(error.status).send({ error: error.message });
        return reply.code(500).send({ error: "Не удалось управлять видеоплеерами" });
      }
    };
    const state = (request: FastifyRequest) => {
      const current = {
        ...pool.state(),
        ...(owner(request) && pool.screenshotState && { screenshots: pool.screenshotState() }),
      };
      if (!proxies) return current;
      return {
        ...current,
        ...(sites && { originsVersion: sites.version, canManageOrigins: owner(request) }),
        proxySettingsVersion: proxies.version,
        proxyMode: current.running ? current.proxyMode : proxies.enabled ? "per-session" : "direct",
      };
    };
    if (pool.screenshot) {
      const readScreenshot = pool.screenshot.bind(pool);
      const params = z.object({
        runId: z.string().uuid(),
        slot: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number),
      });
      app.route({
        method: ["GET", "POST"],
        url: "/playback/screenshots/:runId/:slot",
        bodyLimit: 128,
        handler: async (request, reply) => guard(reply, async () => {
          reply.header("Cache-Control", "private, no-store");
          if (!owner(request)) throw new PlaybackError(403, "Снимки доступны только владельцу пульта.");
          const input = params.safeParse(request.params);
          const current = pool.state();
          if (!input.success || input.data.slot > ("maxSessions" in current ? current.maxSessions : 100)) {
            throw new PlaybackError(400, "Проверь номер гостя и запуск.");
          }
          if (request.body !== undefined && !z.object({}).strict().safeParse(request.body).success) {
            throw new PlaybackError(400, "Для снимка не нужны дополнительные параметры.");
          }
          return readScreenshot(input.data.runId, input.data.slot, request.method === "POST");
        }),
      });
    }
    if (proxies) {
      const locked = () => {
        const current = pool.state();
        return (
          current.running ||
          !!current.operation ||
          current.opened > 0 ||
          ("uncertainSessions" in current && current.uncertainSessions > 0) ||
          ("phase" in current &&
            ["preparing", "starting", "running", "stopping", "recovering"].includes(current.phase))
        );
      };
      if (sites) {
        app.route({
          method: ["PUT", "DELETE"],
          url: "/playback/origins",
          bodyLimit: 8192,
          handler: async (request, reply) =>
            guard(reply, async () => {
              if (!owner(request))
                throw new PlaybackError(403, "Изменять список площадок может только владелец пульта.");
              if (locked()) throw new PlaybackError(409, "Сначала останови гостевой просмотр.");
              const etag = request.headers["if-match"];
              if (!etag || !/^"\d+"$/.test(etag)) throw new PlaybackError(428, "Сначала обнови список площадок.");
              const body = originInput.safeParse(request.body);
              if (!body.success) throw new PlaybackError(400, "Укажи адрес одной площадки.");
              return proxies.exclusive(undefined, async () => {
                await sites.change(
                  Number(etag.slice(1, -1)),
                  request.method === "PUT" ? "add" : "remove",
                  body.data.origin,
                );
                return state(request);
              });
            }),
        });
      }
      const write = (etag: string | undefined, change: GuestProxyChange) => {
        if (locked()) throw new PlaybackError(409, "Сначала останови гостевой просмотр.");
        if (!etag || !/^"\d+"$/.test(etag))
          throw new PlaybackError(428, "Обнови настройки прокси перед изменением.");
        return proxies.change(Number(etag.slice(1, -1)), change);
      };
      const slot = (value: string) => {
        const current = pool.state();
        const maximum = "maxSessions" in current ? current.maxSessions : 100;
        if (!/^[1-9]\d*$/.test(value) || Number(value) > maximum)
          throw new PlaybackError(400, "Неверный номер гостя.");
        return Number(value);
      };
      app.get("/playback/proxies", async (_req, reply) =>
        guard(reply, () => {
          reply.header("Cache-Control", "no-store");
          return proxies.read(locked());
        }),
      );
      app.put("/playback/proxies/mode", { bodyLimit: 512 }, async (req, reply) =>
        guard(reply, () => {
          const body = z.object({ enabled: z.boolean() }).strict().safeParse(req.body);
          if (!body.success) throw new PlaybackError(400, "Неверный режим прокси.");
          return write(req.headers["if-match"], { kind: "mode", enabled: body.data.enabled });
        }),
      );
      app.put<{ Params: { slot: string } }>("/playback/proxies/:slot", { bodyLimit: 16384 }, async (req, reply) =>
        guard(reply, () => {
          const body = guestProxyInput.safeParse(req.body);
          if (!body.success) throw new PlaybackError(400, "Неверные параметры прокси.");
          return write(req.headers["if-match"], { kind: "save", slot: slot(req.params.slot), input: body.data });
        }),
      );
      app.delete<{ Params: { slot: string } }>("/playback/proxies/:slot", async (req, reply) =>
        guard(reply, () => write(req.headers["if-match"], { kind: "remove", slot: slot(req.params.slot) })),
      );
    }
    app.get("/playback/state", async (request, reply) =>
      guard(reply, async () => {
        reply.header("Cache-Control", "no-store");
        if (sites?.needsReload) await sites.load();
        return state(request);
      }),
    );
    app.post("/playback/start", { bodyLimit: 4096 }, async (request, reply) => {
      const parsed = z
        .object({
          url: z.string().min(1).max(2048),
          count: z.number().int().min(1).max(CLUSTER_MAX_SESSIONS),
          proxySettingsVersion: z.number().int().nonnegative().optional(),
        })
        .strict()
        .safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Нужны ссылка url и count от 1 до 500" });
      return guard(reply, async () => {
        const current = pool.state();
        const maximum = "maxSessions" in current ? current.maxSessions : 100;
        if (parsed.data.count > maximum) throw new PlaybackError(400, `Доступный лимит: ${maximum} сессий`);
        const { url, count, proxySettingsVersion } = parsed.data;
        const started = proxies
          ? await proxies.exclusive(proxySettingsVersion, async () => {
              await pool.start({ url, count });
              return state(request);
            })
          : await pool.start({ url, count });
        reply.code(202);
        return started;
      });
    });
    app.post("/playback/stop", { bodyLimit: 2048 }, async (request, reply) =>
      guard(reply, async () => {
        const stopped = await pool.stop();
        return proxies ? state(request) : stopped;
      }),
    );
  };
}
export const playbackRoutes = createPlaybackRoutes(playbackViewers, playbackProxies, playbackOrigins);
