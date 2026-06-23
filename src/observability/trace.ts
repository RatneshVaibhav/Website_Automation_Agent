/**
 * trace.ts — the agent's execution "thread" on disk.
 *
 * Each turn appends one JSON line to runs/<runId>/trace.jsonl. Open that file
 * alongside the step screenshots to replay exactly what the agent saw and
 * decided — this is the substrate for debugging and failure analysis (§7).
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export interface StepRecord {
  step: number;
  thought: string;
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
  screenshotPath: string | null;
  latencyMs: number;
  promptVersion: string;
}

export class Tracer {
  readonly runDir: string;
  private readonly traceFile: string;

  constructor(runId: string, runsRoot = "runs") {
    this.runDir = join(runsRoot, runId);
    this.traceFile = join(this.runDir, "trace.jsonl");
    mkdirSync(this.runDir, { recursive: true });
  }

  /** Append a single step record as one JSON line. */
  record(rec: StepRecord): void {
    appendFileSync(this.traceFile, JSON.stringify(rec) + "\n", "utf8");
  }

  /** Absolute-ish path inside the run dir for a per-step artifact. */
  pathFor(filename: string): string {
    return join(this.runDir, filename);
  }
}
