import { pool } from "./db.js";
import { origins, permittedUrl, PlaybackError } from "./playback-viewers.js";

type OriginRow = { version: number; allowed_origins: string[] | null };
export type OriginStorage = {
  read(): Promise<OriginRow>;
  save(version: number, values: string[]): Promise<boolean>;
};

const postgres: OriginStorage = {
  async read() {
    const { rows } = await pool.query<OriginRow>(
      "select version, allowed_origins from playback_origin_settings where singleton",
    );
    if (!rows[0]) throw new Error("Нет списка площадок для просмотра");
    return rows[0];
  },
  async save(version, values) {
    const result = await pool.query(
      "update playback_origin_settings set allowed_origins = $2, version = version + 1, updated_at = now() where singleton and version = $1",
      [version, values],
    );
    return result.rowCount === 1;
  },
};

function parseOrigin(raw: string) {
  const value = raw.trim();
  const address = /^https?:\/\//i.test(value) ? value : "https://" + value;
  // Validate the raw authority as well: URL normalizes away /.., empty fragments and credentials.
  if (!/^https?:\/\/(?:\[[\da-f:.]+\]|[^\s:/\\@?#*%]+)(?::\d+)?\/?$/i.test(address)) {
    throw new PlaybackError(400, "Укажи домен без пути, параметров, логина и пароля.");
  }
  const url = permittedUrl(address);
  if (
    url.port === "0" ||
    !url.hostname ||
    (!url.hostname.startsWith("[") &&
      !url.hostname.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)))
  ) {
    throw new PlaybackError(400, "Проверь домен и порт площадки.");
  }
  return url.origin;
}

function staleList() {
  return new PlaybackError(412, "Список площадок изменился. Проверь его и повтори действие.");
}

export class PlaybackOriginSettings {
  // Keep a stable reference so the page, resource and WebSocket checks always agree.
  private readonly entries = new Set<string>();
  private revision = -1;
  private uncertain = false;

  constructor(
    private readonly initial: string[],
    private readonly storage: OriginStorage = postgres,
  ) {}

  get version() {
    return this.revision;
  }
  get allowed(): ReadonlySet<string> {
    return this.entries;
  }
  get needsReload() {
    return this.uncertain;
  }

  private apply(values: Set<string>, version: number) {
    this.entries.clear();
    for (const value of values) this.entries.add(value);
    this.revision = version;
    this.uncertain = false;
  }

  async load() {
    const row = await this.storage.read();
    if (row.version < this.revision) return;
    this.apply(origins(row.allowed_origins ?? this.initial), row.version);
  }

  // The route holds the same admission lock as /playback/start throughout the database write.
  async change(version: number, action: "add" | "remove", input: string) {
    if (this.uncertain || this.revision < 0) throw new PlaybackError(503, "Список площадок недоступен.");
    if (version !== this.revision) throw staleList();
    const next = new Set(this.entries);
    const origin = action === "remove" && next.has(input) ? input : parseOrigin(input);
    if (action === "add") {
      if (next.has(origin)) throw new PlaybackError(409, "Эта площадка уже есть в списке.");
      next.add(origin);
    } else if (!next.delete(origin)) {
      throw new PlaybackError(404, "Площадка уже удалена.");
    }

    let saved = false;
    try {
      saved = await this.storage.save(version, [...next]);
    } catch {
      // The transaction could have committed without acknowledgement. Fail closed until re-read.
      this.entries.clear();
      this.uncertain = true;
      throw new PlaybackError(503, "Не удалось подтвердить изменение списка площадок. Проверь список.");
    }
    if (!saved) {
      this.entries.clear();
      this.uncertain = true;
      await this.load();
      throw staleList();
    }
    this.apply(next, version + 1);
  }
}
