import type { PoolClient } from "pg";
import { pool } from "./db.js";
import { RUNTIME_LOCK } from "./proxy-store.js";
import { RuntimeBusyError } from "./runtime.js";

/** Только один процесс управляет аккаунтами одной базы одновременно. */
export class RuntimeLease {
  private client: PoolClient | null = null;
  private generation = 0;
  private acquiring: object | null = null;
  private returned = new WeakSet<PoolClient>();
  constructor(
    private connect: () => Promise<PoolClient> = () => pool.connect(),
    private lock = RUNTIME_LOCK,
    private busyMessage = "Этими аккаунтами уже управляет другой сервер. Остановите его перед запуском.",
  ) {}

  private destroy(client: PoolClient) {
    if (this.returned.has(client)) return;
    this.returned.add(client);
    client.release(true);
  }

  async acquire(onLost: () => void) {
    if (this.client || this.acquiring) throw new RuntimeBusyError("Этот сервер уже удерживает или получает право запуска.");
    const acquisition = {};
    this.acquiring = acquisition;
    const generation = this.generation;
    let client: PoolClient | null = null;
    let failed = false;
    try {
      client = await this.connect();
      const connection = client;
      const lost = () => {
        failed = true;
        if (this.client !== connection) return;
        this.client = null;
        this.destroy(connection);
        if (generation === this.generation) onLost();
      };
      // Слушаем ошибку до SQL: потеря соединения во время acquire тоже обрабатывается.
      client.on("error", lost);
      client.once("end", lost);
      if (generation !== this.generation) throw new Error("Запуск отменён");
      const locked = (await client.query("select pg_try_advisory_lock($1) as ok", [this.lock])).rows[0]?.ok;
      if (failed || generation !== this.generation) throw new Error("Запуск отменён или соединение с базой потеряно");
      if (!locked) throw new RuntimeBusyError(this.busyMessage);
      this.client = client;
    } catch (error) {
      if (client) this.destroy(client);
      throw error;
    } finally {
      if (this.acquiring === acquisition) this.acquiring = null;
    }
  }
  async release() {
    this.generation++;
    this.acquiring = null;
    const client = this.client; this.client = null;
    if (!client) return;
    try { await client.query("select pg_advisory_unlock($1)", [this.lock]); }
    finally { this.destroy(client); }
  }
}
