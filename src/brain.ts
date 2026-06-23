/**
 * brain.ts — the LLM client wrapper (the agent's reasoning).
 *
 * One small interface, Brain.decide(), so the loop never sees a provider. It
 * sends the system prompt + message history + tool declarations and returns the
 * model's chosen single tool call plus its chain-of-thought text. Provider is
 * chosen from config. Two are implemented:
 *   • gemini — vision + function calling (Google Gemini).
 *   • groq   — fast, high-free-limit text + function calling (Llama 3.3 70B).
 * Swapping or adding a provider is a one-file change. Transient errors (HTTP
 * 429 / 5xx / network) are retried here with backoff that honors any server
 * retry hint (§6).
 */

import { GoogleGenAI, type Content, type Part } from "@google/genai";
import type { AppConfig } from "./config.js";
import type { AgentMessage } from "./memory.js";
import { TOOL_DECLARATIONS } from "./tools/registry.js";
import type { Logger } from "./observability/logger.js";

export interface BrainDecision {
  thought: string; // the model's CoT text (may be empty)
  toolCall: { name: string; args: Record<string, unknown> } | null;
}

export interface Brain {
  decide(systemPrompt: string, messages: AgentMessage[]): Promise<BrainDecision>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- shared retry policy ----------------------------------------------------

/** True for transient errors worth retrying (rate limit / 5xx / network). */
function isRetryable(err: any): boolean {
  const status = err?.status ?? err?.code;
  const msg = String(err?.message ?? err).toLowerCase();
  return (
    status === 429 ||
    status === 503 ||
    status === 500 ||
    msg.includes("429") ||
    msg.includes("rate") ||
    msg.includes("quota") ||
    msg.includes("overloaded") ||
    msg.includes("unavailable") ||
    msg.includes("fetch failed")
  );
}

/**
 * Rate-limit errors often include exactly how long to wait, e.g. Gemini's
 * `"retryDelay":"33s"` or Groq's `Please try again in 7.5s`. Honor that — our
 * own exponential cap (8s) is too short for a per-minute window. Returns ms, or
 * null if no hint is present.
 */
function serverRetryMs(err: any): number | null {
  const msg = String(err?.message ?? err);
  const m =
    msg.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/) ??
    msg.match(/(?:retry in|try again in)\s+(\d+(?:\.\d+)?)s/i);
  if (!m) return null;
  return Math.ceil(parseFloat(m[1]) * 1000) + 500; // small buffer past the window
}

/**
 * Retry transient failures. For rate limits we honor the server's own retry
 * hint when present (a free tier's window can be tens of seconds — longer than
 * a naive exponential cap). Otherwise: exponential + jitter.
 */
async function withBackoff<T>(fn: () => Promise<T>, log: Logger): Promise<T> {
  const maxAttempts = 6;
  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt++;
      if (attempt >= maxAttempts || !isRetryable(err)) throw err;
      const expo = Math.min(8000, 1000 * 2 ** (attempt - 1));
      const jitter = Math.floor(expo * 0.25 * (attempt % 3) * 0.5);
      const wait = Math.max(serverRetryMs(err) ?? 0, expo + jitter);
      log.warn(`LLM call failed (attempt ${attempt}/${maxAttempts}), retrying in ${wait}ms`, {
        error: String((err as Error).message ?? err).slice(0, 160),
      });
      await sleep(wait);
    }
  }
}

// --- Gemini -----------------------------------------------------------------

/** Map our provider-neutral messages onto Gemini's Content[] wire format. */
function toGeminiContents(messages: AgentMessage[]): Content[] {
  return messages.map((m): Content => {
    const parts: Part[] = [];
    if (m.text) parts.push({ text: m.text });
    if (m.image) parts.push({ inlineData: { mimeType: m.image.mimeType, data: m.image.base64 } });
    if (m.functionCall) parts.push({ functionCall: { name: m.functionCall.name, args: m.functionCall.args } });
    if (m.functionResponse)
      parts.push({ functionResponse: { name: m.functionResponse.name, response: m.functionResponse.response } });

    // Gemini roles: "model" for the assistant, "user" for everything we send it
    // (including tool/function responses).
    const role = m.role === "model" ? "model" : "user";
    return { role, parts };
  });
}

/** Pull the model's free-text (chain-of-thought) from the response parts. */
function extractGeminiThought(response: any): string {
  const parts = response?.candidates?.[0]?.content?.parts ?? [];
  return parts
    .filter((p: any) => typeof p?.text === "string")
    .map((p: any) => p.text)
    .join("")
    .trim();
}

class GeminiBrain implements Brain {
  private readonly ai: GoogleGenAI;
  constructor(
    private readonly config: AppConfig,
    private readonly log: Logger,
  ) {
    this.ai = new GoogleGenAI({ apiKey: config.geminiApiKey });
  }

  async decide(systemPrompt: string, messages: AgentMessage[]): Promise<BrainDecision> {
    const contents = toGeminiContents(messages);

    const response = await withBackoff(
      () =>
        this.ai.models.generateContent({
          model: this.config.geminiModel,
          contents,
          config: {
            systemInstruction: systemPrompt,
            temperature: 0, // deterministic tool selection (§5)
            maxOutputTokens: 1024,
            tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
          },
        }),
      this.log,
    );

    const calls = response.functionCalls ?? [];
    // Read text from the parts directly (avoids the SDK's noisy warning about
    // accessing .text when functionCall parts are present).
    const thought = extractGeminiThought(response);
    const first = calls[0];

    return {
      thought,
      toolCall: first ? { name: first.name ?? "", args: (first.args ?? {}) as Record<string, unknown> } : null,
    };
  }
}

// --- Groq (OpenAI-compatible) ----------------------------------------------

/**
 * Convert a Gemini FunctionDeclaration (uppercase Type enum) into an
 * OpenAI/JSON-Schema tool definition (lowercase types). One source of truth for
 * the tool contract — the registry — feeds both providers.
 */
function toJsonSchema(node: any): any {
  if (!node || typeof node !== "object") return node;
  const out: any = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "type" && typeof v === "string") out.type = v.toLowerCase();
    else if (k === "properties" && v && typeof v === "object") {
      out.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, toJsonSchema(pv)]));
    } else if (k === "items") out.items = toJsonSchema(v);
    else out[k] = v; // description, enum, required, etc. pass through
  }
  return out;
}

const OPENAI_TOOLS = TOOL_DECLARATIONS.map((d) => ({
  type: "function" as const,
  function: {
    name: d.name,
    description: d.description,
    parameters: d.parameters ? toJsonSchema(d.parameters) : { type: "object", properties: {} },
  },
}));

/**
 * Map our provider-neutral history onto OpenAI chat messages. Images are
 * intentionally DROPPED: the Groq text models don't take vision, and the agent
 * doesn't need it — every turn already carries the text element list with real
 * DOM coordinates. Tool-call/response pairs are matched by a deterministic id;
 * a tool response with no matching call (e.g. the "no tool call" nudge) is
 * folded into a plain user message so the wire format stays valid.
 */
function toOpenAIMessages(systemPrompt: string, messages: AgentMessage[]): any[] {
  const out: any[] = [{ role: "system", content: systemPrompt }];
  let callCounter = 0;
  let pendingToolCallId: string | null = null;

  for (const m of messages) {
    if (m.role === "user") {
      out.push({ role: "user", content: m.text ?? "" });
      pendingToolCallId = null;
    } else if (m.role === "model") {
      const msg: any = { role: "assistant", content: m.text || null };
      if (m.functionCall) {
        const id = `call_${callCounter++}`;
        msg.tool_calls = [
          {
            id,
            type: "function",
            function: { name: m.functionCall.name, arguments: JSON.stringify(m.functionCall.args ?? {}) },
          },
        ];
        pendingToolCallId = id;
      }
      out.push(msg);
    } else {
      // tool/function response
      const content = JSON.stringify(m.functionResponse?.response ?? {});
      if (pendingToolCallId) {
        out.push({ role: "tool", tool_call_id: pendingToolCallId, content });
        pendingToolCallId = null;
      } else {
        out.push({ role: "user", content: `Tool result: ${content}` });
      }
    }
  }
  return out;
}

const GROQ_ENDPOINT = "https://api.groq.com/openai/v1/chat/completions";

class GroqBrain implements Brain {
  constructor(
    private readonly config: AppConfig,
    private readonly log: Logger,
  ) {}

  async decide(systemPrompt: string, messages: AgentMessage[]): Promise<BrainDecision> {
    const body = {
      model: this.config.groqModel,
      messages: toOpenAIMessages(systemPrompt, messages),
      tools: OPENAI_TOOLS,
      tool_choice: "auto",
      temperature: 0, // deterministic tool selection (§5)
      max_tokens: 1024,
    };

    const data = await withBackoff(async () => {
      const res = await fetch(GROQ_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.groqApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        // Surface status + body so isRetryable/serverRetryMs can read the hint.
        const err: any = new Error(`Groq HTTP ${res.status}: ${text.slice(0, 300)}`);
        err.status = res.status;
        throw err;
      }
      return res.json();
    }, this.log);

    const message = data?.choices?.[0]?.message ?? {};
    const thought = typeof message.content === "string" ? message.content.trim() : "";
    const call = message.tool_calls?.[0];

    let toolCall: BrainDecision["toolCall"] = null;
    if (call?.function?.name) {
      let args: Record<string, unknown> = {};
      try {
        args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
      } catch {
        // Malformed JSON args — leave empty so Zod validation rejects and the
        // loop feeds the error back for self-correction.
        args = {};
      }
      toolCall = { name: call.function.name, args };
    }

    return { thought, toolCall };
  }
}

// --- factory ----------------------------------------------------------------

/** Build the configured brain. Add new providers here without touching the loop. */
export function createBrain(config: AppConfig, log: Logger): Brain {
  switch (config.provider) {
    case "gemini":
      return new GeminiBrain(config, log);
    case "groq":
      return new GroqBrain(config, log);
    default:
      throw new Error(`Unknown LLM_PROVIDER "${config.provider}". Implemented: gemini, groq.`);
  }
}
