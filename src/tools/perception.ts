/**
 * perception.ts — how the agent SEES the page (the "intelligence", §3).
 *
 * Two tools:
 *   takeScreenshot()         — a downscaled PNG/JPEG for the model's vision.
 *   getInteractiveElements() — the hybrid "set-of-marks" list: we ask the live
 *                              DOM for genuinely interactive elements, compute
 *                              each one's on-screen center, and hand the model a
 *                              numbered list. The model then clicks using the
 *                              REAL coordinates from the DOM rather than pixels
 *                              it guessed from the image — robust, not brittle.
 */

import sharp from "sharp";
import type { BrowserSession, InteractiveElement } from "./session.js";

/** Largest dimension (px) of the image we send to the model — keeps vision tokens down. */
const MAX_IMAGE_EDGE = 1024;

export interface Screenshot {
  path: string; // where the full-res PNG was saved
  base64: string; // downscaled JPEG, base64 — what we send to the LLM
  mimeType: "image/jpeg";
}

/**
 * takeScreenshot() — capture the viewport, save the full-res PNG to the run
 * dir for the trace, and return a downscaled JPEG (base64) for the model.
 */
export async function takeScreenshot(
  session: BrowserSession,
  savePath: string,
): Promise<Screenshot> {
  const page = session.requirePage();
  const pngBuffer = await page.screenshot({ type: "png" });

  // Persist full resolution for human replay / failure analysis.
  await sharp(pngBuffer).toFile(savePath);

  // Downscale + re-encode as JPEG for the model (token economics, §8).
  const small = await sharp(pngBuffer)
    .resize({ width: MAX_IMAGE_EDGE, height: MAX_IMAGE_EDGE, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 70 })
    .toBuffer();

  return { path: savePath, base64: small.toString("base64"), mimeType: "image/jpeg" };
}

/**
 * getInteractiveElements() — query the live DOM for interactive elements and
 * return them as a numbered list with viewport-relative center coordinates.
 *
 * The selection runs inside the page (page.evaluate). We keep only elements
 * that are visible and inside the viewport so every coordinate we hand the
 * model is actually clickable.
 */
export async function getInteractiveElements(session: BrowserSession): Promise<InteractiveElement[]> {
  const page = session.requirePage();

  const elements: InteractiveElement[] = await page.evaluate(() => {
    // Selectors for "genuinely interactive" things (inputs, buttons, roles...).
    const SELECTOR = [
      "input:not([type=hidden])",
      "textarea",
      "select",
      "button",
      "a[href]",
      "[role=textbox]",
      "[role=button]",
      "[role=combobox]",
      "[role=checkbox]",
      "[role=switch]",
      "[contenteditable=true]",
      "[onclick]",
    ].join(",");

    const nodes = Array.from(document.querySelectorAll<HTMLElement>(SELECTOR));
    const out: Array<Omit<InteractiveElement, "index">> = [];

    const isVisible = (el: HTMLElement, r: DOMRect): boolean => {
      if (r.width < 2 || r.height < 2) return false;
      const style = window.getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0")
        return false;
      // Must intersect the viewport (so its center is clickable).
      return r.bottom > 0 && r.right > 0 && r.top < window.innerHeight && r.left < window.innerWidth;
    };

    // Best-effort accessible name: label, aria-label, placeholder, or text.
    const accessibleName = (el: HTMLElement): string => {
      const aria = el.getAttribute("aria-label");
      if (aria) return aria.trim();
      const labelledby = el.getAttribute("aria-labelledby");
      if (labelledby) {
        const ref = document.getElementById(labelledby);
        if (ref?.textContent) return ref.textContent.trim();
      }
      if (el.id) {
        const lab = document.querySelector(`label[for="${el.id}"]`);
        if (lab?.textContent) return lab.textContent.trim();
      }
      const placeholder = el.getAttribute("placeholder");
      if (placeholder) return placeholder.trim();
      const name = el.getAttribute("name");
      if (name) return name.trim();
      const text = (el.textContent ?? "").trim().replace(/\s+/g, " ");
      return text.slice(0, 60);
    };

    const roleOf = (el: HTMLElement): string => {
      const explicit = el.getAttribute("role");
      if (explicit) return explicit;
      const tag = el.tagName.toLowerCase();
      if (tag === "textarea") return "textbox";
      if (tag === "a") return "link";
      if (tag === "select") return "combobox";
      if (tag === "button") return "button";
      if (tag === "input") {
        const type = (el.getAttribute("type") ?? "text").toLowerCase();
        if (["button", "submit", "reset"].includes(type)) return "button";
        if (type === "checkbox") return "checkbox";
        if (type === "radio") return "radio";
        return "textbox";
      }
      return "generic";
    };

    for (const el of nodes) {
      const r = el.getBoundingClientRect();
      if (!isVisible(el, r)) continue;
      const value =
        el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
          ? el.value
          : undefined;
      out.push({
        role: roleOf(el),
        name: accessibleName(el),
        tag: el.tagName.toLowerCase(),
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        value,
      });
    }
    return out as InteractiveElement[];
  });

  // Number them after returning from the page context.
  const indexed = elements.map((e, i) => ({ ...e, index: i }));
  session.lastElements = indexed;
  return indexed;
}

/**
 * readTextFieldValues() — every text input / textarea / contenteditable on the
 * page with its current value, REGARDLESS of whether it is scrolled into view.
 *
 * Used by finish() to verify the form is actually filled: a filled field that
 * has scrolled off-screen must still count, so this must NOT filter by viewport
 * (unlike getInteractiveElements, which only lists clickable, on-screen things).
 */
export async function readTextFieldValues(
  session: BrowserSession,
): Promise<Array<{ name: string; value: string }>> {
  const page = session.requirePage();
  return page.evaluate(() => {
    const out: Array<{ name: string; value: string }> = [];
    const named = (el: HTMLElement, fallback: string): string =>
      el.getAttribute("aria-label") ??
      el.getAttribute("placeholder") ??
      el.getAttribute("name") ??
      fallback;

    document.querySelectorAll("textarea").forEach((el) =>
      out.push({ name: named(el, "textarea"), value: el.value }),
    );
    document
      .querySelectorAll<HTMLInputElement>("input:not([type=hidden])")
      .forEach((el) => {
        const type = (el.getAttribute("type") ?? "text").toLowerCase();
        if (["button", "submit", "reset", "checkbox", "radio", "file"].includes(type)) return;
        out.push({ name: named(el, "input"), value: el.value });
      });
    document
      .querySelectorAll<HTMLElement>("[contenteditable=true]")
      .forEach((el) => out.push({ name: named(el, "editable"), value: (el.textContent ?? "").trim() }));
    return out;
  });
}

/** Render the element list as the compact text block we put in the prompt. */
export function renderElements(elements: InteractiveElement[]): string {
  if (elements.length === 0) return "(no interactive elements detected)";
  return elements
    .map((e) => {
      const val = e.value ? `  value="${e.value}"` : "";
      return `[${e.index}] ${e.role} "${e.name}" @ (${e.x}, ${e.y})${val}`;
    })
    .join("\n");
}
