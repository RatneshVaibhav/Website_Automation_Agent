/**
 * loop.ts — the heart of the agent: perceive → reason → act → observe.
 *
 * A reactive (ReAct-style) loop with a hard maxTurns cap. One LLM call and one
 * tool call per turn. Every turn is logged and appended to trace.jsonl so the
 * run can be replayed (§3, §7). All the failure-mode guards from §6 live here.
 */

import type { AppConfig } from "./config.js";
import type { Brain } from "./brain.js";
import { Memory } from "./memory.js";
import type { Logger } from "./observability/logger.js";
import { Tracer } from "./observability/trace.js";
import { BrowserSession } from "./tools/session.js";
import { openBrowser, navigateToUrl, closeBrowser } from "./tools/browser.js";
import {
  takeScreenshot,
  getInteractiveElements,
  renderElements,
  readTextFieldValues,
} from "./tools/perception.js";
import { dispatch } from "./tools/registry.js";
import { SYSTEM_PROMPT, PROMPT_VERSION, taskPrompt } from "./prompts.js";

/** What the agent is asked to do this run. */
export interface AgentTask {
  /** Free-text goal, e.g. "open youtube and search for lofi beats". */
  goal: string;
  /** Optional page to open before the loop. If omitted, the model navigates. */
  startUrl?: string;
  /**
   * Optional success gate: require at least this many non-empty text fields
   * before accepting finish (used by the default form-fill task as an
   * anti-hallucination guard). Undefined ⇒ trust the model's finish.
   */
  minFilledFields?: number;
}

export interface RunResult {
  runId: string;
  success: boolean;
  turns: number;
  reason: string;
  runDir: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runAgent(
  config: AppConfig,
  brain: Brain,
  log: Logger,
  runId: string,
  task: AgentTask,
): Promise<RunResult> {
  const tracer = new Tracer(runId);
  const session = new BrowserSession(config.viewport, config.headless);
  const memory = new Memory(2);

  let success = false;
  let reason = "maxTurns reached without finishing";
  let turn = 0;
  let consecutiveRepeats = 0;

  try {
    // --- Setup: open the browser; navigate only if a start URL was given.
    // For an open-ended task with no start URL, the model navigates itself via
    // the navigateToUrl tool on turn 1.
    log.info(await openBrowser(session));
    if (task.startUrl) log.info(await navigateToUrl(session, task.startUrl));

    // First message = the task. Always kept in full by memory trimming.
    memory.add({ role: "user", text: taskPrompt(task.goal, task.startUrl) });

    for (turn = 1; turn <= config.maxTurns; turn++) {
      // --- PERCEIVE --------------------------------------------------------
      const shotPath = tracer.pathFor(`step_${turn}.png`);
      const screenshot = await takeScreenshot(session, shotPath);
      const elements = await getInteractiveElements(session);
      const elementList = renderElements(elements);
      log.debug(`Perceived ${elements.length} interactive elements`, { turn });

      // Hand the model the fresh observation: element list (text) + screenshot.
      memory.add({
        role: "user",
        text: `Turn ${turn}/${config.maxTurns}. Current page: ${session.page!.url()}\nInteractive elements:\n${elementList}`,
        image: { base64: screenshot.base64, mimeType: screenshot.mimeType },
      });

      // --- REASON ----------------------------------------------------------
      const started = Date.now();
      const decision = await brain.decide(SYSTEM_PROMPT, memory.forPrompt());
      const latencyMs = Date.now() - started;

      // Guard: model returned no tool call. Feed that back so it self-corrects.
      if (!decision.toolCall) {
        log.warn("Model returned no tool call; nudging it to act.", { turn });
        memory.add({ role: "model", text: decision.thought || "(no text)" });
        memory.add({
          role: "tool",
          functionResponse: {
            name: "error",
            response: { error: "You must call exactly one tool this turn. Pick one from the list." },
          },
        });
        tracer.record({
          step: turn,
          thought: decision.thought,
          tool: "(none)",
          args: {},
          result: "no tool call",
          screenshotPath: shotPath,
          latencyMs,
          promptVersion: PROMPT_VERSION,
        });
        await sleep(config.stepDelayMs);
        continue;
      }

      const { name, args } = decision.toolCall;
      log.info(`Turn ${turn}: ${name}(${JSON.stringify(args)})`, {});
      if (decision.thought) log.debug(`thought: ${decision.thought}`, { turn });

      // Guard: no-progress / stuck loop — same call repeated (§6).
      if (name !== "finish" && memory.isRepeatOf(name, args)) {
        consecutiveRepeats++;
        if (consecutiveRepeats >= 2) {
          reason = `Aborted: repeated identical action ${name} ${JSON.stringify(args)} with no progress.`;
          log.error(reason);
          tracer.record({
            step: turn, thought: decision.thought, tool: name, args, result: reason,
            screenshotPath: shotPath, latencyMs, promptVersion: PROMPT_VERSION,
          });
          break;
        }
      } else {
        consecutiveRepeats = 0;
      }

      // Record the model's decision in memory (assistant turn).
      memory.add({ role: "model", text: decision.thought || undefined, functionCall: { name, args } });

      // --- ACT -------------------------------------------------------------
      const result = await dispatch(session, name, args);

      // Task-specific success gate: for the default form task, veto a finish
      // until enough text fields are actually filled (anti-hallucination, §6).
      // Reads ALL fields page-wide so an off-screen filled field still counts.
      if (result.done && task.minFilledFields && task.minFilledFields > 0) {
        const fields = await readTextFieldValues(session);
        const filled = fields.filter((f) => f.value.trim().length > 0);
        if (filled.length < task.minFilledFields) {
          const seen = filled.map((f) => `"${f.name}"=${JSON.stringify(f.value)}`).join(", ") || "none";
          result.ok = false;
          result.done = false;
          result.message =
            `Cannot finish yet: only ${filled.length}/${task.minFilledFields} required text ` +
            `field(s) are filled (${seen}). Fill the remaining field(s) — scroll to a field, ` +
            `click it, then sendKeys — before finishing.`;
        } else {
          result.message += `\nVerified filled fields: ${filled
            .map((f) => `"${f.name}" = ${JSON.stringify(f.value)}`)
            .join("; ")}`;
        }
      }

      log.info(`  -> ${result.ok ? "ok" : "rejected"}: ${result.message}`);

      // --- OBSERVE / REMEMBER ---------------------------------------------
      memory.add({
        role: "tool",
        functionResponse: { name, response: { ok: result.ok, message: result.message } },
      });

      tracer.record({
        step: turn,
        thought: decision.thought,
        tool: name,
        args,
        result: result.message,
        screenshotPath: shotPath,
        latencyMs,
        promptVersion: PROMPT_VERSION,
      });

      if (result.done) {
        success = true;
        reason = result.message;
        break;
      }

      // Small delay between steps to stay under the free-tier rate limit (§2, §6).
      await sleep(config.stepDelayMs);
    }

    // Final screenshot for the record, regardless of outcome.
    const finalShot = tracer.pathFor("final.png");
    await takeScreenshot(session, finalShot).catch(() => {});
  } catch (err) {
    reason = `Fatal error: ${(err as Error).message}`;
    log.error(reason, { stack: (err as Error).stack });
  } finally {
    await closeBrowser(session);
  }

  return { runId, success, turns: turn, reason, runDir: tracer.runDir };
}
