/** Запуск одного тестового бота с назначенным прокси, без базы и пульта. */
import { chromium, type Browser } from "playwright-core";
import { BotError, BrowserSession } from "../src/adapter/browser-session.js";
import { CLOSED_PROXY, loadProxyConfig, proxyForBot } from "../src/lib/proxies.js";

const [botIdText, url, login, password, text] = process.argv.slice(2);
let browser: Browser | undefined;
let session: BrowserSession | undefined;
let stopping = false;

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  try { await session?.close(); } catch { /* браузер всё равно закрываем */ }
  try { await browser?.close(); } finally { process.exit(code); }
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

try {
  const id = Number(botIdText);
  if (!botIdText || !Number.isSafeInteger(id) || id < 0 || !url || !login || !password) {
    throw new Error('Использование: npm run one-bot -- <ID бота> <ссылка> <логин> <пароль> ["сообщение"]');
  }
  const target = new URL(url);
  if (!["http:", "https:"].includes(target.protocol)) {
    throw new Error("Ссылка должна начинаться с http:// или https://");
  }
  const proxy = proxyForBot(await loadProxyConfig(), id);
  browser = await chromium.launch({
    headless: process.env["HEADLESS"] !== "0",
    ...(process.env["CHROMIUM_PATH"] ? { executablePath: process.env["CHROMIUM_PATH"] } : {}),
    proxy: CLOSED_PROXY,
    args: ["--no-sandbox", "--mute-audio"],
  });
  session = new BrowserSession(browser, target.href, {}, proxy);
  session.onDrop((why) => {
    console.error("Обрыв:", why);
    void shutdown(1);
  });
  console.log("Проверяю прокси и захожу…");
  await session.open({ login, password }, async () => {
    const rl = (await import("node:readline/promises")).createInterface({
      input: process.stdin, output: process.stdout,
    });
    try { return await rl.question("Введите код из почты: ", { signal: AbortSignal.timeout(10 * 60_000) }); }
    finally { rl.close(); }
  });
  console.log(`Бот ID ${id}. Выходной IP: ${session.exitIP}. Чат найден.`);
  if (text) {
    const result = await session.send(text);
    console.log(result.confirmed ? "Сообщение появилось в чате" : "Отправка выполнена без подтверждения появления в чате");
  }
  await session.startReading((line) => console.log(`[чат] ${line.user}: ${line.text}`));
  console.log("Читаю чат. Ctrl+C — выход");
} catch (error) {
  console.error("Ошибка:", error instanceof BotError || error instanceof Error ? error.message : "Неизвестная ошибка");
  await shutdown(1);
}
