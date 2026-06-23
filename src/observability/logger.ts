/**
 * logger.ts — a tiny structured logger.
 *
 * Every line carries the run id and (when inside the loop) the step id, so the
 * console output and the trace.jsonl tell the same story. Level is gated by
 * LOG_LEVEL: INFO for normal runs, DEBUG for full per-step detail.
 */

type Level = "DEBUG" | "INFO" | "WARN" | "ERROR";

const LEVEL_ORDER: Record<Level, number> = { DEBUG: 10, INFO: 20, WARN: 30, ERROR: 40 };

export class Logger {
  constructor(
    private readonly runId: string,
    private readonly minLevel: Level = "INFO",
  ) {}

  private emit(level: Level, msg: string, extra?: Record<string, unknown>) {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.minLevel]) return;
    const prefix = `[${level}] [run:${this.runId}]`;
    const suffix = extra && Object.keys(extra).length ? " " + JSON.stringify(extra) : "";
    const line = `${prefix} ${msg}${suffix}`;
    if (level === "ERROR") console.error(line);
    else if (level === "WARN") console.warn(line);
    else console.log(line);
  }

  debug(msg: string, extra?: Record<string, unknown>) {
    this.emit("DEBUG", msg, extra);
  }
  info(msg: string, extra?: Record<string, unknown>) {
    this.emit("INFO", msg, extra);
  }
  warn(msg: string, extra?: Record<string, unknown>) {
    this.emit("WARN", msg, extra);
  }
  error(msg: string, extra?: Record<string, unknown>) {
    this.emit("ERROR", msg, extra);
  }
}
