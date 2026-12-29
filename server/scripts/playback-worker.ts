import { resolve } from "node:path";
import Fastify from "fastify";
import { PlaybackWorker } from "../src/lib/playback-worker.js";
import { playbackWorkerRoutes } from "../src/routes/playback-worker.js";

const token = process.env.PLAYBACK_WORKER_TOKEN ?? "";
const workerId = process.env.PLAYBACK_WORKER_ID ?? "";
const capacity = Number(process.env.PLAYBACK_WORKER_CAPACITY ?? 20);
const port = Number(process.env.PLAYBACK_WORKER_PORT ?? 4200);
if (!/^[a-zA-Z0-9_-]{1,64}$/.test(workerId)) throw new Error("Задайте PLAYBACK_WORKER_ID: 1–64 латинские буквы, цифры, _ или -");
if (token.length < 32 || token.length > 512 || /\s/.test(token)) throw new Error("PLAYBACK_WORKER_TOKEN: нужен случайный токен от 32 до 512 символов без пробелов");
if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 100) throw new Error("PLAYBACK_WORKER_CAPACITY: число 1–100");
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error("PLAYBACK_WORKER_PORT: число 1024–65535");
const allowedOrigins = (process.env.PLAYBACK_ALLOWED_ORIGINS ?? "").split(",").map(value => value.trim()).filter(Boolean);
if (!allowedOrigins.length) throw new Error("Задайте PLAYBACK_ALLOWED_ORIGINS для своей тестовой площадки");
const worker = new PlaybackWorker({
  workerId, capacity, allowedOrigins,
  assetOrigins: (process.env.PLAYBACK_ASSET_ORIGINS ?? "").split(",").map(value => value.trim()).filter(Boolean),
  stateFile: resolve(process.env.PLAYBACK_WORKER_STATE_FILE || `.local/playback-worker-${workerId}.json`),
  executablePath: process.env.CHROMIUM_PATH || undefined,
});
// Request URLs, headers and bodies are never logged: assignments contain proxy credentials.
const app = Fastify({ logger: false, bodyLimit: 256 * 1024, requestTimeout: 90_000 });
await app.register(playbackWorkerRoutes(worker, token));
let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
  if (closing) return; closing = true;
  void app.close().catch(() => { console.error("Не удалось полностью остановить сервер видеосессий"); process.exitCode = 1; });
});
await app.listen({ host: process.env.PLAYBACK_WORKER_HOST || "127.0.0.1", port });
console.log(`Сервер ${workerId} готов; лимит ${capacity}, порт ${port}`);
