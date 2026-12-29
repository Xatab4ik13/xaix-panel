import type { FastifyInstance } from "fastify";
import { requireAuth } from "../lib/auth.js";
import { pool } from "../lib/db.js";
import { manager } from "../manager.js";

const KEEP_DAYS = Number(process.env["LOG_KEEP_DAYS"] ?? 30) || 30;

/** Чистка журнала: записи старше LOG_KEEP_DAYS дней удаляются раз в сутки и по кнопке. */
const cleanup = async () => (await pool.query("delete from log where at < now() - make_interval(days => $1)", [KEEP_DAYS])).rowCount ?? 0;

export async function statsRoutes(app: FastifyInstance) {
  const timer = setInterval(() => void cleanup().catch((e) => console.error("[cleanup]", e)), 24 * 3600_000).unref();
  app.addHook("onClose", async () => { clearInterval(timer); });
  app.addHook("preHandler", requireAuth);

  /** Статистика за последние N часов по журналу. */
  app.get("/stats", async (req) => {
    const hours = Math.min(720, Math.max(1, Number((req.query as { hours?: string }).hours) || 24));
    const [byType, byBot, bots, logSize] = await Promise.all([
      pool.query("select type, count(*)::int n from log where at > now() - make_interval(hours => $1) group by type", [hours]),
      pool.query(`select who, count(*) filter (where type='msg')::int msgs, count(*) filter (where type='error')::int errors
        from log where bot_id is not null and at > now() - make_interval(hours => $1) group by who order by msgs desc limit 50`, [hours]),
      pool.query("select status, count(*)::int n from bots group by status"),
      pool.query("select count(*)::int n from log"),
    ]);
    const mem = process.memoryUsage();
    return {
      hours,
      totals: Object.fromEntries(byType.rows.map((r) => [r.type, r.n])),
      bots: Object.fromEntries(bots.rows.map((r) => [r.status, r.n])),
      perBot: byBot.rows,
      server: { uptime: Math.round(process.uptime()), memMb: Math.round(mem.rss / 1048576), logRows: logSize.rows[0].n, keepDays: KEEP_DAYS, ...manager.state(), scene: manager.scene },
    };
  });

  app.post("/maintenance/cleanup", async () => ({ deleted: await cleanup() }));
}
