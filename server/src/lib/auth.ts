import { SignJWT, jwtVerify } from "jose";
import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "../config.js";

export type Session = { id: number; login: string; role: "owner" | "moderator" };

export async function signSession(s: Session): Promise<string> {
  return new SignJWT({ ...s })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(config.jwtSecret);
}

/** Сессия передаётся заголовком Authorization: Bearer <token> — пульт и сервер на разных адресах. */
export async function readSession(req: FastifyRequest): Promise<Session | null> {
  const h = req.headers.authorization;
  const token = h?.startsWith("Bearer ") ? h.slice(7) : null;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, config.jwtSecret);
    return { id: Number(payload.id), login: String(payload.login), role: payload.role as Session["role"] };
  } catch {
    return null;
  }
}

/** Пропускает только вошедших модераторов. */
export async function requireAuth(req: FastifyRequest, reply: FastifyReply) {
  const s = await readSession(req);
  if (!s) return reply.code(401).send({ error: "Нужно войти" });
  req.session = s;
}

declare module "fastify" {
  interface FastifyRequest { session?: Session }
}
