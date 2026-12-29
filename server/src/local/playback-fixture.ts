import Fastify, { type FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { z } from "zod";
import { playbackPage } from "./playback-page.js";

const require = createRequire(import.meta.url);
const TTL_MS = 15_000;
const HEARTBEAT_MS = 3_000;
const MAX_SESSIONS = 1200;
const MAX_MESSAGES = 200;
const COOKIE = "presence_id";
const renditionSchema = z.object({
  id: z.enum(["360p", "720p"]), width: z.number().int().positive().max(1920), height: z.number().int().positive().max(1080),
  fps: z.number().positive().max(60), targetBitrateMbps: z.number().positive().max(10),
});
type Rendition = z.infer<typeof renditionSchema>;
type Quality = Rendition["id"] | "auto";
type Presence = {
  id: string; ip: string; lastSeen: number; lastHeartbeat: number | null; segmentAt: number | null; active: boolean;
  previous: { position: number; frames: number; playing: boolean } | null; lastChatAt: number | null;
};
type Message = { id: number; name: string; text: string; at: string; test: true };
export type PlaybackFixtureOptions = { quality?: Quality; now?: () => number };

/** Own loopback HLS source and transparent test presence. Client reports plus
 * segment delivery are observations of test sessions, not proof of human viewers.
 */
export async function createPlaybackFixture(mediaDirectory: string, options: PlaybackFixtureOptions = {}) {
  const now = options.now ?? Date.now;
  let definitions: Rendition[], legacy = false;
  try {
    const metadata: unknown = JSON.parse(await readFile(join(mediaDirectory, "profiles.json"), "utf8"));
    definitions = z.object({ renditions: z.array(renditionSchema).min(1).max(2) }).parse(metadata).renditions;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Invalid playback profiles.json");
    // Retains compatibility with the previous single-quality media preparation.
    legacy = true;
    definitions = [{ id: "720p", width: 1280, height: 720, fps: 30, targetBitrateMbps: 3 }];
  }
  if (new Set(definitions.map(item => item.id)).size !== definitions.length) throw new Error("Duplicate playback rendition IDs");
  definitions.sort((left, right) => left.height - right.height);
  const renditions = await Promise.all(definitions.map(async definition => {
    const directory = legacy ? mediaDirectory : join(mediaDirectory, definition.id);
    const source = await readFile(join(directory, "source.m3u8"), "utf8");
    const files = source.split(/\r?\n/).filter(line => /^segment-\d{3}\.ts$/.test(line));
    const durations = [...source.matchAll(/#EXTINF:([\d.]+)/g)].map(match => Number(match[1]));
    if (files.length < 6 || durations.length !== files.length || durations.some(value => Math.abs(value - 2) > 0.01)) {
      throw new Error("Playback fixture requires at least six 2-second HLS segments per rendition");
    }
    const media = await Promise.all(files.map(file => readFile(join(directory, file))));
    if (media.some(value => value.length === 0)) throw new Error("Playback media segment is empty");
    return { ...definition, media, encodedMediaBitrateMbps: media.reduce((sum, value) => sum + value.length, 0) * 8 / (files.length * 2) / 1e6 };
  }));
  if (new Set(renditions.map(item => item.media.length)).size !== 1) throw new Error("Playback renditions must have aligned segment counts");
  const quality = options.quality ?? "auto";
  if (quality !== "auto" && !renditions.some(item => item.id === quality)) throw new Error("Requested playback quality is unavailable");
  const script = await readFile(require.resolve("hls.js/dist/hls.min.js"));
  // An arbitrary X-Forwarded-For cannot manufacture a new observed network address.
  const app = Fastify({ logger: false, bodyLimit: 4096, trustProxy: false });
  const startedAt = now();
  const segmentCount = renditions[0].media.length;
  const sessions = new Map<string, Presence>();
  const deliveries = new WeakMap<FastifyRequest, string>();
  const messages: Message[] = [];
  let messageId = 0, segmentRequests = 0, mediaBytesOffered = 0;
  const perRendition = new Map(renditions.map(item => [item.id, { segmentRequests: 0, mediaBytesOffered: 0 }]));
  const latest = () => segmentCount + Math.max(0, Math.floor((now() - startedAt) / 2000));
  function expire() {
    for (const [id, session] of sessions) if (now() - session.lastSeen >= TTL_MS) sessions.delete(id);
  }
  function sessionFor(request: FastifyRequest): Presence | undefined {
    const value = (request.headers.cookie ?? "").split(";").map(part => part.trim()).find(part => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    const session = value && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value) ? sessions.get(value) : undefined;
    if (session && now() - session.lastSeen >= TTL_MS) { sessions.delete(session.id); return undefined; }
    return session;
  }
  function active(session: Presence) {
    return session.active && session.lastHeartbeat !== null && session.segmentAt !== null
      && now() - session.lastHeartbeat < TTL_MS && now() - session.segmentAt < TTL_MS;
  }
  const timer = setInterval(expire, 1000); timer.unref();
  app.addHook("onClose", async () => { clearInterval(timer); sessions.clear(); messages.length = 0; });
  app.addHook("onRequest", async (request, reply) => {
    const host = request.headers.host ?? "";
    if (!/^127\.0\.0\.1:\d+$/.test(host)) return reply.code(403).send({ error: "Площадка доступна только через 127.0.0.1" });
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    reply.header("referrer-policy", "no-referrer");
    if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
      if (request.headers.origin && request.headers.origin !== `http://${host}`) return reply.code(403).send({ error: "Запрос с другого сайта отклонён" });
      if (["POST", "PUT", "PATCH"].includes(request.method) && !(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return reply.code(415).send({ error: "Нужен Content-Type: application/json" });
      }
    }
  });
  app.addHook("onResponse", async (request, reply) => {
    const id = deliveries.get(request), session = id ? sessions.get(id) : undefined;
    // onResponse runs after sending the segment, not merely on its request.
    if (session && reply.statusCode === 200) session.segmentAt = now();
  });

  app.get("/watch", async (request, reply) => {
    let session = sessionFor(request);
    if (!session) {
      if (sessions.size >= MAX_SESSIONS) expire();
      if (sessions.size >= MAX_SESSIONS) return reply.code(503).send({ error: "Достигнут лимит тестовых сессий" });
      const id = randomUUID();
      session = { id, ip: request.ip, lastSeen: now(), lastHeartbeat: null, segmentAt: null, active: false, previous: null, lastChatAt: null };
      sessions.set(id, session);
      reply.header("set-cookie", `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Strict`);
    } else session.lastSeen = now();
    return reply.type("text/html; charset=utf-8").send(playbackPage());
  });
  app.get("/hls.min.js", async (_request, reply) => reply.type("application/javascript").send(script));
  app.get("/live.m3u8", async (_request, reply) => {
    const lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-INDEPENDENT-SEGMENTS"];
    for (const item of renditions) {
      // Include transport overhead in the advertised peak rate; preserve the configured target in profile metadata.
      const bandwidth = Math.ceil(Math.max(item.targetBitrateMbps * 1.15, item.encodedMediaBitrateMbps) * 1e6);
      lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${item.width}x${item.height},FRAME-RATE=${item.fps.toFixed(3)}`, `/hls/${item.id}/live.m3u8`);
    }
    return reply.type("application/vnd.apple.mpegurl").send(lines.join("\n") + "\n");
  });
  app.get<{ Params: { rendition: string } }>("/hls/:rendition/live.m3u8", async (request, reply) => {
    const item = renditions.find(candidate => candidate.id === request.params.rendition);
    if (!item) return reply.code(404).send();
    const end = latest(), start = end - 5;
    const discontinuity = Math.floor((start - 1) / item.media.length);
    const lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:2", `#EXT-X-MEDIA-SEQUENCE:${start}`,
      `#EXT-X-DISCONTINUITY-SEQUENCE:${Math.max(0, discontinuity)}`];
    for (let sequence = start; sequence <= end; sequence++) {
      if (sequence % item.media.length === 0) lines.push("#EXT-X-DISCONTINUITY");
      lines.push("#EXTINF:2.000000,", `/hls/${item.id}/segment/${sequence}.ts`);
    }
    return reply.type("application/vnd.apple.mpegurl").send(lines.join("\n") + "\n");
  });
  app.get<{ Params: { rendition: string; sequence: string } }>("/hls/:rendition/segment/:sequence", async (request, reply) => {
    const item = renditions.find(candidate => candidate.id === request.params.rendition);
    const match = /^(\d+)\.ts$/.exec(request.params.sequence), sequence = match ? Number(match[1]) : NaN;
    const end = latest();
    if (!item || !Number.isSafeInteger(sequence) || sequence < 0 || sequence > end || sequence < end - 120) return reply.code(404).send();
    const payload = item.media[sequence % item.media.length];
    if (request.method === "GET") {
      segmentRequests++; mediaBytesOffered += payload.length;
      const counters = perRendition.get(item.id)!; counters.segmentRequests++; counters.mediaBytesOffered += payload.length;
      const session = sessionFor(request); if (session) deliveries.set(request, session.id);
    }
    return reply.type("video/mp2t").send(payload);
  });

  const presenceBody = z.object({ position: z.number().finite().min(0).max(1e12), frames: z.number().int().min(0).max(1e12), playing: z.boolean() }).strict();
  app.post("/api/presence", async (request, reply) => {
    const session = sessionFor(request);
    if (!session) return reply.code(401).send({ error: "Откройте страницу трансляции для получения сессии" });
    const parsed = presenceBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Нужны position, frames и playing" });
    const value = parsed.data, previous = session.previous;
    // A playing event can coincide with the periodic heartbeat. Preserve the last
    // observation for this short race without extending its TTL. Pause is immediate.
    if (value.playing && previous?.playing && session.lastHeartbeat !== null && now() - session.lastHeartbeat < 250) {
      return { active: active(session) };
    }
    const recentMedia = session.segmentAt !== null && now() - session.segmentAt < TTL_MS;
    session.active = !!previous && previous.playing && value.playing && value.position > previous.position && value.frames > previous.frames && recentMedia;
    session.previous = value; session.lastSeen = now(); session.lastHeartbeat = now(); session.ip = request.ip;
    return { active: active(session) };
  });
  app.delete("/api/presence", async (request, reply) => {
    const session = sessionFor(request); if (session) sessions.delete(session.id);
    reply.header("set-cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    return { ok: true };
  });
  app.get("/api/audience", async () => {
    expire();
    const current = [...sessions.values()].filter(active);
    return { active: current.length, sessions: sessions.size, uniqueIPs: new Set(current.map(session => session.ip)).size, ttlMs: TTL_MS, heartbeatMs: HEARTBEAT_MS };
  });
  app.get("/api/chat", async () => ({ messages: messages.map(message => ({ ...message })) }));
  const chatBody = z.object({ name: z.string().trim().min(1).max(32), text: z.string().trim().min(1).max(500) }).strict();
  app.post("/api/chat", async (request, reply) => {
    const session = sessionFor(request);
    if (!session) return reply.code(401).send({ error: "Нужна сессия тестовой трансляции" });
    const parsed = chatBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Нужны имя до 32 символов и сообщение до 500 символов" });
    if (session.lastChatAt !== null && now() - session.lastChatAt < 1000) return reply.header("retry-after", "1").code(429).send({ error: "Отправляйте не чаще одного сообщения в секунду" });
    session.lastChatAt = now(); session.lastSeen = now();
    const message: Message = { id: ++messageId, ...parsed.data, at: new Date(now()).toISOString(), test: true };
    messages.push(message); if (messages.length > MAX_MESSAGES) messages.splice(0, messages.length - MAX_MESSAGES);
    return reply.code(201).send(message);
  });

  const profileRenditions = renditions.map(({ media, ...definition }) => ({ ...definition, fixtureSeconds: media.length * 2 }));
  const selected = quality === "auto" ? (profileRenditions.length === 1 ? profileRenditions[0] : null) : profileRenditions.find(item => item.id === quality)!;
  return {
    app,
    stats: () => ({ segmentRequests, mediaBytesOffered, renditions: Object.fromEntries([...perRendition].map(([id, counters]) => [id, { ...counters }])) }),
    profileRenditions,
    profile: {
      delivery: "rolling HLS, MPEG-TS segments, no-store, fresh URL per sequence",
      codec: "H.264", quality: selected?.id ?? "auto", adaptiveQuality: quality === "auto" && profileRenditions.length > 1,
      width: selected?.width ?? null, height: selected?.height ?? null, fps: selected?.fps ?? null,
      targetBitrateMbps: selected?.targetBitrateMbps ?? null, encodedMediaBitrateMbps: selected?.encodedMediaBitrateMbps ?? null,
      audio: false, segmentSeconds: 2, fixtureSeconds: segmentCount * 2, player: "hls.js 1.7.5",
      qualityScope: "Requested player profile; actual selection must be observed in the browser",
    },
  };
}
