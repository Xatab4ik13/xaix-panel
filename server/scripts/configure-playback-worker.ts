import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile, rename, chmod } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { permittedUrl, origins } from "../src/lib/playback-viewers.js";
import { readPlaybackWorkers } from "../src/lib/playback-cluster.js";

const io = createInterface({ input: stdin, output: stdout });
try {
  const id = (await io.question("Имя сервера (латинские буквы, цифры, _ и -): ")).trim();
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw new Error("Неверное имя сервера");
  const origin = permittedUrl((await io.question("HTTPS origin управляющего API сервера (локально допустим http://127.0.0.1:порт): ")).trim());
  if (origin.pathname !== "/" || origin.search || origin.hash) throw new Error("Нужен origin без пути и параметров");
  const allowed = [...origins((await io.question("Origin своей тестовой площадки, несколько через запятую: ")).split(","))];
  if (!allowed.length) throw new Error("Нужна разрешённая тестовая площадка");
  const assets = [...origins((await io.question("Дополнительные origin CDN через запятую, Enter — без них: ")).split(","))];
  const capacity = Number((await io.question("Лимит сессий на этом сервере, 1–100 (по умолчанию 20): ")).trim() || "20");
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 100) throw new Error("Неверный лимит сессий");
  const directory = resolve(".local/cluster-config");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const registry = join(directory, "playback-workers.json");
  let entries = [] as ReturnType<typeof readPlaybackWorkers>;
  try { await readFile(registry); entries = readPlaybackWorkers(registry); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (entries.some(item => item.id === id || item.origin === origin.origin)) throw new Error("Этот сервер уже зарегистрирован. Существующий токен сохранён.");
  const token = randomBytes(32).toString("base64url");
  const envPath = join(directory, `${id}.env`);
  const env = [
    `PLAYBACK_WORKER_ID=${id}`, `PLAYBACK_WORKER_TOKEN=${token}`, `PLAYBACK_WORKER_CAPACITY=${capacity}`,
    "PLAYBACK_WORKER_HOST=127.0.0.1", "PLAYBACK_WORKER_PORT=4200",
    `PLAYBACK_ALLOWED_ORIGINS=${allowed.join(",")}`, `PLAYBACK_ASSET_ORIGINS=${assets.join(",")}`,
    `PLAYBACK_WORKER_STATE_FILE=.local/playback-worker-${id}.json`, "IP_CHECK_URL=https://api.ipify.org?format=json", "",
  ].join("\n");
  await writeFile(envPath, env, { mode: 0o600, flag: "wx" });
  const temporary = `${registry}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify([...entries, { id, origin: origin.origin, token, capacity }], null, 2) + "\n", { mode: 0o600, flag: "wx" });
  await rename(temporary, registry); await chmod(registry, 0o600);
  console.log(`Сохранены ${registry} и ${envPath}. Токен в консоль не выводится.`);
  console.log(`На сервере ${id} скопируйте его env-файл в server/.env.worker. На координаторе задайте PLAYBACK_WORKERS_FILE=${registry}`);
} finally { io.close(); }
