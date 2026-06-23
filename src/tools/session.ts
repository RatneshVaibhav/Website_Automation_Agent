/**
 * session.ts — the live browser state shared by every tool.
 *
 * Playwright is the agent's "hands". The LLM never touches Playwright directly;
 * it calls tools, and the tools operate on this single session. Keeping the
 * browser/context/page here (rather than in a tool file) avoids circular
 * imports between perception/interaction/browser modules.
 */

import type { Browser, BrowserContext, Page } from "playwright";

/** One bounding-box element discovered on the page (set-of-marks entry). */
export interface InteractiveElement {
  index: number; // the [n] tag the LLM refers to
  role: string; // textbox | button | link | combobox ...
  name: string; // accessible name / label / placeholder
  tag: string; // input | textarea | button ...
  x: number; // viewport center X (real DOM coordinate)
  y: number; // viewport center Y
  value?: string; // current value, when the element holds text
}

export class BrowserSession {
  browser: Browser | null = null;
  context: BrowserContext | null = null;
  page: Page | null = null;

  /** Snapshot of the elements from the most recent getInteractiveElements(). */
  lastElements: InteractiveElement[] = [];

  constructor(
    readonly viewport: { width: number; height: number },
    readonly headless: boolean,
  ) {}

  /** Guard that throws a clear error if a tool runs before openBrowser(). */
  requirePage(): Page {
    if (!this.page) {
      throw new Error("Browser is not open. Call openBrowser before any other tool.");
    }
    return this.page;
  }

  /** True when (x, y) sits inside the current viewport. */
  inViewport(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x <= this.viewport.width && y <= this.viewport.height;
  }
}
