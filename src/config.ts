/**
 * config.ts — central, validated configuration.
 *
 * Every tunable lives here and is read once from the environment (`.env`).
 * Nothing about the *target page* is configured here beyond its URL — the
 * agent must discover the page's fields at runtime (the core design constraint).
 */

import "dotenv/config";

/** Read an env var with a fallback, trimming whitespace. */
function str(name: string, fallback?: string): string {
  const v = process.env[name]?.trim();
  if (v === undefined || v === "") {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return v;
}

/** Read a numeric env var with a fallback. */
function num(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (Number.isNaN(n)) throw new Error(`Env var ${name} must be a number, got "${raw}"`);
  return n;
}

/** Read a boolean env var ("true"/"false") with a fallback. */
function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return fallback;
  return raw === "true" || raw === "1" || raw === "yes";
}

export interface AppConfig {
  provider: string;
  geminiApiKey: string;
  geminiModel: string;
  groqApiKey: string;
  groqModel: string;
  targetUrl: string;
  /** Optional task goal from the env (the ".env" workflow). CLI arg overrides it. */
  task?: string;
  maxTurns: number;
  headless: boolean;
  stepDelayMs: number;
  viewport: { width: number; height: number };
  logLevel: "DEBUG" | "INFO" | "WARN" | "ERROR";
}

/**
 * Build the config object. The API key is only required when the provider is
 * gemini (so tooling/tests that don't call the LLM can still load config).
 */
export function loadConfig(): AppConfig {
  const provider = str("LLM_PROVIDER", "gemini").toLowerCase();
  const logLevel = str("LOG_LEVEL", "INFO").toUpperCase() as AppConfig["logLevel"];

  // Only the active provider's API key is required; the other can be empty so
  // tooling/tests that don't call that provider still load config.
  return {
    provider,
    geminiApiKey: provider === "gemini" ? str("GEMINI_API_KEY") : str("GEMINI_API_KEY", ""),
    geminiModel: str("GEMINI_MODEL", "gemini-2.5-flash"),
    groqApiKey: provider === "groq" ? str("GROQ_API_KEY") : str("GROQ_API_KEY", ""),
    groqModel: str("GROQ_MODEL", "llama-3.3-70b-versatile"),
    targetUrl: str("TARGET_URL", "https://ui.shadcn.com/docs/forms/react-hook-form"),
    task: process.env.TASK?.trim() || undefined,
    maxTurns: num("MAX_TURNS", 15),
    headless: bool("HEADLESS", false),
    stepDelayMs: num("STEP_DELAY_MS", 13000),
    viewport: {
      width: num("VIEWPORT_WIDTH", 1280),
      height: num("VIEWPORT_HEIGHT", 1024),
    },
    logLevel: ["DEBUG", "INFO", "WARN", "ERROR"].includes(logLevel) ? logLevel : "INFO",
  };
}
