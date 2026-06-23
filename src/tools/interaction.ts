/**
 * interaction.ts — how the agent ACTS on the page.
 *
 * clickOnScreen / doubleClick / sendKeys. Coordinates always come from the
 * set-of-marks list (real DOM centers), and we validate them against the
 * viewport before acting so the model can never click off-screen (§6).
 *
 * Focus is the subtle part: click happens on one turn, typing on the next.
 * So the click tools REPORT what they focused (feedback for the model + trace),
 * and sendKeys REFUSES to type when nothing editable is focused — otherwise
 * stray keystrokes (e.g. Space) scroll the page and the run derails (§6).
 */

import type { Page } from "playwright";
import type { BrowserSession } from "./session.js";

/** A short description of whatever element currently has focus. */
interface FocusInfo {
  editable: boolean; // can it receive typed text?
  tag: string; // input | textarea | body ...
  type: string | null; // input type, when relevant
  label: string; // accessible-ish name, for the log/trace
}

/** Read document.activeElement and decide whether it can be typed into. */
async function focusInfo(page: Page): Promise<FocusInfo> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el) return { editable: false, tag: "(none)", type: null, label: "" };
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute("type");
    const editable =
      tag === "textarea" ||
      (el as HTMLElement).isContentEditable === true ||
      (tag === "input" &&
        !["button", "submit", "reset", "checkbox", "radio", "range", "file", "hidden"].includes(
          (type ?? "text").toLowerCase(),
        ));
    const label =
      el.getAttribute("aria-label") ??
      el.getAttribute("placeholder") ??
      el.getAttribute("name") ??
      (el.textContent ?? "").trim().slice(0, 40);
    return { editable, tag, type, label };
  });
}

function assertInViewport(session: BrowserSession, x: number, y: number): void {
  if (!session.inViewport(x, y)) {
    throw new Error(
      `Coordinate (${x}, ${y}) is outside the viewport ` +
        `(${session.viewport.width}x${session.viewport.height}). Re-pick from the element list.`,
    );
  }
}

/** clickOnScreen(x, y) — click at a viewport coordinate. Required signature. */
export async function clickOnScreen(session: BrowserSession, x: number, y: number): Promise<string> {
  const page = session.requirePage();
  assertInViewport(session, x, y);
  await page.mouse.click(x, y);
  await page.waitForTimeout(150);
  const f = await focusInfo(page);
  return `Clicked at (${x}, ${y}). Focused element: <${f.tag}>${f.label ? ` "${f.label}"` : ""}${
    f.editable ? " (editable — ready for sendKeys)" : " (NOT editable)"
  }.`;
}

/**
 * doubleClick(x, y) — double-click, typically to focus a field and select its
 * existing text so the next sendKeys overwrites rather than appends.
 */
export async function doubleClick(session: BrowserSession, x: number, y: number): Promise<string> {
  const page = session.requirePage();
  assertInViewport(session, x, y);
  await page.mouse.dblclick(x, y);
  await page.waitForTimeout(150);
  const f = await focusInfo(page);
  return `Double-clicked at (${x}, ${y}). Focused element: <${f.tag}>${f.label ? ` "${f.label}"` : ""}${
    f.editable ? " (editable — existing text selected)" : " (NOT editable)"
  }.`;
}

/**
 * sendKeys(text) — type into the focused element. Supports a couple of special
 * tokens so the model can submit / move between fields:
 *   "{Enter}" -> press Enter   "{Tab}" -> press Tab
 *
 * Guard: if nothing editable is focused, we DON'T type. Typing into an
 * unfocused page sends keystrokes like Space to the document, which scrolls the
 * page and derails the run. Instead we return an error so the model re-clicks
 * the field first (§6).
 */
export async function sendKeys(session: BrowserSession, text: string): Promise<string> {
  const page = session.requirePage();

  if (text === "{Enter}") {
    await page.keyboard.press("Enter");
    return "Pressed Enter.";
  }
  if (text === "{Tab}") {
    await page.keyboard.press("Tab");
    return "Pressed Tab.";
  }

  const f = await focusInfo(page);
  if (!f.editable) {
    throw new Error(
      `No editable field is focused (active element is <${f.tag}>). Click or double-click the ` +
        `target field's coordinates first, then sendKeys.`,
    );
  }

  await page.keyboard.type(text, { delay: 20 });
  return `Typed ${text.length} characters into <${f.tag}>${f.label ? ` "${f.label}"` : ""}: "${text}".`;
}
