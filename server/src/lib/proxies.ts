import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import type { BrowserContext, BrowserContextOptions } from "playwright-core";

export type BotProxy = NonNullable<BrowserContextOptions["proxy"]>;

// В Chromium включаем поддержку прокси при запуске. Все рабочие контексты
// получают свой адрес; этот недоступный адрес не является общим выходом.
export const CLOSED_PROXY: BotProxy = { server: "http://127.0.0.1:1" };

export class ProxyConfigError extends Error {}

export function parseProxyConfig(value: unknown, allowEmpty = false): Map<number, BotProxy> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProxyConfigError("Файл прокси должен содержать JSON-объект: ID бота → URL прокси.");
  }
  const result = new Map<number, BotProxy>();
  const seen = new Set<string>();
  for (const [key, raw] of Object.entries(value)) {
    const id = Number(key);
    if (!Number.isSafeInteger(id) || id < 0 || String(id) !== key) {
      throw new ProxyConfigError("ID в файле прокси должен быть целым неотрицательным числом.");
    }
    let proxy: BotProxy;
    try {
      if (typeof raw !== "string" || !raw.trim()) throw new Error();
      const u = new URL(raw.trim());
      if (u.protocol !== "http:" || !u.hostname || u.pathname !== "/" || u.search || u.hash) {
        throw new Error();
      }
      if (u.password && !u.username) throw new Error();
      proxy = {
        server: u.origin,
        ...(u.username ? {
          username: decodeURIComponent(u.username),
          password: decodeURIComponent(u.password),
        } : {}),
      };
    } catch {
      // Не включаем исходный URL: в нём могут находиться пароль и логин.
      throw new ProxyConfigError(`Неверный HTTP-прокси для бота ID ${id}.`);
    }
    const fingerprint = JSON.stringify([proxy.server, proxy.username ?? "", proxy.password ?? ""]);
    if (seen.has(fingerprint)) {
      throw new ProxyConfigError(`Повтор настроек прокси у бота ID ${id}.`);
    }
    seen.add(fingerprint);
    result.set(id, proxy);
  }
  if (!result.size && !allowEmpty) throw new ProxyConfigError("Список прокси пуст. Назначьте прокси аккаунтам перед запуском ботов.");
  return result;
}

export async function loadProxyConfig(optional = false): Promise<Map<number, BotProxy>> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(process.env["PROXY_FILE"] || "proxies.json", "utf8"));
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw new ProxyConfigError("Не удалось прочитать JSON-файл прокси. Проверьте PROXY_FILE (по умолчанию proxies.json).");
  }
  return parseProxyConfig(value, optional);
}

export function proxyForBot(proxies: ReadonlyMap<number, BotProxy>, id: number): BotProxy {
  const proxy = proxies.get(id);
  if (!proxy) throw new ProxyConfigError(`Для бота ID ${id} не назначен прокси.`);
  return { ...proxy };
}

export function ipCheckURL(): string {
  const target = new URL(process.env.IP_CHECK_URL || "https://api.ipify.org?format=json");
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname);
  if (target.username || target.password || target.hash || !(target.protocol === "https:" || target.protocol === "http:" && loopback)) {
    throw new ProxyConfigError("IP_CHECK_URL должен использовать HTTPS либо локальный HTTP без реквизитов.");
  }
  return target.href;
}

export async function checkProxyIP(context: BrowserContext): Promise<string> {
  const endpoint = ipCheckURL();
  const page = await context.newPage();
  try {
    const response = await page.goto(endpoint, {
      waitUntil: "domcontentloaded", timeout: 20_000,
    });
    if (!response?.ok()) throw new Error();
    const result: unknown = await response.json();
    const ip = result && typeof result === "object" && "ip" in result ? result.ip : undefined;
    if (typeof ip !== "string" || !isIP(ip)) throw new Error();
    return ip;
  } catch {
    throw new Error("Проверка прокси не пройдена. Вход на площадку отменён.");
  } finally {
    await page.close().catch(() => undefined);
  }
}
