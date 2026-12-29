/** Real browser check of the isolated main panel. No provider calls or mocked UI. */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";

type Credentials = { pult: string; login: string; password: string; testEmailCode: string; accounts: { id: number; login: string }[] };
type Control = { running: boolean; paused: boolean; codes: { id: number; name: string }[]; runtime: { online: number; contexts: number; browsers: number } };
type Playback = { enabled: boolean; running: boolean; target: number; opened: number; playing: number; contexts: number; browsers: number; failed: number };
const directory = resolve(process.argv[2] || "../.local/runtime");
const credentials = JSON.parse(await readFile(join(directory, "credentials.json"), "utf8")) as Credentials;
const state = JSON.parse(await readFile(join(directory, "state.json"), "utf8")) as { apiOrigin: string; labOrigin: string; playbackOrigin?: string | null; webOrigin: string };
const secrets = [credentials.password];

function loopback(raw: string) {
  const url = new URL(raw);
  assert.equal(url.protocol, "http:", "Проверка допускает только локальный HTTP");
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "Проверка допускает только loopback");
  assert.ok(!url.username && !url.password && !url.search && !url.hash && url.pathname === "/", "Нужен origin без пути и реквизитов");
  return url.origin;
}
const webOrigin = loopback(state.webOrigin), apiOrigin = loopback(state.apiOrigin), labOrigin = loopback(state.labOrigin);
const playbackOrigin = state.playbackOrigin ? loopback(state.playbackOrigin) : null;
const playbackUrl = playbackOrigin ? `${playbackOrigin}/watch?quality=360p` : `${labOrigin}/`;
assert.equal(loopback(credentials.pult), webOrigin);
assert.ok(credentials.login && credentials.password && credentials.testEmailCode);
const regular = credentials.accounts.find(account => account.login === "regularbot");
const mail = credentials.accounts.find(account => account.login === "mailbot");
assert.ok(regular && mail, "Нужны подготовленные regularbot и mailbot");
const redact = (text: string) => secrets.reduce((value, secret) => secret ? value.replaceAll(secret, "[скрыто]") : value, text);
const startedAt = Date.now(), stages: string[] = [], pageErrors: string[] = [];
let stage = "Запуск Chromium", bearer = "", sseConnected = false, finished = false;
let cleanupPromise: Promise<void> | undefined;
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || chromium.executablePath(),
  headless: true,
  args: ["--no-sandbox", "--disable-background-networking", "--mute-audio"],
});
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const allowed = new Set([webOrigin, apiOrigin, labOrigin]);
if (playbackOrigin) allowed.add(playbackOrigin);
await context.route("**/*", route => {
  const url = new URL(route.request().url());
  return allowed.has(url.origin) ? route.continue() : route.abort();
});
const page = await context.newPage();
page.setDefaultTimeout(20_000);
page.on("pageerror", error => pageErrors.push(redact(error.message)));
page.on("response", response => {
  const url = new URL(response.url());
  if (url.origin === apiOrigin && url.pathname === "/live" && response.status() === 200) sseConnected = true;
});

async function api<T>(path: string, method = "GET", body?: unknown, timeout = 20_000): Promise<T> {
  const response = await context.request.fetch(apiOrigin + path, {
    method, timeout, maxRedirects: 0,
    headers: { authorization: `Bearer ${bearer}` },
    ...(body === undefined ? {} : { data: body }),
  });
  assert.ok(response.ok(), `${method} ${path}: HTTP ${response.status()}`);
  return await response.json() as T;
}

async function audience() {
  assert.ok(playbackOrigin, "Для проверки аудитории нужна HLS-площадка");
  // No moderator token is sent to the independently served playback fixture.
  const response = await context.request.get(`${playbackOrigin}/api/audience`, { timeout: 5000, maxRedirects: 0 });
  assert.ok(response.ok(), `GET /api/audience: HTTP ${response.status()}`);
  return await response.json() as { active: number; sessions: number; uniqueIPs: number };
}

function cleanup() {
  if (!cleanupPromise) cleanupPromise = (async () => {
    if (!finished && bearer) await api("/control/stop", "POST", undefined, 5000).catch(() => undefined);
    await browser.close();
  })();
  return cleanupPromise;
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
  void cleanup().finally(() => { process.exitCode = 1; });
});

async function until(condition: () => Promise<boolean>, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await page.waitForTimeout(150);
  }
  throw new Error(`Не завершён этап: ${stage}`);
}

try {
  stage = "Вход владельца через форму пульта";
  await page.goto(webOrigin, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.getByRole("heading", { name: "Вход в пульт", exact: true }).waitFor();
  await page.getByLabel("Логин", { exact: true }).fill(credentials.login);
  await page.getByLabel("Пароль", { exact: true }).fill(credentials.password);
  const loginResponse = page.waitForResponse(response => response.url() === apiOrigin + "/auth/login" && response.request().method() === "POST");
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  const login = await loginResponse;
  assert.equal(login.status(), 200, "Владелец должен войти через настоящую форму");
  bearer = (await login.json() as { token: string }).token;
  assert.ok(bearer); secrets.push(bearer);
  await page.getByRole("heading", { name: "Гостевой просмотр", exact: true }).waitFor();
  assert.equal(await page.getByLabel("Количество видеосессий", { exact: true }).inputValue(), "1");
  await page.getByRole("link", { name: "Чат с ИИ", exact: true }).click();
  await page.getByRole("button", { name: "Запуск", exact: true }).waitFor();
  const initial = await api<Control>("/control/state");
  assert.equal(initial.running, false, "Проверка ожидает остановленный менеджер");
  const initialPlayback = await api<Playback>("/playback/state");
  assert.ok(initialPlayback.enabled && !initialPlayback.running && initialPlayback.contexts === 0, "Проверка ожидает настроенный и остановленный пул видеосессий");
  if (playbackOrigin) assert.equal((await audience()).active, 0, "Проверка ожидает пустую HLS-площадку");
  const accounts = await api<{ id: number; status: string }[]>("/data/bots");
  assert.equal(accounts.length, 2, "Для этой проверки нужны только два подготовленных тестовых аккаунта");
  stages.push(stage);

  stage = "Запуск ботов кнопкой пульта и получение запроса почтового кода через SSE";
  await page.getByRole("button", { name: "Запуск", exact: true }).click();
  await page.getByText("Ждут код из почты:", { exact: true }).waitFor({ timeout: 45_000 });
  const pending = await api<Control>("/control/state");
  assert.ok(pending.running && pending.codes.some(item => item.id === mail.id));
  const input = page.getByRole("textbox", { name: "Код из почты для Тест: код из письма", exact: true });
  await input.fill(credentials.testEmailCode);
  await input.press("Enter");
  const dashboard = page.locator("header").filter({ has: page.getByRole("button", { name: "Стоп всё", exact: true }) });
  await until(async () => /Онлайн\s+2\/2/.test(await dashboard.innerText()), 45_000);
  const online = await api<Control>("/control/state");
  assert.equal(online.runtime.online, 2);
  assert.equal(online.runtime.contexts, 2);
  assert.equal(online.codes.length, 0);
  assert.ok(sseConnected, "Браузер пульта должен подключиться к настоящему SSE");
  stages.push(stage);

  stage = "Отправка реплики через авторизованный API и её появление в чате пульта через SSE";
  // The current panel has no direct-send form: use the token obtained by its real login.
  const text = `Проверка настоящего пульта ${Date.now()}`;
  const sent = await api<{ confirmed: boolean }>("/control/say", "POST", { botId: regular.id, text });
  assert.equal(sent.confirmed, true, "Реплика должна появиться в DOM чата тестовой площадки");
  const chat = page.locator("section").filter({ has: page.getByRole("heading", { name: "Чат", exact: true }) });
  await chat.getByText(text, { exact: false }).waitFor();
  stages.push(stage);

  stage = "Два настоящих видеоплеера через основной пульт независимо от чата";
  await page.getByRole("link", { name: "Гостевой просмотр", exact: true }).click();
  const viewers = page.getByRole("region", { name: "Видеосессии", exact: true });
  await viewers.getByLabel("Ссылка для видеосессий", { exact: true }).fill(playbackUrl);
  await viewers.getByLabel("Количество видеосессий", { exact: true }).fill("2");
  await viewers.getByRole("button", { name: "Начать просмотр", exact: true }).click();
  await viewers.getByText("Воспроизводят 2 из 2", { exact: true }).waitFor({ timeout: 45_000 });
  const playing = await api<Playback>("/playback/state");
  assert.equal(playing.target, 2); assert.equal(playing.opened, 2); assert.equal(playing.playing, 2); assert.equal(playing.failed, 0);
  if (playbackOrigin) await until(async () => (await audience()).active === 2);
  assert.equal((await api<Control>("/control/state")).runtime.online, 2);
  await viewers.getByRole("button", { name: "Остановить просмотр", exact: true }).click();
  await viewers.getByText("Видеосессии остановлены", { exact: true }).waitFor();
  const stoppedPlayback = await api<Playback>("/playback/state");
  assert.equal(stoppedPlayback.running, false); assert.equal(stoppedPlayback.opened, 0);
  assert.equal(stoppedPlayback.contexts, 0); assert.equal(stoppedPlayback.browsers, 0);
  if (playbackOrigin) await until(async () => (await audience()).active === 0, 20_000);
  assert.equal((await api<Control>("/control/state")).runtime.online, 2, "Остановка видеосессий сохраняет чат-ботов");
  await viewers.getByRole("button", { name: "Начать просмотр", exact: true }).click();
  await viewers.getByText("Воспроизводят 2 из 2", { exact: true }).waitFor({ timeout: 45_000 });
  if (playbackOrigin) await until(async () => (await audience()).active === 2);
  stages.push(stage);

  stage = "Пауза и продолжение через кнопки пульта";
  await page.getByRole("link", { name: "Чат с ИИ", exact: true }).click();
  await page.getByRole("button", { name: "Пауза", exact: true }).click();
  await page.getByRole("button", { name: "Запуск", exact: true }).waitFor();
  await until(async () => (await api<Control>("/control/state")).paused);
  assert.equal((await api<Control>("/control/state")).runtime.contexts, 2);
  await page.getByRole("button", { name: "Запуск", exact: true }).click();
  await page.getByRole("button", { name: "Пауза", exact: true }).waitFor();
  await until(async () => !(await api<Control>("/control/state")).paused);
  stages.push(stage);

  stage = "Стоп всё через пульт и освобождение браузерных контекстов";
  await page.getByRole("button", { name: "Стоп всё", exact: true }).click();
  await until(async () => {
    const [current, playback] = await Promise.all([api<Control>("/control/state"), api<Playback>("/playback/state")]);
    return !current.running && current.runtime.contexts === 0 && current.runtime.browsers === 0
      && !playback.running && playback.opened === 0 && playback.contexts === 0 && playback.browsers === 0;
  });
  await until(async () => /Онлайн\s+0\/2/.test(await dashboard.innerText()));
  assert.equal((await api<{ counter: { synthetic: number } }>("/viewers/state")).counter.synthetic, 0, "Стоп всё очищает также зрительский пул");
  if (playbackOrigin) await until(async () => (await audience()).active === 0, 20_000);
  assert.deepEqual(pageErrors, [], "В пульте не должно быть необработанных ошибок JavaScript");
  stages.push(stage);
  finished = true;
  await writeFile(join(directory, "ui-check.json"), JSON.stringify({ ok: true, checkedAt: new Date().toISOString(), durationMs: Date.now() - startedAt, stages, sseConnected, javaScriptErrors: pageErrors, playbackSource: playbackOrigin ? "hls-360p" : "lab-webm", hlsAudienceVerified: playbackOrigin !== null, finalContexts: 0, finalPlaybackContexts: 0 }, null, 2), { mode: 0o600 });
  console.log(`UI-проверка пройдена: ${stages.length} этапов, настоящий вход и SSE, два бота, два видеоплеера, почтовый код, подтверждённая реплика, пауза/продолжение/стоп. Ошибок JavaScript: 0.`);
} catch (error) {
  const message = redact(error instanceof Error ? error.message : "Неизвестная ошибка");
  await writeFile(join(directory, "ui-check.json"), JSON.stringify({ ok: false, checkedAt: new Date().toISOString(), durationMs: Date.now() - startedAt, stage, stages, error: message, javaScriptErrors: pageErrors }, null, 2), { mode: 0o600 });
  console.error(`UI-проверка не пройдена (${stage}): ${message}`);
  process.exitCode = 1;
} finally {
  await cleanup();
}
