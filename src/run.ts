/**
 * run.ts — CLI entry point.
 *
 * Two ways to tell the agent what to do (CLI wins over .env):
 *
 *   # Default — fill Name + Description on the shadcn form page:
 *   npm start
 *
 *   # Any task, the agent navigates itself:
 *   npm start -- "open youtube and search for lofi beats"
 *
 *   # Any task with an explicit starting page:
 *   npm start -- --url https://youtube.com "search for lofi beats"
 *
 *   # Or set TASK / TARGET_URL in .env and just run `npm start`.
 *
 * Loads config, builds the brain + logger, runs the agent, prints a report,
 * and points at the on-disk trace.
 */

import { loadConfig } from "./config.js";
import { createBrain } from "./brain.js";
import { Logger } from "./observability/logger.js";
import { runAgent, type AgentTask } from "./loop.js";
import { DEFAULT_TASK } from "./prompts.js";

/** A short, sortable, filesystem-safe run id (timestamp + random suffix). */
function makeRunId(): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = Math.random().toString(36).slice(2, 6);
  return `${ts}_${rand}`;
}

/** Parse argv into a free-text goal and an optional --url flag. */
function parseArgs(argv: string[]): { goal?: string; url?: string } {
  const positional: string[] = [];
  let url: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--url" || a === "-u") {
      url = argv[++i];
    } else if (a.startsWith("--url=")) {
      url = a.slice("--url=".length);
    } else {
      positional.push(a);
    }
  }
  const goal = positional.join(" ").trim();
  return { goal: goal || undefined, url };
}

/**
 * Decide what the agent should do, from CLI args then .env then the default.
 * The Name+Description field-fill guard only applies to the built-in default.
 */
function resolveTask(config: ReturnType<typeof loadConfig>, argv: string[]): AgentTask {
  const { goal: cliGoal, url: cliUrl } = parseArgs(argv);

  if (cliGoal) {
    // Custom task from the CLI: navigate to --url if given, else the model does it.
    return { goal: cliGoal, startUrl: cliUrl };
  }
  if (config.task) {
    // Custom task from .env: pair it with TARGET_URL as the starting page.
    return { goal: config.task, startUrl: cliUrl ?? config.targetUrl };
  }
  // Built-in default: the assignment's form fill, with the 2-field success gate.
  return { goal: DEFAULT_TASK, startUrl: cliUrl ?? config.targetUrl, minFilledFields: 2 };
}

async function main() {
  const config = loadConfig();
  const task = resolveTask(config, process.argv.slice(2));
  const runId = makeRunId();
  const log = new Logger(runId, config.logLevel);

  log.info("Starting Website Automation Agent", {
    provider: config.provider,
    model: config.geminiModel,
    task: task.goal,
    startUrl: task.startUrl ?? "(agent will navigate)",
    maxTurns: config.maxTurns,
    headless: config.headless,
  });

  const brain = createBrain(config, log);
  const result = await runAgent(config, brain, log, runId, task);

  // --- Report --------------------------------------------------------------
  console.log("\n========== RUN REPORT ==========");
  console.log(`run id      : ${result.runId}`);
  console.log(`task        : ${task.goal}`);
  console.log(`status      : ${result.success ? "SUCCESS ✅" : "INCOMPLETE ❌"}`);
  console.log(`turns used  : ${result.turns}`);
  console.log(`reason      : ${result.reason}`);
  console.log(`trace + shots: ${result.runDir}/  (trace.jsonl, step_*.png, final.png)`);
  console.log("================================\n");

  process.exit(result.success ? 0 : 1);
}

main().catch((err) => {
  console.error("[FATAL]", err);
  process.exit(1);
});
