import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import { chromium, type Page } from "playwright-core";
import { demoMedia } from "../src/lab/media.js";
import { acceptPlaybackCookies } from "../src/lib/playback-cookies.js";
import { PlaybackViewerPool } from "../src/lib/playback-viewers.js";

const accept = '<button id="consent">Accept</button>';
const banner = (buttons = accept) =>
  `<div role="dialog" aria-label="Cookie consent">We use cookies. ${buttons}</div>`;

test("guest cookie consent on local pages", { timeout: 45_000 }, async t => {
  const executablePath = process.env.CHROMIUM_PATH || undefined;
  const browser = await chromium.launch({ executablePath, args: ["--disable-background-networking"] }).catch(error => {
    if (process.env.REQUIRE_BROWSER_TESTS === "1" || executablePath || !/executable doesn't exist/i.test(String(error))) throw error;
  });
  if (!browser) return t.skip("Install the Playwright headless shell or set CHROMIUM_PATH");
  t.after(() => browser.close());

  const app = Fastify();
  app.get("/", async (_req, reply) => reply.type("text/html").send("<!doctype html><body></body>"));
  app.get("/watch", async (_req, reply) => reply.type("text/html").send(`
    <!doctype html><body><div id="notice" hidden>${banner()}</div>
    <script>
      document.querySelector("#consent").onclick = () => {
        document.querySelector("#notice").remove();
        document.body.insertAdjacentHTML("beforeend", '<video muted loop src="/clip.webm"></video>');
      };
    </script>`));
  app.get("/clip.webm", async (_req, reply) => reply.type("video/webm").send(demoMedia));
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const allowed = new Set([origin]);

  const fixture = async (t: TestContext, markup: string) => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.addInitScript(`
      window.__name = value => value;
      window.clicks = [];
      document.addEventListener("click", event => {
        top.clicks.push(event.target.closest("button")?.id || "unexpected");
      }, true);
    `);
    await page.goto(origin);
    await page.evaluate(html => { document.body.innerHTML = html; }, markup);
    return page;
  };
  const clicks = (page: Page) => page.evaluate("window.clicks");

  await t.test("only the exact case-insensitive Accept in the cookie dialog is clicked once", async t => {
    const page = await fixture(t, '<button>Accept</button>' + banner(
      '<button>Accept all</button><button id="consent"><span>aCcEpT</span></button>'));
    assert.equal(await acceptPlaybackCookies(page, allowed, t.signal, 2_000), true);
    assert.deepEqual(await clicks(page), ["consent"]);
  });

  await t.test("a cookie dialog can appear after the initial check", async t => {
    const page = await fixture(t, "");
    const pending = acceptPlaybackCookies(page, allowed, t.signal, 2_000);
    await delay(150);
    await page.evaluate(html => { document.body.innerHTML = html; }, banner());
    assert.equal(await pending, true);
    assert.deepEqual(await clicks(page), ["consent"]);
  });

  await t.test("a fixed cookie banner can use plain HTML", async t => {
    const page = await fixture(t, `<div style="position:fixed;bottom:0">We use cookies. ${accept}</div>`);
    assert.equal(await acceptPlaybackCookies(page, allowed, t.signal, 2_000), true);
    assert.deepEqual(await clicks(page), ["consent"]);
  });

  await t.test("an inline notice can use a plain button", async t => {
    const page = await fixture(t, `<section><p>This website uses cookies.</p><div>${accept}</div></section>`);
    assert.equal(await acceptPlaybackCookies(page, allowed, t.signal, 2_000), true);
    assert.deepEqual(await clicks(page), ["consent"]);
  });

  for (const [name, markup] of Object.entries({
    "unrelated Accept": `<p>Cookie policy</p>${accept}`,
    "Accept next to a separate cookie dialog": `<div>${banner("<button>Accept all</button>")}${accept}</div>`,
    "age check mentioning cookies": banner(`Are you 18 or older? ${accept}`),
    "extended label": banner("<button>Accept all</button>"),
    "translated label": banner("<button>Принять</button>"),
    "nested terms dialog": banner(`<div role="dialog" aria-label="Terms of service">${accept}</div>`),
    "combined cookie and terms consent": banner(`Agree to our terms of service. ${accept}`),
    "age dialog": `<div role="dialog" aria-label="Age verification">Are you 18 or older? ${accept}</div>`,
    "implicit login form submission": `<form onsubmit="return false"><input type="password">${banner()}</form>`,
    "disabled button": banner("<button disabled>Accept</button>"),
    "hidden button": banner("<button hidden>Accept</button>"),
    "ambiguous buttons": banner(accept + "<button>Accept</button>"),
    "child frame": `<iframe srcdoc='${banner()}'></iframe>`,
  })) {
    await t.test(`skips ${name}`, async t => {
      const page = await fixture(t, markup);
      assert.equal(await acceptPlaybackCookies(page, allowed, t.signal, 350), false);
      assert.deepEqual(await clicks(page), []);
    });
  }

  await t.test("a different port is outside the allowed origin", async t => {
    const page = await fixture(t, banner());
    assert.equal(await acceptPlaybackCookies(page, new Set(["http://127.0.0.1"]), t.signal, 350), false);
    assert.deepEqual(await clicks(page), []);
  });

  await t.test("aborting while waiting prevents a later click", async t => {
    const page = await fixture(t, "");
    const controller = new AbortController();
    const pending = acceptPlaybackCookies(page, allowed, controller.signal, 2_000);
    await delay(100);
    controller.abort();
    await page.evaluate(html => { document.body.innerHTML = html; }, banner());
    assert.equal(await pending, false);
    await delay(300);
    assert.deepEqual(await clicks(page), []);
  });

  await t.test("an opted-in guest refreshes its screenshot and plays the video created by Accept", async t => {
    const pages: Page[] = [];
    const pool = new PlaybackViewerPool({
      allowedOrigins: [origin], cookieConsent: true, screenshots: true, sampleIntervalMs: 300, navigationTimeoutMs: 5_000,
      launch: async () => browser,
      beforeNavigate: async context => { context.once("page", page => pages.push(page)); },
    });
    t.after(() => pool.close());
    pool.start({ url: `${origin}/watch`, count: 1 });
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline && !pool.screenshotState().items.length && !pool.state().failed) await delay(50);
    const [initial] = pool.screenshotState().items;
    assert.ok(initial, JSON.stringify(pool.state().errors));
    const page = pages[0];
    await page.locator("#notice").evaluate(node => node.removeAttribute("hidden"));
    const refreshed = () => pool.screenshotState().items[0]?.capturedAt !== initial.capturedAt;
    while (Date.now() < deadline && (!pool.state().playing || !refreshed()) && !pool.state().failed) await delay(150);
    assert.equal(pool.state().playing, 1, JSON.stringify(pool.state().errors));
    assert.ok(pool.state().framesDecoded > 0);
    assert.equal(await page.locator("#notice").count(), 0);
    assert.equal(await page.locator("video").count(), 1);
    assert.equal(pool.screenshotState().items[0].kind, "entry");
    assert.ok(refreshed());
  });
});
