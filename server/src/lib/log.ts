import { pool } from "./db.js";
import { hhmmss, publish, type LogEntry, type LogKind } from "./events.js";

/** Записать событие в журнал и разослать пультам. */
export async function addLog(kind: LogKind, who: string, text: string, botId: number | null = null): Promise<void> {
  const { rows } = await pool.query(
    "insert into log (type, who, text, bot_id) values ($1,$2,$3,$4) returning id, at", [kind, who, text, botId]);
  const entry: LogEntry = { id: Number(rows[0].id), t: hhmmss(rows[0].at), kind, who, m: text };
  publish({ type: "log", entry });
}

export async function recentLog(limit: number): Promise<LogEntry[]> {
  const { rows } = await pool.query("select id, at, type, who, text from log order by at desc, id desc limit $1", [limit]);
  return rows.map((r) => ({ id: Number(r.id), t: hhmmss(r.at), kind: r.type, who: r.who, m: r.text }));
}
