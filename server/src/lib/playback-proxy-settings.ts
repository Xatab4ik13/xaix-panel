import { z } from "zod";
import { decrypt, encrypt } from "./crypto.js";
import { pool } from "./db.js";
import { PlaybackError, readPlaybackProxies } from "./playback-viewers.js";
import type { BotProxy } from "./proxies.js";

export const guestProxyInput = z
  .object({
    server: z.string().trim().min(1).max(1024),
    username: z.string().trim().max(256),
    password: z.string().max(1024).optional(),
  })
  .strict();

export type GuestProxyChange =
  | { kind: "save"; slot: number; input: z.infer<typeof guestProxyInput> }
  | { kind: "remove"; slot: number }
  | { kind: "mode"; enabled: boolean };

const snapshot = z
  .object({
    enabled: z.boolean(),
    entries: z.array(
      z.tuple([
        z.number().int().positive(),
        z
          .object({
            server: z.string(),
            username: z.string().optional(),
            password: z.string().optional(),
          })
          .strict(),
      ]),
    ),
  })
  .strict();
type Row = { version: number; config_enc: string | null };
export type GuestProxyStorage = {
  read(): Promise<Row>;
  save(version: number, encrypted: string): Promise<boolean>;
};

const postgres: GuestProxyStorage = {
  async read() {
    const result = await pool.query<Row>(
      "select version, config_enc from playback_proxy_settings where singleton",
    );
    if (!result.rows[0]) throw new Error("Нет настроек прокси плееров");
    return result.rows[0];
  },
  async save(version, encrypted) {
    const result = await pool.query(
      "update playback_proxy_settings set version=version+1, config_enc=$2, updated_at=now() where singleton and version=$1",
      [version, encrypted],
    );
    return result.rowCount === 1;
  },
};

function normalized(input: z.infer<typeof guestProxyInput>, old?: BotProxy): BotProxy {
  let url: URL;
  try {
    url = new URL(input.server);
    if (
      !/^http:\/\/[^\\/?#@\s]+\/?$/i.test(input.server) ||
      url.protocol !== "http:" ||
      url.username ||
      url.password ||
      url.port === "0" ||
      !url.hostname
    )
      throw new Error();
  } catch {
    throw new PlaybackError(400, "Укажи HTTP-адрес без пути, логина и пароля.");
  }
  const username = input.username;
  if (input.password === undefined && old?.password && (old.server !== url.origin || old.username !== username)) {
    throw new PlaybackError(400, "Адрес или логин изменился. Введи пароль заново или удали сохранённый.");
  }
  const password = input.password ?? old?.password ?? "";
  if (password && !username) throw new PlaybackError(400, "Для пароля нужен логин прокси.");
  return { server: url.origin, ...(username ? { username, password } : {}) };
}

function conflict() {
  return new PlaybackError(412, "Настройки изменились. Обнови назначения и повтори действие.");
}

/** Slots are one-based and stable. A missing entry must never move later players to another proxy. */
export class PlaybackProxySettings {
  private entries = new Map<number, BotProxy>();
  private revision = -1;
  private usingProxies = false;
  private busy = false;
  private uncertain = false;
  readonly canDisable: boolean;

  constructor(
    private readonly file: string | undefined,
    cluster: boolean,
    private readonly storage: GuestProxyStorage = postgres,
  ) {
    this.canDisable = !cluster && !file?.trim();
  }

  get version() {
    return this.revision;
  }
  get enabled() {
    return this.usingProxies;
  }

  async load() {
    const row = await this.storage.read();
    if (row.version === this.revision) {
      this.uncertain = false;
      return;
    }
    if (row.version < this.revision) return;
    if (row.config_enc === null) {
      const file = readPlaybackProxies(this.file) ?? [];
      this.entries = new Map(file.map((proxy, i) => [i + 1, proxy]));
      this.usingProxies = !this.canDisable;
    } else {
      const config = snapshot.parse(JSON.parse(decrypt(row.config_enc)));
      this.entries = new Map(config.entries);
      this.usingProxies = config.enabled || !this.canDisable;
    }
    this.revision = row.version;
    this.uncertain = false;
  }

  async read(running: boolean) {
    if (this.uncertain) await this.load();
    return this.view(running);
  }

  view(running: boolean) {
    return {
      version: this.revision,
      enabled: this.usingProxies,
      canDisable: this.canDisable,
      running,
      source: this.revision === 0 && this.file?.trim() ? "file" : "database",
      items: [...this.entries]
        .sort(([a], [b]) => a - b)
        .map(([botId, proxy]) => ({
          botId,
          name: "Гость №" + botId,
          server: proxy.server,
          username: proxy.username ?? "",
          passwordConfigured: Boolean(proxy.password),
        })),
    };
  }

  resolve(count: number): BotProxy[] | undefined {
    if (this.revision < 0 || this.uncertain)
      throw new PlaybackError(503, "Обнови назначения прокси перед запуском.");
    if (!this.usingProxies) return undefined;
    return Array.from({ length: count }, (_, index) => {
      const proxy = this.entries.get(index + 1);
      if (!proxy) throw new PlaybackError(400, "Для гостя №" + (index + 1) + " не назначен прокси.");
      return { ...proxy };
    });
  }

  // Keep admission and writes mutually exclusive, including the async cluster admission.
  async exclusive<T>(version: number | undefined, action: () => Promise<T>): Promise<T> {
    if (this.busy) throw new PlaybackError(409, "Дождись завершения текущей операции.");
    if (version !== undefined && version !== this.revision) throw conflict();
    this.busy = true;
    try {
      return await action();
    } finally {
      this.busy = false;
    }
  }

  async change(version: number, change: GuestProxyChange) {
    return this.exclusive(version, async () => {
      const entries = new Map(this.entries);
      let enabled = this.usingProxies;
      if (change.kind === "mode") {
        if (!this.canDisable && !change.enabled)
          throw new PlaybackError(409, "Сервер требует подключение через прокси.");
        enabled = change.enabled;
      } else if (change.kind === "remove") {
        if (!entries.delete(change.slot)) throw new PlaybackError(404, "Этот гость уже без прокси.");
      } else {
        const next = normalized(change.input, entries.get(change.slot));
        for (const [slot, item] of entries) {
          if (
            slot !== change.slot &&
            item.server === next.server &&
            (item.username ?? "") === (next.username ?? "") &&
            (item.password ?? "") === (next.password ?? "")
          ) {
            throw new PlaybackError(409, "Этот прокси уже назначен гостю №" + slot + ".");
          }
        }
        entries.set(change.slot, next);
        enabled = true;
      }

      const encrypted = encrypt(JSON.stringify({ enabled, entries: [...entries] }));
      // If the database connection drops after COMMIT, never launch with an unconfirmed snapshot.
      let saved = false;
      try {
        saved = await this.storage.save(version, encrypted);
      } catch {
        this.uncertain = true;
        await this.load().catch(() => undefined);
        throw new PlaybackError(503, "Не удалось подтвердить сохранение. Обнови назначения прокси.");
      }
      if (!saved) {
        this.uncertain = true;
        await this.load();
        throw conflict();
      }
      this.uncertain = false;
      this.entries = entries;
      this.usingProxies = enabled;
      this.revision = version + 1;
      return this.view(false);
    });
  }
}
