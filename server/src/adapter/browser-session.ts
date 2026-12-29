import type { Browser, BrowserContext, ElementHandle, Page } from "playwright-core";
import { checkProxyIP, type BotProxy } from "../lib/proxies.js";
import { BrowserMediaCapture } from "./browser-media.js";

/**
 * Адаптер площадки через браузер: один бот = один изолированный контекст (свои cookie).
 * Ничего не знает о конкретной площадке: форму входа и поле чата ищет по виду страницы.
 * Если на конкретной площадке поиск ошибается, селекторы можно задать вручную (Overrides).
 *
 * Капчу и проверки на входе адаптер НЕ обходит: он сообщает «нужна капча», и бот получает статус «ошибка».
 */

export type Overrides = {
  /** CSS-селекторы; любое поле можно не указывать — тогда ищется само. */
  loginTrigger?: string; login?: string; password?: string; submit?: string;
  chatInput?: string; chatItem?: string;
  /** Только сообщения текущего аккаунта; иначе chatItem сверяется с логином. */
  chatOwnItem?: string;
  /** Необязательный GET endpoint своей площадки. Редиректы не выполняются. */
  healthUrl?: string;
  healthTimeoutMs?: number;
  sendTimeoutMs?: number;
};

/** fatal = повторять бессмысленно (неверный пароль, капча); иначе — временный сбой, переподключаем. */
export class BotError extends Error {
  constructor(message: string, public fatal: boolean) { super(message); }
}

/** A stale queued reply is cancelled without treating the browser as disconnected. */
export class SendCancelledError extends Error {
  name = "SendCancelledError";
  constructor() { super("Отправка отменена: контекст или состояние запуска изменились"); }
}

import { aiReady, complete } from "../lib/ai.js";

export type Creds = { login: string; password: string };
/** Спросить у модератора код из письма (вход с подтверждением по почте). */
export type AskCode = () => Promise<string>;

const CODE_FIELD = 'input[autocomplete="one-time-code"], input[name*="code" i], input[id*="code" i], input[placeholder*="код" i], input[placeholder*="code" i], input[name*="otp" i]';
export type ChatLine = { user: string; text: string };
export type SessionHealth = { ok: boolean; reason?: string };
export type SendResult = { confirmed: boolean };

const CHAT_HINT = /чат|сообщ|message|chat|написат|comment|say something/i;
const LOGIN_WORDS = /^\s*(войти|вход|log ?in|sign ?in)\s*$/i;
const BAD_CREDS = /неверн|не найден|ошибк|invalid|incorrect|wrong|failed|denied/i;
const CAPTCHA = /captcha|капч|recaptcha|hcaptcha|turnstile|я не робот|not a robot/i;

const FIELD = 'input:not([type]), input[type="text"], input[type="email"], input[type="tel"], input[type="search"]';

export class BrowserSession {
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private mediaCapture: BrowserMediaCapture | null = null;
  private chatInput: ElementHandle | null = null;
  private closed = false;
  private crashed = false;
  private currentLogin = "";
  private sendTail: Promise<void> = Promise.resolve();
  private pending = new Set<(reason: Error) => void>();
  private sendSequence = 0;
  private dropHandlers: Array<(why: string) => void> = [];

  exitIP: string | null = null;

  constructor(private browser: Browser, private url: string, private ov: Overrides = {}, private proxy?: BotProxy) {}

  onDrop(f: (why: string) => void) { this.dropHandlers.push(f); }
  private drop(why: string) { if (this.closed) return; this.dropHandlers.forEach((f) => f(why)); }

  /** Войти и открыть страницу стрима. */
  async open(c: Creds, askCode?: AskCode): Promise<void> {
    if (this.closed) throw new BotError("Сессия закрыта", false);
    if (!this.proxy) throw new BotError("Боту не назначен прокси", true);
    this.currentLogin = c.login;
    // Chromium otherwise connects to loopback directly, outside the assigned proxy.
    const context = await this.browser.newContext({ proxy: { ...this.proxy, bypass: "<-loopback>" } });
    if (this.closed) { await context.close(); throw new BotError("Запуск отменён", false); }
    this.context = context;
    try {
      this.exitIP = await checkProxyIP(context);
    } catch {
      await this.close();
      throw new BotError("Проверка прокси не пройдена. Вход на площадку отменён.", false);
    }
    // При запуске через tsx функции, передаваемые в страницу, ссылаются на __name — определяем заглушку
    if (this.closed) throw new BotError("Запуск отменён", false);
    await context.addInitScript("window.__name = window.__name || ((f) => f);");
    const page = await context.newPage();
    if (this.closed) { await page.close(); throw new BotError("Запуск отменён", false); }
    this.page = page;
    page.setDefaultTimeout(15_000);
    page.on("close", () => { this.cancelPending("Страница закрыта"); this.drop("Страница закрыта"); });
    page.on("crash", () => { this.crashed = true; this.cancelPending("Страница упала"); this.drop("Страница упала"); });

    try { await page.goto(this.url, { waitUntil: "domcontentloaded", timeout: 30_000 }); }
    catch { throw new BotError("Страница стрима не открывается", false); }

    await this.login(page, c, askCode);

    // После входа площадка могла увести на другую страницу — возвращаемся на стрим.
    if (!sameLocation(page.url(), this.url)) {
      try { await page.goto(this.url, { waitUntil: "domcontentloaded", timeout: 30_000 }); }
      catch { throw new BotError("Страница стрима не открывается", false); }
    }

    this.chatInput = await this.findChatInput(page);
    if (!this.chatInput) throw new BotError("Не найдено поле чата на странице стрима", true);
  }

  private async passwordField(page: Page) {
    const sel = this.ov.password ?? 'input[type="password"]';
    const l = page.locator(`${sel}:visible`);
    return (await l.count()) > 0 ? l.first() : null;
  }

  private async login(page: Page, c: Creds, askCode?: AskCode) {
    let pass = await this.passwordField(page);
    if (!pass) {
      // Формы входа нет на странице — ищем кнопку «Войти»
      const trigger = this.ov.loginTrigger
        ? page.locator(this.ov.loginTrigger).first()
        : page.locator("a:visible, button:visible, [role=button]:visible").filter({ hasText: LOGIN_WORDS }).first();
      const found = (await trigger.count()) ? trigger : await this.aiPick(page, "a, button, [role=button]", "кнопку или ссылку, которая открывает вход в аккаунт (войти / log in / sign in / иконка профиля)");
      if (found) {
        await found.click().catch(() => undefined);
        await page.waitForLoadState("domcontentloaded").catch(() => undefined);
        pass = await page.locator('input[type="password"]:visible').first().waitFor({ timeout: 8000 }).then(() => this.passwordField(page)).catch(() => null);
      }
    }
    if (!pass) return; // площадка не просит вход — идём дальше

    if (await this.hasCaptcha(page)) throw new BotError("На входе требуется капча — бот её не проходит", true);

    const passHandle = (await pass.elementHandle())!;
    const user = this.ov.login
      ? await page.$(this.ov.login)
      : (await passHandle.evaluateHandle((p, fieldSel) => {
          const root = p.closest("form") ?? document;
          const all = Array.from(root.querySelectorAll<HTMLInputElement>(fieldSel)).filter((e) => e.offsetParent !== null);
          const before = all.filter((e) => e.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING);
          return before[before.length - 1] ?? all[0] ?? null;
        }, FIELD)).asElement();
    if (!user) throw new BotError("Не найдено поле логина", true);

    await user.fill(c.login);
    await passHandle.fill(c.password);
    const submit = this.ov.submit ? page.locator(this.ov.submit).first() : null;
    if (submit) await submit.click(); else await passHandle.press("Enter");

    // Площадка может попросить код из письма — ждём, пока модератор введёт его на пульте
    const codeField = page.locator(`${CODE_FIELD}`).filter({ visible: true }).first();
    const needCode = await codeField.waitFor({ timeout: 8000 }).then(() => true).catch(() => false);
    if (needCode) {
      if (!askCode) throw new BotError("Площадка просит код из почты", true);
      const code = await askCode();
      await codeField.fill(code);
      await codeField.press("Enter");
      const ok = await codeField.waitFor({ state: "detached", timeout: 12_000 }).then(() => true).catch(() => false)
        || !(await codeField.isVisible().catch(() => false));
      if (!ok) throw new BotError("Код из почты не принят", true);
      await page.waitForLoadState("domcontentloaded").catch(() => undefined);
      return;
    }

    // Вход удался, если поле пароля исчезло
    const gone = await page.locator('input[type="password"]:visible').first().waitFor({ state: "detached", timeout: 12_000 }).then(() => true).catch(() => false)
      || (await this.passwordField(page)) === null;
    if (!gone) {
      if (await this.hasCaptcha(page)) throw new BotError("На входе требуется капча — бот её не проходит", true);
      const text = await page.evaluate(() => document.body.innerText).catch(() => "");
      throw new BotError(BAD_CREDS.test(text) ? "Неверный логин или пароль" : "Не удалось войти: форма входа осталась на странице", true);
    }
    await page.waitForLoadState("domcontentloaded").catch(() => undefined);
  }

  private async hasCaptcha(page: Page): Promise<boolean> {
    const frames = page.frames().some((f) => CAPTCHA.test(f.url()));
    if (frames) return true;
    return page.evaluate((src) => new RegExp(src, "i").test(document.body.innerText) || !!document.querySelector("[class*=captcha i], [id*=captcha i]"), CAPTCHA.source).catch(() => false);
  }

  private async findChatInput(page: Page, quick = false): Promise<ElementHandle | null> {
    if (this.ov.chatInput) {
      if (!quick) { try { await page.waitForSelector(this.ov.chatInput, { timeout: 10_000 }); } catch { return null; } }
      return page.$(this.ov.chatInput);
    }
    // Чат может подгрузиться чуть позже страницы
    for (let i = 0; i < (quick ? 1 : 12); i++) {
      const h = (await page.evaluateHandle((hint) => {
        const re = new RegExp(hint, "i");
        const vis = (e: Element) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== "hidden"; };
        const cands = Array.from(document.querySelectorAll<HTMLElement>('textarea, input:not([type]), input[type="text"], input[type="search"], [contenteditable=""], [contenteditable="true"]'))
          .filter((e) => vis(e) && !(e as HTMLInputElement).disabled && !e.closest("form")?.querySelector('input[type="password"]'));
        let best: HTMLElement | null = null; let bestScore = -1;
        for (const e of cands) {
          const meta = [e.getAttribute("placeholder"), e.getAttribute("aria-label"), e.getAttribute("name"), e.id, e.className].join(" ");
          const score = (re.test(meta) ? 10 : 0) + (e.tagName === "TEXTAREA" ? 1 : 0);
          if (score >= bestScore) { best = e; bestScore = score; }   // при равенстве — тот, что ниже в документе
        }
        return best;
      }, CHAT_HINT.source)).asElement();
      if (h) return h;
      if (!quick) await page.waitForTimeout(1000);
    }
    if (quick) return null;
    const ai = await this.aiPick(page, 'textarea, input:not([type]), input[type="text"], [contenteditable=""], [contenteditable="true"]', "поле ввода сообщения в чат трансляции");
    return ai ? await ai.elementHandle() : null;
  }

  /**
   * Если обычный поиск не сработал — показываем ИИ список видимых элементов страницы
   * и просим выбрать нужный. Только выбор элемента, без обхода каких-либо проверок.
   */
  private async aiPick(page: Page, selector: string, what: string) {
    if (!aiReady()) return null;
    const items = await page.evaluate((sel) => {
      const out: string[] = [];
      document.querySelectorAll<HTMLElement>(sel).forEach((e) => {
        const r = e.getBoundingClientRect();
        if (!r.width || !r.height || out.length >= 80) return;
        const i = out.length; e.setAttribute("data-bot-pick", String(i));
        const d = [e.tagName.toLowerCase(), (e.innerText || "").trim().slice(0, 40), e.getAttribute("placeholder"), e.getAttribute("aria-label"), e.getAttribute("title"), e.id, String(e.className).slice(0, 60), e.getAttribute("href")].filter(Boolean).join(" | ");
        out.push(`${i}: ${d}`);
      });
      return out;
    }, selector).catch(() => [] as string[]);
    if (!items.length) return null;
    const ans = await complete("Ты помогаешь найти элемент на веб-странице. Ответь только номером элемента или словом нет.", `Найди ${what}.\n${items.join("\n")}`, 0).catch(() => "");
    const n = ans.match(/\d+/)?.[0];
    if (n === undefined || Number(n) >= items.length) return null;
    const l = page.locator(`[data-bot-pick="${n}"]`).first();
    return (await l.count()) ? l : null;
  }

  /** Снимок видимой части страницы (кадр трансляции) в JPEG. */
  async snapshot(): Promise<Buffer> {
    if (!this.page) throw new BotError("Страница не открыта", false);
    const video = await this.page.$("video").catch(() => null);
    const target = video && (await video.boundingBox()) ? video : this.page;
    return await target.screenshot({ type: "jpeg", quality: 60 });
  }

  async createMediaCapture(audio: boolean) {
    if (!this.page || this.closed || this.crashed) throw new BotError("Страница не открыта", false);
    const capture = new BrowserMediaCapture(this.page);
    const previous = this.mediaCapture;
    this.mediaCapture = capture;
    if (previous) void previous.stop();
    try {
      await capture.start(audio);
      if (this.closed || this.mediaCapture !== capture) { await capture.stop(); throw new BotError("Захват отменён", false); }
      return capture;
    } catch (error) { await capture.stop(); if (this.mediaCapture === capture) this.mediaCapture = null; throw error; }
  }

  private timeout(value: number | undefined, fallback: number) {
    return typeof value === "number" && Number.isFinite(value) && value > 0
      ? Math.min(60_000, value) : fallback;
  }

  private cancelPending(message: string) {
    for (const reject of this.pending) reject(new BotError(message, false));
    this.pending.clear();
  }

  private bounded<T>(work: (signal: AbortSignal) => Promise<T>, timeout: number, message: string): Promise<T> {
    if (this.closed) return Promise.reject(new BotError("Сессия закрыта", false));
    return new Promise<T>((resolve, reject) => {
      const abort = new AbortController();
      const fail = (error: Error) => { abort.abort(); cleanup(); reject(error); };
      const timer = setTimeout(() => fail(new BotError(message, false)), timeout);
      const cleanup = () => { clearTimeout(timer); this.pending.delete(fail); };
      this.pending.add(fail);
      Promise.resolve().then(() => work(abort.signal)).then(
        (value) => { cleanup(); resolve(value); },
        (error) => { cleanup(); reject(error); },
      );
    });
  }

  private async freshChatInput(page: Page): Promise<ElementHandle | null> {
    // При явном селекторе каждый раз получаем новый узел после перерисовки чата.
    let input = this.ov.chatInput ? await page.$(this.ov.chatInput) : this.chatInput;
    if (input && await input.isVisible().catch(() => false) && await input.isEditable().catch(() => false)) return input;
    input = await this.findChatInput(page, true);
    return input && await input.isVisible().catch(() => false) && await input.isEditable().catch(() => false) ? input : null;
  }

  /** Проверяет страницу и форму чата, но не доказывает работоспособность WebSocket. */
  async health(): Promise<SessionHealth> {
    const page = this.page, context = this.context;
    if (this.closed || !page || !context || page.isClosed()) return { ok: false, reason: "Страница закрыта" };
    if (this.crashed) return { ok: false, reason: "Страница упала" };
    const timeout = this.timeout(this.ov.healthTimeoutMs, 5000);
    try {
      return await this.bounded(async () => {
        const online = await page.evaluate(() => navigator.onLine);
        if (!online) return { ok: false, reason: "Браузер сообщает об отсутствии сети" };
        const loginSelectors = [this.ov.password ?? 'input[type="password"]', this.ov.login].filter((x): x is string => !!x);
        for (const selector of loginSelectors) {
          if (await page.locator(selector).first().isVisible()) return { ok: false, reason: "Снова показана форма входа" };
        }
        if (!await this.freshChatInput(page)) return { ok: false, reason: "Поле чата отсутствует или недоступно для ввода" };
        if (this.ov.healthUrl) {
          const endpoint = new URL(this.ov.healthUrl, this.url);
          const target = new URL(this.url);
          if (endpoint.origin !== target.origin || endpoint.username || endpoint.password || !["http:", "https:"].includes(endpoint.protocol)) {
            return { ok: false, reason: "healthUrl должен вести на тот же origin, что и площадка" };
          }
          const response = await context.request.get(endpoint.href, { timeout, maxRedirects: 0 });
          try {
            if (!response.ok()) return { ok: false, reason: `Проверка площадки: HTTP ${response.status()}` };
          } finally { await response.dispose(); }
        }
        return { ok: true };
      }, timeout, "Страница не отвечает на проверку состояния");
    } catch (error) {
      return { ok: false, reason: error instanceof BotError ? error.message : "Не удалось проверить состояние страницы или площадки" };
    }
  }

  /** Сериализация исключает перемешивание fill/Enter при одновременных командах. */
  send(text: string, shouldSend?: () => boolean): Promise<SendResult> {
    const job = this.sendTail.then(() => {
      if (shouldSend && !shouldSend()) throw new SendCancelledError();
      return this.sendOnce(text, shouldSend);
    });
    this.sendTail = job.then(() => undefined, () => undefined);
    return job;
  }

  private async sendOnce(text: string, shouldSend?: () => boolean): Promise<SendResult> {
    const page = this.page;
    if (this.closed || this.crashed || !page || page.isClosed()) throw new BotError("Бот не на стриме", false);
    if (!text.trim()) throw new BotError("Сообщение пустое", true);
    const timeout = this.timeout(this.ov.sendTimeoutMs, 12_000);
    const selector = this.ov.chatOwnItem ?? this.ov.chatItem;
    const canConfirm = !!selector && (!!this.ov.chatOwnItem || !!this.currentLogin);
    const key = `__botSend_${++this.sendSequence}`;
    const uncertain = "Подтверждение отправки не получено: сообщение могло быть отправлено. Не повторяйте автоматически.";
    try {
      return await this.bounded(async (signal) => {
        const active = () => {
          if (shouldSend && !shouldSend()) throw new SendCancelledError();
          if (signal.aborted || this.closed) throw new BotError("Сессия закрыта", false);
        };
        active();
        const input = await this.freshChatInput(page);
        active();
        if (!input) throw new BotError("Не найдено доступное поле чата", false);
        this.chatInput = input;
        await input.click({ timeout });
        active();
        await input.fill(text, { timeout });
        active();
        if (canConfirm) {
          await page.evaluate(({ selector, text, own, login, key, timeout }) => {
            const normal = (value: string) => value.replace(/\s+/g, " ").trim();
            const matches = (element: Element) => {
              const full = normal(element.textContent ?? "");
              const children = Array.from(element.children).filter((child) => normal(child.textContent ?? ""));
              const colon = /^(.{1,128}?):\s*([\s\S]+)$/.exec(full);
              const author = children.length >= 2 ? normal(children[0]!.textContent ?? "").replace(/:$/, "") : colon?.[1] ?? "";
              const message = children.length >= 2 ? normal(children.slice(1).map((child) => child.textContent ?? "").join(" ")) : colon?.[2] ?? full;
              return (own || normal(author).toLowerCase() === normal(login).toLowerCase())
                && (normal(message) === normal(text) || (own && full === normal(text)));
            };
            const elements = () => Array.from(document.querySelectorAll(selector));
            const baseline = new Map(elements().map((element) => [element, normal(element.textContent ?? "")]));
            const baselineMatches = elements().filter(matches).length;
            const state = { confirmed: false, observer: null as MutationObserver | null, timer: 0 };
            const globals = window as unknown as Record<string, typeof state>;
            globals[key] = state;
            const check = () => {
              const found = elements().filter(matches);
              if (found.length > baselineMatches && found.some((element) => baseline.get(element) !== normal(element.textContent ?? ""))) {
                state.confirmed = true;
                state.observer?.disconnect();
              }
            };
            state.observer = new MutationObserver(check);
            state.observer.observe(document.body, { childList: true, subtree: true, characterData: true });
            state.timer = window.setTimeout(() => { state.observer?.disconnect(); delete globals[key]; }, timeout + 2000);
          }, { selector: selector!, text, own: !!this.ov.chatOwnItem, login: this.currentLogin, key, timeout });
        }
        active();
        await input.press("Enter", { timeout });
        if (!canConfirm) return { confirmed: false };
        const handle = await page.waitForFunction((key) => {
          const state = (window as unknown as Record<string, { confirmed?: boolean }>)[key];
          return state?.confirmed === true;
        }, key, { timeout });
        await handle.dispose();
        return { confirmed: true };
      }, timeout, uncertain);
    } catch (error) {
      if (error instanceof SendCancelledError) throw error;
      if (error instanceof BotError && error.message === "Не найдено доступное поле чата") throw error;
      // Не оставляем зависшую fill/press работать одновременно со следующей отправкой.
      void this.close();
      throw new BotError(uncertain, false);
    } finally {
      if (canConfirm && !page.isClosed()) {
        // Очистка не блокирует закрытие зависшей страницы; есть и таймер внутри страницы.
        void page.evaluate((key) => {
          const globals = window as unknown as Record<string, { observer?: MutationObserver; timer?: number }>;
          const state = globals[key];
          state?.observer?.disconnect();
          window.clearTimeout(state?.timer);
          delete globals[key];
        }, key).catch(() => undefined);
      }
    }
  }

  /** Следить за новыми сообщениями чата и передавать их в onLine. */
  async startReading(onLine: (l: ChatLine) => void): Promise<void> {
    if (!this.page || !this.chatInput || !this.context) return;
    const page = this.page;
    await page.exposeFunction("__botChatLine", (user: string, text: string) => onLine({ user, text })).catch(() => undefined);
    await page.evaluate(({ itemSel }) => {
      const w = window as unknown as { __botReading?: boolean; __botChatLine: (u: string, t: string) => void };
      if (w.__botReading) return;
      w.__botReading = true;
      const seen = new WeakSet<Element>();
      const inForm = (e: Element) => !!e.closest("form, textarea, input");
      const looksLikeItem = (e: Element): boolean => {
        if (itemSel) return e.matches(itemSel);
        const p = e.parentElement; if (!p || inForm(e)) return false;
        const sib = Array.from(p.children).some((c) => c !== e && c.tagName === e.tagName);
        return sib || /^(UL|OL)$/.test(p.tagName) || /chat|msg|messag|чат/i.test(`${p.className} ${p.id} ${e.className}`);
      };
      const parse = (e: Element): [string, string] | null => {
        const kids = Array.from(e.children).filter((c) => (c.textContent ?? "").trim());
        if (kids.length >= 2) return [(kids[0]!.textContent ?? "").trim().replace(/:$/, ""), kids.slice(1).map((c) => (c.textContent ?? "").trim()).join(" ")];
        const m = /^(.{1,40}?):\s*(.+)$/s.exec((e.textContent ?? "").trim());
        return m ? [m[1]!.trim(), m[2]!.trim()] : null;
      };
      new MutationObserver((muts) => {
        for (const m of muts) for (const n of Array.from(m.addedNodes)) {
          if (n.nodeType !== 1) continue;
          const e = n as Element;
          let p: Element | null = e.parentElement; let nested = false;
          while (p) { if (seen.has(p)) { nested = true; break; } p = p.parentElement; }
          if (nested) continue;
          const len = (e.textContent ?? "").trim().length;
          if (len < 1 || len > 600 || !looksLikeItem(e)) continue;
          const r = parse(e); if (!r) continue;
          seen.add(e);
          w.__botChatLine(r[0], r[1]);
        }
      }).observe(document.body, { childList: true, subtree: true });
    }, { itemSel: this.ov.chatItem ?? null });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.cancelPending("Сессия закрыта");
    if (this.mediaCapture) void this.mediaCapture.stop();
    this.mediaCapture = null;
    try { await this.context?.close(); } catch { /* уже закрыт */ }
    this.context = null; this.page = null; this.chatInput = null;
  }
}

function sameLocation(a: string, b: string): boolean {
  try { const x = new URL(a), y = new URL(b); return x.origin === y.origin && x.pathname === y.pathname; } catch { return false; }
}
