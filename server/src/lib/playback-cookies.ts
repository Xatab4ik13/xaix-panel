import { setTimeout as delay } from "node:timers/promises";
import type { Page } from "playwright-core";

export const COOKIE_CONSENT_VERSION = "xaix-cookie-consent-v1";

// Runs in the main document. Keep the banner text inside the browser.
function inCookieNotice(button: Element, origin: string) {
  if (location.origin !== origin || !button.isConnected ||
      !button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
  const label = button instanceof HTMLInputElement ? button.value : (button as HTMLElement).innerText;
  if (!/^accept$/i.test(label?.trim()) || button.matches(':disabled, [aria-disabled="true"]') ||
      button.closest('a[href]:not([href="#"]), [inert], [contenteditable="true"]')) return false;
  if ((button instanceof HTMLButtonElement || button instanceof HTMLInputElement) &&
      button.form && button.type === "submit") return false;

  const cookie = /\bcookies?\b|куки/iu;
  const cookieCopy = /\b(?:uses?|using|allow) cookies\b|cookie (?:notice|consent|preferences)|использу(?:ем|ет|ют) (?:файлы )?(?:cookie|куки)/iu;
  const otherPrompt = /\b(?:terms|sign in|log in|subscribe|purchase|checkout|verify your age|age verification|over 18|18 (?:years|or older)|captcha)\b|18\+|условия использования|пользовательское соглашение|подтвердите возраст|войти в аккаунт/iu;
  // Do not infer consent from unrelated mentions in a page, footer, or outer dialog.
  let node = button;
  for (let depth = 0; depth < 7; depth++) {
    const root = node.getRootNode();
    const parent = node.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    if (!(parent instanceof HTMLElement) ||
        parent.matches("html, body, main, article, nav, [role=main], #app, #root, #__next")) break;
    node = parent;
    const marker = [parent.id, parent.className, parent.getAttribute("data-testid")].join(" ");
    const named = /cookie|onetrust-banner/i.test(marker);
    const dialog = parent.matches('dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]');
    const text = ((parent.getAttribute("aria-label") ?? "") + " " + parent.innerText).replace(/\s+/g, " ");
    if (text.length > 4000 || otherPrompt.test(text) ||
        parent.querySelector('input[type="password"], input[type="email"], input[autocomplete^="cc-"]')) break;
    if (cookie.test(text)) {
      if (parent.querySelector('main, article, nav, video, dialog, [role="dialog"], [role="alertdialog"]')) break;
      if (named || dialog || parent.matches('[role="alert"], [role="region"]') ||
          ["fixed", "sticky"].includes(getComputedStyle(parent).position)) return true;
      // For plain inline notices, never associate another widget's button with the copy.
      if (cookieCopy.test(text) && parent.querySelectorAll('button, [role="button"], input').length === 1) return true;
    }
    if (dialog) break;
  }
  return false;
}

/** One ordinary click, including banners rendered after the player starts. */
export async function acceptPlaybackCookies(
  page: Page, allowed: ReadonlySet<string>, signal: AbortSignal, timeoutMs = 30_000,
): Promise<boolean> {
  try {
    const { origin, protocol } = new URL(page.url());
    if (!allowed.has(origin) || !["https:", "http:"].includes(protocol)) return false;
    const active = () => !signal.aborted && !page.isClosed() && allowed.has(origin) && new URL(page.url()).origin === origin;
    const buttons = page.getByRole("button", { name: /^accept$/i, disabled: false });
    const end = Date.now() + timeoutMs;
    let interval = 200;
    while (active() && Date.now() < end) {
      // Retain the checked node so a re-render cannot redirect the click to a different Accept.
      const handles = await buttons.elementHandles();
      try {
        let target: typeof handles[number] | undefined;
        for (const handle of handles) {
          if (!await handle.evaluate(inCookieNotice, origin)) continue;
          if (target) return false;
          target = handle;
        }
        if (target && active() && Date.now() < end) {
          await target.click({ timeout: Math.max(1, Math.min(end - Date.now(), 1500)), noWaitAfter: true });
          return true;
        }
      } finally {
        await Promise.all(handles.map(handle => handle.dispose().catch(() => undefined)));
      }
      await delay(Math.min(interval, end - Date.now()), undefined, { signal, ref: false });
      interval = Math.min(interval * 2, 1200);
    }
  } catch {
    // Closing the page, cancelling playback or missing a notice is not a video failure.
  }
  return false;
}
