import { readdir, readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Не задана переменная DATABASE_URL");

const here = dirname(fileURLToPath(import.meta.url));
// Работает и из scripts/, и из dist/scripts/
const candidates = [join(here, "..", "migrations"), join(here, "..", "..", "migrations")];

const client = new pg.Client({ connectionString: url });
await client.connect();
await client.query("create table if not exists _migrations (name text primary key, at timestamptz default now())");

let dir = "";
for (const c of candidates) { try { await readdir(c); dir = c; break; } catch { /* next */ } }
if (!dir) throw new Error("Папка migrations не найдена");

const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
const { rows } = await client.query("select name from _migrations");
const done = new Set(rows.map((r) => r.name));

for (const f of files) {
  if (done.has(f)) continue;
  const sql = await readFile(join(dir, f), "utf8");
  await client.query("begin");
  try {
    await client.query(sql);
    await client.query("insert into _migrations(name) values ($1)", [f]);
    await client.query("commit");
    console.log("Применена", f);
  } catch (e) {
    await client.query("rollback");
    throw e;
  }
}
await client.end();
console.log("База в актуальном состоянии");
