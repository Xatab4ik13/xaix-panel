import { pool } from "./db.js";
import { encrypt, decrypt } from "./crypto.js";
import { loadProxyConfig, parseProxyConfig, ProxyConfigError, type BotProxy } from "./proxies.js";

export type ProxyInput = { server: string; username: string; password?: string };
export const RUNTIME_LOCK = 831200;

function normalize(id: number, value: ProxyInput, password: string): BotProxy {
  try {
    const url = new URL(value.server);
    if (url.username || url.password) throw new Error();
    url.username = value.username;
    url.password = password;
    return parseProxyConfig({ [id]: url.href }).get(id)!;
  } catch { throw new ProxyConfigError("Неверные параметры HTTP-прокси. Логин и пароль вводятся отдельно."); }
}

export async function loadAssignedProxies(): Promise<Map<number, BotProxy>> {
  const source = (await pool.query("select value from settings where key='proxy_source'")).rows[0]?.value;
  if (source !== "database") return loadProxyConfig();
  const { rows } = await pool.query("select * from bot_proxies");
  const config: Record<string, string> = {};
  for (const r of rows) {
    const url = new URL(r.server);
    url.username = r.username;
    url.password = r.password_enc ? decrypt(r.password_enc) : "";
    config[String(r.bot_id)] = url.href;
  }
  return parseProxyConfig(config);
}

export async function listProxies() {
  const source = (await pool.query("select value from settings where key='proxy_source'")).rows[0]?.value === "database" ? "database" : "file";
  const { rows } = await pool.query("select b.id, b.name, p.server, p.username, (coalesce(p.password_enc, '') <> '') as password_configured from bots b left join bot_proxies p on p.bot_id=b.id order by b.position,b.id");
  let file = new Map<number, BotProxy>();
  if (source === "file") file = await loadProxyConfig(true);
  return { source, items: rows.map(r => {
    const legacy = file.get(Number(r.id));
    return { botId: Number(r.id), name: r.name,
      server: source === "file" ? legacy?.server ?? "" : r.server ?? "",
      username: source === "file" ? legacy?.username ?? "" : r.username ?? "",
      passwordConfigured: source === "file" ? Boolean(legacy?.password) : r.password_configured };
  }) };
}

// Тот же advisory lock, который удерживает работающий менеджер: API другой
// реплики также не сможет изменить назначения во время тестового запуска.
async function mutate(fn: (c: import("pg").PoolClient) => Promise<void>, importing = false) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    if (!(await c.query("select pg_try_advisory_xact_lock($1) as ok", [RUNTIME_LOCK])).rows[0]?.ok) {
      throw new ProxyConfigError("Сначала нажмите «Стоп всё», затем измените прокси.");
    }
    const source = (await c.query("select value from settings where key='proxy_source'")).rows[0]?.value;
    if (!importing && source !== "database" && (await loadProxyConfig(true)).size) {
      throw new ProxyConfigError("Сначала импортируйте назначения из файла, чтобы сохранить прокси остальных аккаунтов.");
    }
    await fn(c);
    await c.query("insert into settings(key,value) values ('proxy_source','\"database\"'::jsonb) on conflict(key) do update set value=excluded.value");
    await c.query("commit");
  } catch (e) { await c.query("rollback"); throw e; }
  finally { c.release(); }
}

export async function saveProxy(id: number, value: ProxyInput) {
  await mutate(async c => {
    if (!(await c.query("select id from bots where id=$1", [id])).rowCount) throw new ProxyConfigError("Аккаунт не найден.");
    const old = (await c.query("select * from bot_proxies where bot_id=$1", [id])).rows[0];
    const password = value.username ? value.password ?? (old?.password_enc ? decrypt(old.password_enc) : "") : "";
    const proxy = normalize(id, value, password);
    const others = (await c.query("select * from bot_proxies where bot_id<>$1", [id])).rows;
    for (const r of others) {
      if (r.server === proxy.server && r.username === (proxy.username ?? "") && (r.password_enc ? decrypt(r.password_enc) : "") === password) {
        throw new ProxyConfigError("Этот прокси уже назначен другому аккаунту.");
      }
    }
    await c.query("insert into bot_proxies(bot_id,server,username,password_enc) values($1,$2,$3,$4) on conflict(bot_id) do update set server=$2,username=$3,password_enc=$4,updated_at=now()",
      [id, proxy.server, proxy.username ?? "", password ? encrypt(password) : ""]);
  });
}

export async function deleteProxy(id: number) {
  await mutate(async c => { await c.query("delete from bot_proxies where bot_id=$1", [id]); });
}

export async function importProxies() {
  const config = await loadProxyConfig();
  await mutate(async c => {
    const ids = new Set((await c.query("select id from bots")).rows.map(r => Number(r.id)));
    if ([...config.keys()].some(id => !ids.has(id))) throw new ProxyConfigError("В файле есть ID отсутствующих аккаунтов. Импорт отменён.");
    await c.query("delete from bot_proxies");
    for (const [id, p] of config) await c.query("insert into bot_proxies(bot_id,server,username,password_enc) values($1,$2,$3,$4)", [id,p.server,p.username ?? "",p.password ? encrypt(p.password) : ""]);
  }, true);
  return config.size;
}
