/**
 * tools.test.ts — unit tests for tool dispatch + schema validation (§9).
 *
 * These exercise the registry without a browser or an LLM: they prove that the
 * structured-output contract (Zod validation, unknown-tool handling, graceful
 * error results) behaves as the loop relies on. Run with `npm test`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatch, TOOL_DECLARATIONS, TOOL_NAMES } from "../src/tools/registry.js";
import { BrowserSession } from "../src/tools/session.js";

// A session with no page — handlers that need the browser will throw, and
// dispatch must turn that into a graceful ok:false result, not a crash.
const noBrowser = () => new BrowserSession({ width: 1280, height: 900 }, true);

test("every declared tool is dispatchable and has a name", () => {
  assert.ok(TOOL_DECLARATIONS.length >= 5);
  for (const d of TOOL_DECLARATIONS) assert.ok(d.name && TOOL_NAMES.includes(d.name));
});

test("unknown tool is rejected with the list of valid tools", async () => {
  const r = await dispatch(noBrowser(), "frobnicate", { x: 1 });
  assert.equal(r.ok, false);
  assert.match(r.message, /Unknown tool/);
  assert.match(r.message, /clickOnScreen/);
});

test("clickOnScreen with missing args fails Zod validation (not a crash)", async () => {
  const r = await dispatch(noBrowser(), "clickOnScreen", { x: 100 });
  assert.equal(r.ok, false);
  assert.match(r.message, /Invalid arguments/);
});

test("scroll with an invalid direction is rejected", async () => {
  const r = await dispatch(noBrowser(), "scroll", { direction: "sideways", amount: 100 });
  assert.equal(r.ok, false);
  assert.match(r.message, /Invalid arguments/);
});

test("valid args pass validation, then fail gracefully without a browser", async () => {
  // Args are valid, so we reach the handler; with no open browser it throws and
  // dispatch wraps it as ok:false — proving validation passed AND errors are caught.
  const r = await dispatch(noBrowser(), "clickOnScreen", { x: 100, y: 200 });
  assert.equal(r.ok, false);
  assert.match(r.message, /Browser is not open/);
});

test("coordinate validation rejects out-of-viewport clicks", async () => {
  const s = new BrowserSession({ width: 1280, height: 900 }, true);
  // Fake a page so we get past requirePage() to the viewport check.
  (s as any).page = { mouse: { click: async () => {} }, waitForTimeout: async () => {} };
  const r = await dispatch(s, "clickOnScreen", { x: 5000, y: 5000 });
  assert.equal(r.ok, false);
  assert.match(r.message, /outside the viewport/);
});

test("finish is generic and signals done (task-specific gating lives in the loop)", async () => {
  const s = new BrowserSession({ width: 1280, height: 900 }, true);
  const r = await dispatch(s, "finish", { summary: "all done" });
  assert.equal(r.ok, true);
  assert.equal(r.done, true);
  assert.match(r.message, /all done/);
});

test("navigateToUrl is exposed and validates its URL argument", async () => {
  assert.ok(TOOL_NAMES.includes("navigateToUrl"));
  const bad = await dispatch(noBrowser(), "navigateToUrl", { url: "not-a-url" });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /Invalid arguments/);
});
