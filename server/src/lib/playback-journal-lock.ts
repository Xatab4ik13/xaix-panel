import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, open, type FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export type PlaybackLease = {
  acquire(onLost: () => void): Promise<void>;
  release(): Promise<void>;
};
type Holder = {
  child: ChildProcess;
  file: FileHandle | null;
  closed: boolean;
  done: Promise<void>;
};
type Options = { flockCommand?: string; acquireTimeoutMs?: number; releaseTimeoutMs?: number };

async function exitedWithin(holder: Holder, milliseconds: number) {
  if (holder.closed) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      holder.done.then(() => true),
      new Promise<false>(done => { timer = setTimeout(() => done(false), milliseconds); }),
    ]);
  } finally { clearTimeout(timer); }
}

/** Linux flock belongs to the shared open-file description inherited by fd 3.
 * The short-lived helper acquires it; this API's FileHandle keeps it held until
 * release/crash. Keep it through controller cleanup. Never unlink the lock inode.
 * Missing flock/platform support fails closed.
 */
export class PlaybackJournalLock implements PlaybackLease {
  readonly lockPath: string;
  private holder: Holder | null = null;
  private acquiring: Promise<void> | null = null;
  private releasing: Promise<void> | null = null;
  private generation = 0;
  constructor(journalPath: string, private options: Options = {}) {
    this.lockPath = `${resolve(journalPath)}.lock`;
  }
  acquire(onLost: () => void): Promise<void> {
    if (this.holder || this.acquiring || this.releasing) return Promise.reject(new Error("Право записи журнала уже получается или удерживается"));
    const generation = this.generation;
    const operation = this.acquireOnce(generation, onLost);
    this.acquiring = operation;
    void operation.finally(() => { if (this.acquiring === operation) this.acquiring = null; }).catch(() => undefined);
    return operation;
  }
  private async acquireOnce(generation: number, _onLost: () => void) {
    if (process.platform !== "linux") throw new Error("Для журнала видеосессий нужен Linux с flock; запуск отменён");
    await mkdir(dirname(this.lockPath), { recursive: true, mode: 0o700 });
    const file = await open(this.lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try {
      if (!(await file.stat()).isFile()) throw new Error("Файл блокировки журнала должен быть обычным файлом");
      await file.chmod(0o600);
      if (generation !== this.generation) throw new Error("Получение права записи журнала отменено");
    } catch (error) { await file.close(); throw error; }
    const child = spawn(this.options.flockCommand ?? "flock", ["-n", "-E", "75", "3"], {
      shell: false, stdio: ["ignore", "ignore", "ignore", file.fd],
    });
    let finished!: () => void;
    const holder: Holder = { child, file, closed: false,
      done: new Promise<void>(done => { finished = done; }) };
    this.holder = holder;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((accept, reject) => {
        timer = setTimeout(() => reject(new Error("flock не подтвердил право записи журнала; запуск отменён")), this.options.acquireTimeoutMs ?? 5_000);
        child.once("error", () => reject(new Error("Не удалось запустить flock. Нужен Linux с util-linux; запуск отменён")));
        child.once("close", code => {
          holder.closed = true;
          finished();
          if (code === 0) accept();
          else reject(new Error(code === 75
            ? "Журналом видеосессий уже управляет другой API"
            : "Не удалось удержать flock журнала; запуск отменён"));
        });
      });
      if (generation !== this.generation) throw new Error("Получение права записи журнала отменено");
    } catch (error) {
      await this.stop(holder);
      throw error;
    } finally { clearTimeout(timer); }
  }
  private signal(holder: Holder, signal: NodeJS.Signals) {
    if (!holder.child.pid || holder.closed) return;
    try { holder.child.kill(signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
  private async stop(holder: Holder) {
    if (!await exitedWithin(holder, this.options.releaseTimeoutMs ?? 1_000)) {
      this.signal(holder, "SIGTERM");
      if (!await exitedWithin(holder, 250)) {
        this.signal(holder, "SIGKILL");
        if (!await exitedWithin(holder, 250)) throw new Error("Остановка flock не подтверждена; новый запуск запрещён");
      }
    }
    // Close only after the helper exits: no subprocess retains a duplicate fd.
    const file = holder.file;
    holder.file = null;
    if (file) await file.close();
    if (this.holder === holder) this.holder = null;
  }
  release(): Promise<void> {
    if (this.releasing) return this.releasing;
    this.generation++;
    const operation = (async () => {
      if (this.holder) await this.stop(this.holder);
      await this.acquiring?.catch(() => undefined);
      if (this.holder) await this.stop(this.holder);
    })();
    this.releasing = operation;
    void operation.finally(() => { if (this.releasing === operation) this.releasing = null; }).catch(() => undefined);
    return operation;
  }
}

/** File lease first, DB lease second. Release in reverse order after cleanup. */
export class CompositePlaybackLease implements PlaybackLease {
  private acquiring: Promise<void> | null = null;
  private releasing: Promise<void> | null = null;
  private firstHeld = false;
  private secondHeld = false;
  private closed = false;
  constructor(private first: PlaybackLease, private second: PlaybackLease) {}
  acquire(onLost: () => void): Promise<void> {
    if (this.acquiring || this.closed) return Promise.reject(new Error("Получение права управления уже начато или отменено"));
    let lost = false;
    const onLeaseLost = () => { if (!lost) { lost = true; onLost(); } };
    return this.acquiring = (async () => {
      try {
        await this.first.acquire(onLeaseLost);
        this.firstHeld = true;
        if (lost || this.closed) throw new Error("Право управления потеряно при запуске");
        await this.second.acquire(onLeaseLost);
        this.secondHeld = true;
        if (lost || this.closed) throw new Error("Право управления потеряно при запуске");
      } catch (error) {
        await this.cleanup();
        throw error;
      }
    })();
  }
  private async cleanup() {
    try {
      if (this.secondHeld) { this.secondHeld = false; await this.second.release(); }
    } finally {
      if (this.firstHeld) { this.firstHeld = false; await this.first.release(); }
    }
  }
  release(): Promise<void> {
    this.closed = true;
    return this.releasing ??= (async () => {
      await this.acquiring?.catch(() => undefined);
      await this.cleanup();
    })();
  }
}
