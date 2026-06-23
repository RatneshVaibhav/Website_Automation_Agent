/**
 * browser.ts — lifecycle + navigation tools.
 *
 * openBrowser / navigateToUrl / scroll / closeBrowser. Each is a thin wrapper
 * around a Playwright call; all error handling and retries live in the loop
 * and registry (§6), so these stay small and single-responsibility.
 */

import { chromium } from "playwright";
import type { BrowserSession } from "./session.js";

/** openBrowser() — launch Chromium, open a context + page at the configured viewport. */
export async function openBrowser(session: BrowserSession): Promise<string> {
  if (session.browser) return "Browser already open.";
  session.browser = await chromium.launch({ headless: session.headless });
  session.context = await session.browser.newContext({ viewport: session.viewport });
  // Shim for running under tsx/esbuild: the bundler rewrites named functions
  // inside page.evaluate() bodies to call a `__name` helper that only exists in
  // Node, not the browser. Define a no-op global so those calls resolve. Harmless
  // under a plain tsc build (which never emits __name).
  await session.context.addInitScript(
    "globalThis.__name = globalThis.__name || function (fn) { return fn; };",
  );
  session.page = await session.context.newPage();
  return `Browser opened (viewport ${session.viewport.width}x${session.viewport.height}, headless=${session.headless}).`;
}

/** navigateToUrl(url) — go to a page and wait for the DOM to be ready. */
export async function navigateToUrl(session: BrowserSession, url: string): Promise<string> {
  const page = session.requirePage();
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  // Give client-rendered (React) forms a moment to mount before we perceive.
  await page.waitForTimeout(800);
  return `Navigated to ${page.url()} (title: "${await page.title()}").`;
}

/**
 * scroll(direction, amount) — wheel the page to reveal off-screen fields,
 * then the next perceive step re-reads the DOM at the new scroll position.
 */
export async function scroll(
  session: BrowserSession,
  direction: "up" | "down",
  amount: number,
): Promise<string> {
  const page = session.requirePage();
  const dy = direction === "down" ? amount : -amount;
  await page.mouse.wheel(0, dy);
  await page.waitForTimeout(300);
  return `Scrolled ${direction} by ${amount}px.`;
}

/** Close everything. Not exposed to the LLM — the loop calls it on shutdown. */
export async function closeBrowser(session: BrowserSession): Promise<void> {
  await session.context?.close().catch(() => {});
  await session.browser?.close().catch(() => {});
  session.page = null;
  session.context = null;
  session.browser = null;
}
