import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { pool } from "../lib/db.js";
import { requireAuth, signSession } from "../lib/auth.js";
import { addLog } from "../lib/log.js";

const Login = z.object({ login: z.string().min(1).max(64), password: z.string().min(1).max(200) });

// Ограничение попыток входа: 5 неудач за 10 минут с одного адреса.
const fails = new Map<string, { n: number; until: number }>();

export async function authRoutes(app: FastifyInstance) {
  app.post("/auth/login", async (req, reply) => {
    const ip = req.ip;
    const f = fails.get(ip);
    if (f && f.n >= 5 && f.until > Date.now()) return reply.code(429).send({ error: "Слишком много попыток, подождите 10 минут" });

    const body = Login.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "Введите логин и пароль" });

    const { rows } = await pool.query("select id, login, password_hash, role from moderators where login = $1", [body.data.login]);
    const m = rows[0];
    if (!m || !(await bcrypt.compare(body.data.password, m.password_hash))) {
      const cur = f && f.until > Date.now() ? f : { n: 0, until: Date.now() + 10 * 60_000 };
      fails.set(ip, { n: cur.n + 1, until: cur.until });
      return reply.code(401).send({ error: "Неверный логин или пароль" });
    }
    fails.delete(ip);

    await addLog("mod", m.login, "Вход в пульт");
    const token = await signSession({ id: m.id, login: m.login, role: m.role });
    return { token, login: m.login, role: m.role };
  });

  app.get("/auth/me", { preHandler: requireAuth }, async (req) => req.session);
}
