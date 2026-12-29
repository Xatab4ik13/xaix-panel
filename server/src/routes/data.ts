import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { z } from "zod";
import { pool } from "../lib/db.js";
import { requireAuth } from "../lib/auth.js";
import { decrypt, encrypt } from "../lib/crypto.js";
import { publish } from "../lib/events.js";
import { addLog } from "../lib/log.js";
import { manager } from "../manager.js";

/**
 * Данные пульта. Каждый раздел читается и сохраняется целиком (GET / PUT) в тех же
 * формах, что и в интерфейсе; внутри — обычные таблицы, которыми пользуется планировщик.
 */
export const MASK = "••••••";

const id = z.number().int().nonnegative();
const Bot = z.object({
  id, name: z.string().min(1).max(64), login: z.string().min(1).max(128), password: z.string().min(1).max(256),
  group: z.enum(["auto", "manual"]), trait: z.string().max(200), status: z.enum(["online", "paused", "error", "offline"]),
  activity: z.number().int().min(0).max(100), length: z.enum(["short", "medium", "long"]),
  delayMin: z.number().int().min(0).max(3600), delayMax: z.number().int().min(0).max(3600),
  error: z.string().max(500).optional(),
});
const Topic = z.object({
  id, code: z.string().min(1).max(64), label: z.string().max(200), color: z.string().max(64),
  wave: z.enum(["small", "std", "big"]), pinned: z.boolean(),
  subs: z.array(z.object({ id, code: z.string().min(1).max(64), messages: z.array(z.string().min(1).max(500)).max(500) })).max(100),
});
const Bind = z.object({ id: z.string().min(1).max(64), group: z.string().max(64), label: z.string().max(200), combo: z.string().max(64), on: z.boolean() });
const Question = z.object({ id, text: z.string().min(1).max(500), approved: z.boolean(), used: z.number().int().min(0), last: z.string().max(64) });

async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try { await c.query("begin"); const r = await fn(c); await c.query("commit"); return r; }
  catch (e) { await c.query("rollback"); throw e; }
  finally { c.release(); }
}

const ago = (d: Date | null) => {
  if (!d) return "—";
  const m = Math.round((Date.now() - d.getTime()) / 60000);
  return m < 1 ? "только что" : `${m} мин назад`;
};

export async function dataRoutes(app: FastifyInstance) {
  app.addHook("preHandler", requireAuth);

  // После каждого сохранения — оповестить остальные пульты (свой пульт узнаёт себя по x-client-id)
  app.addHook("onResponse", async (req, reply) => {
    if (req.method !== "PUT" || reply.statusCode !== 200) return;
    const m = /^\/data\/(?:settings\/)?([^/?]+)/.exec(req.url);
    if (!m) return;
    const section = req.url.startsWith("/data/settings/") ? `settings/${m[1]}` : m[1]!;
    const origin = req.headers["x-client-id"];
    publish({ type: "changed", section, ...(typeof origin === "string" ? { origin } : {}) });
  });

  // ---------- Боты ----------
  app.get("/data/bots", async () => {
    const { rows } = await pool.query("select * from bots order by position, id");
    return rows.map((r) => ({
      id: Number(r.id), name: r.name, login: r.login, password: MASK, group: r.grp, trait: r.trait, status: r.status,
      activity: r.activity, length: r.length, delayMin: r.delay_min, delayMax: r.delay_max, ...(r.error ? { error: r.error } : {}),
    }));
  });

  app.put("/data/bots", async (req, reply) => {
    const p = z.array(Bot).max(2000).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: "Неверные данные ботов" });
    const before = new Map<number, { name: string; status: string }>(
      (await pool.query("select id, name, status from bots")).rows.map((r) => [Number(r.id), { name: r.name, status: r.status }]));
    await tx(async (c) => {
      const ids = p.data.map((b) => b.id);
      await c.query("delete from bots where not (id = any($1::bigint[]))", [ids]);
      for (const [i, b] of p.data.entries()) {
        // Пароль-маска означает «не менять»
        const pass = b.password === MASK ? null : encrypt(b.password);
        await c.query(
          `insert into bots (id, position, name, login, password_enc, grp, trait, status, activity, length, delay_min, delay_max, error)
           values ($1,$2,$3,$4,coalesce($5,''),$6,$7,$8,$9,$10,$11,$12,$13)
           on conflict (id) do update set position=$2, name=$3, login=$4, password_enc=coalesce($5, bots.password_enc),
             grp=$6, trait=$7, status=$8, activity=$9, length=$10, delay_min=$11, delay_max=$12, error=$13`,
          [b.id, i, b.name, b.login, pass, b.group, b.trait, b.status, b.activity, b.length, b.delayMin, b.delayMax, b.error ?? null],
        );
      }
    });
    void manager.syncBots().catch((e) => app.log.error(e));
    // Действия модератора — в журнал
    const who = req.session?.login ?? "модератор";
    const now = new Set(p.data.map((b) => b.id));
    if (before.size === 0 && p.data.length > 1) { await addLog("mod", who, `Загружено ботов: ${p.data.length}`); return { ok: true }; }
    for (const b of p.data) {
      const old = before.get(b.id);
      if (!old) await addLog("mod", who, `Добавлен бот ${b.name}`, b.id);
      else if (old.status !== "paused" && b.status === "paused") await addLog("mod", who, `${b.name} поставлен на паузу`, b.id);
      else if (old.status === "paused" && b.status !== "paused") await addLog("mod", who, `${b.name} снят с паузы`, b.id);
    }
    for (const [id, old] of before) if (!now.has(id)) await addLog("mod", who, `Удалён бот ${old.name}`);
    return { ok: true };
  });

  // ---------- Темы ----------
  app.get("/data/topics", async () => {
    const [t, s, m] = await Promise.all([
      pool.query("select * from topics order by position, id"),
      pool.query("select * from subtopics order by position, id"),
      pool.query("select * from messages order by position, id"),
    ]);
    return t.rows.map((r) => ({
      id: Number(r.id), code: r.code, label: r.label, color: r.color, wave: r.wave, pinned: r.pinned,
      subs: s.rows.filter((x) => Number(x.topic_id) === Number(r.id)).map((x) => ({
        id: Number(x.id), code: x.code,
        messages: m.rows.filter((y) => Number(y.subtopic_id) === Number(x.id)).map((y) => y.text),
      })),
    }));
  });

  app.put("/data/topics", async (req, reply) => {
    const p = z.array(Topic).max(200).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: "Неверные данные тем" });
    await tx(async (c) => {
      await c.query("delete from topics");
      for (const [i, t] of p.data.entries()) {
        await c.query("insert into topics (id, position, code, label, color, wave, pinned) values ($1,$2,$3,$4,$5,$6,$7)",
          [t.id, i, t.code, t.label, t.color, t.wave, t.pinned]);
        for (const [j, s] of t.subs.entries()) {
          await c.query("insert into subtopics (id, topic_id, position, code) values ($1,$2,$3,$4)", [s.id, t.id, j, s.code]);
          for (const [k, text] of s.messages.entries()) {
            await c.query("insert into messages (subtopic_id, position, text) values ($1,$2,$3)", [s.id, k, text]);
          }
        }
      }
    });
    return { ok: true };
  });

  // ---------- Горячие клавиши ----------
  app.get("/data/hotkeys", async () => {
    const { rows } = await pool.query("select * from hotkeys order by position");
    return rows.map((r) => ({ id: r.id, group: r.grp, label: r.label, combo: r.combo, on: r.enabled }));
  });

  app.put("/data/hotkeys", async (req, reply) => {
    const p = z.array(Bind).max(500).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: "Неверные данные клавиш" });
    await tx(async (c) => {
      await c.query("delete from hotkeys");
      for (const [i, b] of p.data.entries()) {
        await c.query("insert into hotkeys (id, position, grp, label, combo, enabled) values ($1,$2,$3,$4,$5,$6)",
          [b.id, i, b.group, b.label, b.combo, b.on]);
      }
    });
    return { ok: true };
  });

  // ---------- Вопросы ----------
  app.get("/data/questions", async () => {
    const { rows } = await pool.query("select * from questions order by position, id");
    return rows.map((r) => ({ id: Number(r.id), text: r.text, approved: r.approved, used: r.used, last: ago(r.last_sent_at) }));
  });

  app.put("/data/questions", async (req, reply) => {
    const p = z.array(Question).max(2000).safeParse(req.body);
    if (!p.success) return reply.code(400).send({ error: "Неверные данные вопросов" });
    await tx(async (c) => {
      await c.query("delete from questions where not (id = any($1::bigint[]))", [p.data.map((q) => q.id)]);
      for (const [i, q] of p.data.entries()) {
        // Время последней отправки ведёт сервер, пульт его не перезаписывает
        await c.query(
          `insert into questions (id, position, text, approved, used) values ($1,$2,$3,$4,$5)
           on conflict (id) do update set position=$2, text=$3, approved=$4, used=$5`,
          [q.id, i, q.text, q.approved, q.used]);
      }
    });
    return { ok: true };
  });

  // ---------- Настройки (ссылка на стрим, параметры вопросов и т.п.): тело и ответ { value } ----------
  const keyOk = (k: string) => /^[a-z0-9._-]{1,64}$/i.test(k);
  app.get<{ Params: { key: string } }>("/data/settings/:key", async (req, reply) => {
    if (!keyOk(req.params.key)) return reply.code(400).send({ error: "Неверный ключ" });
    const { rows } = await pool.query("select value from settings where key = $1", [req.params.key]);
    return rows[0] ? { value: rows[0].value } : reply.code(404).send({ error: "Нет данных" });
  });

  app.put<{ Params: { key: string } }>("/data/settings/:key", async (req, reply) => {
    if (!keyOk(req.params.key)) return reply.code(400).send({ error: "Неверный ключ" });
    let v = (req.body as { value?: unknown } | null)?.value ?? null;
    if (req.params.key === "stream") {
      if (typeof v !== "string") return reply.code(400).send({ error: "Ссылка на трансляцию должна быть строкой" });
      v = v.trim();
      try { if (v && !["http:", "https:"].includes(new URL(v as string).protocol)) throw new Error(); }
      catch { return reply.code(400).send({ error: "Ссылка должна начинаться с http:// или https://" }); }
    }
    const prev = (await pool.query("select value from settings where key = $1", [req.params.key])).rows[0]?.value ?? null;
    await pool.query("insert into settings (key, value) values ($1, $2) on conflict (key) do update set value = $2",
      [req.params.key, JSON.stringify(v)]);
    if (req.params.key === "auto") manager.cancelAutoReplies();
    if (req.params.key === "stream" && (v || prev) && v !== prev) {
      // Fence model responses before logging or starting asynchronous browser cleanup.
      manager.cancelAnalysis();
      await manager.switchUrl();
      await addLog("mod", req.session?.login ?? "модератор", v ? `Ссылка на стрим: ${String(v)}` : "Ссылка на стрим удалена");
    }
    return { ok: true };
  });
}

/** Для менеджера ботов: настоящий пароль. На пульт никогда не отдаётся. */
export async function botPassword(botId: number): Promise<string | null> {
  const { rows } = await pool.query("select password_enc from bots where id = $1", [botId]);
  return rows[0]?.password_enc ? decrypt(rows[0].password_enc) : null;
}
