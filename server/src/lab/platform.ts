import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import { browserTestPage } from "./browser-page.js";

const hashPassword = promisify(scrypt);
const DURATION_SECONDS = 12;
const MAX_VIEWERS = 1100;
const MAX_ACCOUNTS = 50;

type Viewer = {
  id: string;
  clientId: string;
  kind: "browser" | "synthetic";
  lastSeen: number;
  position: number | null;
  active: boolean;
};
type Account = { username: string; salt: Buffer; hash: Buffer; token?: string };
export type LabMessage = { id: number; user: string; text: string; bot: boolean; at: string };
export type LabScene = { text: string; phase: number; elapsedSeconds: number };
export type LabState = {
  viewers: { total: number; browser: number; synthetic: number };
  chatOnline: number;
  messages: LabMessage[];
  scene: LabScene;
  rules: { ttlMs: number; heartbeatMs: number };
};

export type LabPlatformOptions = {
  pageHtml: string;
  media: Buffer;
  now?: () => number;
  ttlMs?: number;
  browserTest?: BrowserTestOptions;
};

export type BrowserTestOptions = {
  controlToken: string;
  emailCode?: string;
  emailUsers?: string[];
  sessionTtlMs?: number;
};

/** An isolated, disposable platform for testing our own presence protocol.
 * Heartbeats are client reports, not proof of decoding or human attention.
 * Synthetic load never becomes a browser playback observation.
 */
export function createLabPlatform(options: LabPlatformOptions): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 4096 });
  const now = options.now ?? Date.now;
  const startedAt = now();
  const ttlMs = options.ttlMs ?? 15_000;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 100 || ttlMs > 300_000) {
    throw new Error("ttlMs должен быть целым числом от 100 до 300000");
  }
  const heartbeatMs = Math.min(3000, Math.max(25, Math.floor(ttlMs / 3)));
  const viewers = new Map<string, Viewer>();
  const clients = new Map<string, string>();
  const accounts = new Map<string, Account>();
  const registering = new Set<string>();
  const tokens = new Map<string, Account>();
  const browserSessions = new Map<string, number>();
  const challenges = new Map<string, { account: Account; expiresAt: number; attempts: number }>();
  const browserTtlMs = options.browserTest?.sessionTtlMs ?? 15_000;
  if (options.browserTest && (options.browserTest.controlToken.length < 16 || !/^\d{6}$/.test(options.browserTest.emailCode ?? "246810")
    || !Number.isSafeInteger(browserTtlMs) || browserTtlMs < 1000 || browserTtlMs > 300_000)) {
    throw new Error("Браузерный стенд требует controlToken от 16 символов, шестизначный код и TTL 1000–300000 мс");
  }
  const messages: LabMessage[] = [];
  let messageId = 0;

  function removeViewer(id: string) {
    const viewer = viewers.get(id);
    if (!viewer) return;
    viewers.delete(id);
    clients.delete(viewer.clientId);
  }

  function expire() {
    const cutoff = now() - ttlMs;
    for (const viewer of viewers.values()) {
      if (viewer.lastSeen <= cutoff) removeViewer(viewer.id);
    }
    for (const [token, touchedAt] of browserSessions) {
      if (now() - touchedAt < browserTtlMs) continue;
      const account = tokens.get(token);
      if (account?.token === token) delete account.token;
      tokens.delete(token); browserSessions.delete(token);
    }
    for (const [id, challenge] of challenges) if (challenge.expiresAt <= now()) challenges.delete(id);
  }

  const expiryTimer = setInterval(expire, Math.min(ttlMs, 1000));
  expiryTimer.unref();
  app.addHook("onClose", async () => {
    clearInterval(expiryTimer);
    viewers.clear();
    clients.clear();
    accounts.clear();
    tokens.clear();
    browserSessions.clear(); challenges.clear();
    messages.length = 0;
  });

  // This service is only bound to loopback. Host validation also rejects DNS
  // rebinding; Origin validation prevents a remote page from controlling it.
  app.addHook("onRequest", async (request, reply) => {
    const host = request.headers.host ?? "";
    let expectedOrigin: string;
    try {
      const local = new URL(`http://${host}`);
      if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host)
        || !["localhost", "127.0.0.1", "[::1]"].includes(local.hostname)) {
        return reply.code(403).send({ error: "Тестовая площадка доступна только через localhost" });
      }
      expectedOrigin = local.origin;
    } catch {
      return reply.code(403).send({ error: "Недопустимый Host" });
    }
    const origin = request.headers.origin;
    if (origin && origin !== expectedOrigin) {
      return reply.code(403).send({ error: "Запрос с другого сайта отклонён" });
    }
    if (["POST", "PUT", "PATCH"].includes(request.method)
      && !(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      return reply.code(415).send({ error: "Нужен Content-Type: application/json" });
    }
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
  });

  function scene(): LabScene {
    const elapsedSeconds = Math.max(0, (now() - startedAt) / 1000);
    const phase = Math.floor(elapsedSeconds % DURATION_SECONDS / 4);
    const descriptions = [
      "Тестовая сцена: красный экран. Первая часть двенадцатисекундного ролика.",
      "Тестовая сцена: зелёный экран. Вторая часть двенадцатисекундного ролика.",
      "Тестовая сцена: синий экран. Третья часть двенадцатисекундного ролика.",
    ];
    return { text: descriptions[phase], phase, elapsedSeconds };
  }

  function state(): LabState {
    expire();
    let browser = 0;
    let synthetic = 0;
    for (const viewer of viewers.values()) {
      if (!viewer.active) continue;
      if (viewer.kind === "browser") browser++;
      else synthetic++;
    }
    return {
      viewers: { total: browser + synthetic, browser, synthetic },
      chatOnline: tokens.size,
      messages: [...messages],
      scene: scene(),
      rules: { ttlMs, heartbeatMs },
    };
  }

  const accountBody = z.object({
    username: z.string().trim().min(1).max(32).regex(/^[a-zA-Z0-9_-]+$/),
    password: z.string().min(8).max(100),
  }).strict();
  const viewerBody = z.object({
    clientId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:-]+$/),
    kind: z.enum(["browser", "synthetic"]),
  }).strict();
  const heartbeatBody = z.object({
    position: z.number().finite().min(0).max(DURATION_SECONDS),
    playing: z.boolean(),
  }).strict();

  function authenticated(request: FastifyRequest): Account | undefined {
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith("Bearer ")) return undefined;
    return tokens.get(authorization.slice(7));
  }

  app.get("/", async (_request, reply) => reply.type("text/html; charset=utf-8").send(options.pageHtml));
  app.get("/api/health", async () => ({ service: "first-page-local-lab", version: 1 }));
  app.get("/api/state", async () => state());
  app.get("/api/scene", async () => scene());
  app.get("/api/chat", async () => [...messages]);

  app.get("/media/demo.webm", async (request, reply) => {
    const media = options.media;
    reply.type("video/webm").header("accept-ranges", "bytes");
    const range = request.headers.range;
    if (!range) return reply.header("content-length", media.length).send(media);
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    let start = 0;
    let end = media.length - 1;
    if (!match || (!match[1] && !match[2]) || media.length === 0) {
      return reply.code(416).header("content-range", `bytes */${media.length}`).send();
    }
    if (!match[1]) {
      const suffix = Number(match[2]);
      if (!Number.isSafeInteger(suffix) || suffix <= 0) {
        return reply.code(416).header("content-range", `bytes */${media.length}`).send();
      }
      start = Math.max(0, media.length - suffix);
    } else {
      start = Number(match[1]);
      if (match[2]) end = Math.min(Number(match[2]), media.length - 1);
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= media.length) {
      return reply.code(416).header("content-range", `bytes */${media.length}`).send();
    }
    return reply.code(206)
      .header("content-range", `bytes ${start}-${end}/${media.length}`)
      .header("content-length", end - start + 1)
      .send(media.subarray(start, end + 1));
  });

  app.post("/api/viewers", async (request, reply) => {
    const parsed = viewerBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Нужны clientId и kind: browser или synthetic" });
    expire();
    const existingId = clients.get(parsed.data.clientId);
    if (existingId) {
      const existing = viewers.get(existingId)!;
      if (existing.kind !== parsed.data.kind) return reply.code(409).send({ error: "Тип существующей сессии менять нельзя" });
      // Reconnect does not renew playback. Only a subsequent heartbeat can do so.
      return { id: existingId, ttlMs, heartbeatMs };
    }
    if (viewers.size >= MAX_VIEWERS) return reply.code(409).send({ error: "Достигнут предел: 1100 тестовых сессий" });
    const viewer: Viewer = { id: randomUUID(), ...parsed.data, lastSeen: now(), position: null, active: false };
    viewers.set(viewer.id, viewer);
    clients.set(viewer.clientId, viewer.id);
    return reply.code(201).send({ id: viewer.id, ttlMs, heartbeatMs });
  });

  app.post<{ Params: { id: string } }>("/api/viewers/:id/heartbeat", async (request, reply) => {
    const parsed = heartbeatBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Нужны playing и position от 0 до 12 секунд" });
    expire();
    const viewer = viewers.get(request.params.id);
    if (!viewer) return reply.code(404).send({ error: "Сессия завершилась, откройте новую" });
    const { position, playing } = parsed.data;
    const advancing = viewer.position === null
      ? position > 0
      : position > viewer.position + 0.001 || (viewer.position >= 9 && position < 3);
    viewer.active = playing && advancing;
    viewer.position = position;
    viewer.lastSeen = now();
    return { active: viewer.active };
  });

  app.delete<{ Params: { id: string } }>("/api/viewers/:id", async (request) => {
    removeViewer(request.params.id);
    return { ok: true };
  });

  app.post("/api/accounts", async (request, reply) => {
    const parsed = accountBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Нужны username (1–32, латиница, цифры, _ или -) и тестовый password (8–100)" });
    const key = parsed.data.username.toLowerCase();
    if (accounts.has(key) || registering.has(key)) return reply.code(409).send({ error: "Тестовый аккаунт уже существует" });
    if (accounts.size + registering.size >= MAX_ACCOUNTS) return reply.code(409).send({ error: "Достигнут предел: 50 тестовых аккаунтов" });
    registering.add(key);
    try {
      const salt = randomBytes(16);
      const hash = await hashPassword(parsed.data.password, salt, 32) as Buffer;
      accounts.set(key, { username: parsed.data.username, salt, hash });
    } finally {
      registering.delete(key);
    }
    return reply.code(201).send({ user: parsed.data.username, bot: true, info: "Временный тестовый аккаунт; удалится при перезапуске" });
  });

  app.post("/api/login", async (request, reply) => {
    const parsed = accountBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Нужны username и password" });
    const account = accounts.get(parsed.data.username.toLowerCase());
    if (!account) return reply.code(401).send({ error: "Неверный тестовый логин или пароль" });
    const hash = await hashPassword(parsed.data.password, account.salt, 32) as Buffer;
    if (!timingSafeEqual(account.hash, hash)) return reply.code(401).send({ error: "Неверный тестовый логин или пароль" });
    account.token ??= randomUUID();
    tokens.set(account.token, account);
    return { token: account.token, user: account.username };
  });

  app.post("/api/logout", async (request, reply) => {
    const account = authenticated(request);
    if (!account) return reply.code(401).send({ error: "Нужен вход в тестовый чат" });
    tokens.delete(account.token!);
    delete account.token;
    return { ok: true };
  });

  app.post("/api/chat", async (request, reply) => {
    const account = authenticated(request);
    if (!account) return reply.code(401).send({ error: "Нужен вход в тестовый чат" });
    const parsed = z.object({ text: z.string().trim().min(1).max(300) }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Нужен text длиной от 1 до 300 символов" });
    const message: LabMessage = { id: ++messageId, user: account.username, text: parsed.data.text, bot: true, at: new Date(now()).toISOString() };
    messages.push(message);
    if (messages.length > 100) messages.shift();
    return reply.code(201).send(message);
  });

  if (options.browserTest) {
    const fixture = options.browserTest;
    const emailUsers = new Set((fixture.emailUsers ?? []).map(user => user.toLowerCase()));
    const metrics = { logins: 0, challenges: 0, codesAccepted: 0, messages: 0, expiredByControl: 0 };
    const cookie = (request: FastifyRequest, name: string) => request.headers.cookie?.split(";").map(part => part.trim()).find(part => part.startsWith(`${name}=`))?.slice(name.length + 1);
    const sessionCookie = (token: string, maxAge = 3600) => `lab_test_session=${token}; HttpOnly; SameSite=Strict; Path=/test; Max-Age=${maxAge}`;
    const challengeCookie = (id: string, maxAge = 120) => `lab_test_challenge=${id}; HttpOnly; SameSite=Strict; Path=/test; Max-Age=${maxAge}`;
    const control = (request: FastifyRequest) => request.headers.authorization === `Bearer ${fixture.controlToken}`;
    const browserAccount = (request: FastifyRequest) => {
      expire();
      const token = cookie(request, "lab_test_session");
      if (!token || !browserSessions.has(token)) return undefined;
      const account = tokens.get(token);
      if (account) browserSessions.set(token, now());
      return account;
    };
    const enter = (account: Account) => {
      if (account.token) { tokens.delete(account.token); browserSessions.delete(account.token); }
      account.token = randomUUID(); tokens.set(account.token, account); browserSessions.set(account.token, now()); metrics.logins++;
      return account.token;
    };
    const leave = (account: Account) => {
      if (account.token) { tokens.delete(account.token); browserSessions.delete(account.token); delete account.token; }
    };
    app.get("/test/stream", async (_request, reply) => reply.type("text/html; charset=utf-8").send(browserTestPage));
    app.post("/test/api/login", async (request, reply) => {
      const parsed = accountBody.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Нужны username и password" });
      const account = accounts.get(parsed.data.username.toLowerCase());
      if (!account) return reply.code(401).send({ error: "Неверный тестовый логин или пароль" });
      const hash = await hashPassword(parsed.data.password, account.salt, 32) as Buffer;
      if (!timingSafeEqual(account.hash, hash)) return reply.code(401).send({ error: "Неверный тестовый логин или пароль" });
      if (emailUsers.has(account.username.toLowerCase())) {
        expire();
        for (const [id, challenge] of challenges) if (challenge.account === account) challenges.delete(id);
        const id = randomUUID(); challenges.set(id, { account, expiresAt: now() + 120_000, attempts: 0 }); metrics.challenges++;
        return reply.header("set-cookie", challengeCookie(id)).send({ challenge: true });
      }
      return reply.header("set-cookie", sessionCookie(enter(account))).send({ user: account.username });
    });
    app.post("/test/api/code", async (request, reply) => {
      expire();
      const id = cookie(request, "lab_test_challenge");
      const challenge = id ? challenges.get(id) : undefined;
      const parsed = z.object({ code: z.string().regex(/^\d{6}$/) }).strict().safeParse(request.body);
      if (!challenge || !parsed.success) return reply.code(401).send({ error: "Ожидание кода завершилось или код неверен" });
      challenge.attempts++;
      if (parsed.data.code !== (fixture.emailCode ?? "246810")) {
        if (challenge.attempts >= 5) challenges.delete(id!);
        return reply.code(401).send({ error: "Неверный тестовый код" });
      }
      challenges.delete(id!); metrics.codesAccepted++;
      return reply.header("set-cookie", [sessionCookie(enter(challenge.account)), challengeCookie("", 0)]).send({ user: challenge.account.username });
    });
    app.get("/test/api/health", async (request, reply) => {
      const account = browserAccount(request);
      return account ? { ok: true, user: account.username } : reply.code(401).send({ error: "Сессия тестового чата завершилась" });
    });
    app.post("/test/api/logout", async (request, reply) => {
      const account = browserAccount(request);
      if (account) leave(account);
      return reply.header("set-cookie", sessionCookie("", 0)).send({ ok: true });
    });
    app.post("/test/api/chat", async (request, reply) => {
      const account = browserAccount(request);
      if (!account) return reply.code(401).send({ error: "Нужен вход в тестовый чат" });
      const parsed = z.object({ text: z.string().trim().min(1).max(300) }).strict().safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Нужен text длиной от 1 до 300 символов" });
      const message: LabMessage = { id: ++messageId, user: account.username, text: parsed.data.text, bot: true, at: new Date(now()).toISOString() };
      messages.push(message); if (messages.length > 100) messages.shift(); metrics.messages++;
      return reply.code(201).send(message);
    });
    app.get("/test/control/state", async (request, reply) => {
      if (!control(request)) return reply.code(401).send({ error: "Нужен токен управления тестовым сценарием" });
      expire(); return { ...metrics, activeSessions: browserSessions.size, pendingCodes: challenges.size };
    });
    app.post("/test/control/expire", async (request, reply) => {
      if (!control(request)) return reply.code(401).send({ error: "Нужен токен управления тестовым сценарием" });
      const parsed = z.object({ username: z.string().min(1).max(32) }).strict().safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: "Нужен username" });
      const account = accounts.get(parsed.data.username.toLowerCase());
      if (!account) return reply.code(404).send({ error: "Тестовый аккаунт не найден" });
      leave(account); metrics.expiredByControl++; return { ok: true };
    });
  }

  return app;
}
