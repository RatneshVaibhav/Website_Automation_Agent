/**
 * registry.ts — the tool contract.
 *
 * One place that ties together, per action the LLM can take:
 *   • a Zod schema   — validates the args the model produced (§5 structured output).
 *   • a Gemini declaration — what the model is told it can call (function calling).
 *   • a handler      — the thin Playwright wrapper to actually run it.
 *
 * Perception (screenshot + getInteractiveElements) and the initial navigation
 * are driven by the loop, not the model, so the model's action surface is the
 * five tools below + finish. Every model action flows through dispatch(), which
 * Zod-validates first and returns the validation error as the tool result so the
 * model can self-correct (§6).
 */

import { z } from "zod";
import { Type, type FunctionDeclaration } from "@google/genai";
import type { BrowserSession } from "./session.js";
import { clickOnScreen, doubleClick, sendKeys } from "./interaction.js";
import { scroll, navigateToUrl } from "./browser.js";

/** Result of running a tool. `done` is set only by finish. */
export interface ToolResult {
  ok: boolean;
  message: string;
  done?: boolean;
}

interface ToolSpec {
  name: string;
  zod: z.ZodTypeAny;
  declaration: FunctionDeclaration;
  run: (session: BrowserSession, args: any) => Promise<ToolResult>;
}

// --- Zod schemas -----------------------------------------------------------

const ClickSchema = z.object({
  x: z.number().describe("Viewport X from the element list"),
  y: z.number().describe("Viewport Y from the element list"),
});
const SendKeysSchema = z.object({
  text: z.string().describe("Text to type, or {Enter}/{Tab}"),
});
const ScrollSchema = z.object({
  direction: z.enum(["up", "down"]),
  amount: z.number().int().positive().describe("Pixels to scroll"),
});
const NavigateSchema = z.object({
  url: z.string().url().describe("Absolute URL to navigate to, e.g. https://youtube.com"),
});
const FinishSchema = z.object({
  summary: z.string().describe("What was accomplished"),
});

/**
 * finish — the model signals the task is done. This is intentionally GENERIC so
 * the agent can do arbitrary tasks (search, navigate, fill, …). Task-specific
 * success checks (e.g. "both form fields are filled" for the default form task)
 * live in the loop, which can veto a premature finish; see loop.ts. That keeps
 * the anti-hallucination guard for the form task without coupling this tool to
 * any one task.
 */
async function runFinish(_session: BrowserSession, args: { summary: string }): Promise<ToolResult> {
  return { ok: true, done: true, message: `Task complete. ${args.summary}` };
}

// --- the registry ----------------------------------------------------------

const TOOLS: ToolSpec[] = [
  {
    name: "navigateToUrl",
    zod: NavigateSchema,
    declaration: {
      name: "navigateToUrl",
      description:
        "Navigate the browser to an absolute URL. Use this first if the task names a site and you are not there yet.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          url: { type: Type.STRING, description: "Absolute URL, e.g. https://youtube.com" },
        },
        required: ["url"],
      },
    },
    run: async (s, a) => ({ ok: true, message: await navigateToUrl(s, a.url) }),
  },
  {
    name: "clickOnScreen",
    zod: ClickSchema,
    declaration: {
      name: "clickOnScreen",
      description:
        "Click at a viewport coordinate. Use the exact (x, y) of an element from the provided list — e.g. to focus an input before typing.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          x: { type: Type.NUMBER, description: "Viewport X (from the element list)" },
          y: { type: Type.NUMBER, description: "Viewport Y (from the element list)" },
        },
        required: ["x", "y"],
      },
    },
    run: async (s, a) => ({ ok: true, message: await clickOnScreen(s, a.x, a.y) }),
  },
  {
    name: "doubleClick",
    zod: ClickSchema,
    declaration: {
      name: "doubleClick",
      description:
        "Double-click at a viewport coordinate. Use to focus a field AND select its existing text so the next sendKeys overwrites it.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          x: { type: Type.NUMBER, description: "Viewport X (from the element list)" },
          y: { type: Type.NUMBER, description: "Viewport Y (from the element list)" },
        },
        required: ["x", "y"],
      },
    },
    run: async (s, a) => ({ ok: true, message: await doubleClick(s, a.x, a.y) }),
  },
  {
    name: "sendKeys",
    zod: SendKeysSchema,
    declaration: {
      name: "sendKeys",
      description:
        "Type text into the currently focused element. First click/doubleClick the field to focus it. Use the literal token {Enter} or {Tab} to press those keys.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          text: { type: Type.STRING, description: "Text to type, or {Enter}/{Tab}" },
        },
        required: ["text"],
      },
    },
    run: async (s, a) => ({ ok: true, message: await sendKeys(s, a.text) }),
  },
  {
    name: "scroll",
    zod: ScrollSchema,
    declaration: {
      name: "scroll",
      description:
        "Scroll the page up or down by a number of pixels to reveal off-screen fields, then re-perceive.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          direction: { type: Type.STRING, enum: ["up", "down"], description: "Scroll direction" },
          amount: { type: Type.NUMBER, description: "Pixels to scroll" },
        },
        required: ["direction", "amount"],
      },
    },
    run: async (s, a) => ({ ok: true, message: await scroll(s, a.direction, a.amount) }),
  },
  {
    name: "finish",
    zod: FinishSchema,
    declaration: {
      name: "finish",
      description:
        "Call ONLY when both target fields (Name and Description) are filled. The system re-checks the DOM and rejects this call if they are not.",
      parameters: {
        type: Type.OBJECT,
        properties: {
          summary: { type: Type.STRING, description: "Short summary of what was accomplished" },
        },
        required: ["summary"],
      },
    },
    run: runFinish,
  },
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** The function declarations handed to the LLM each turn. */
export const TOOL_DECLARATIONS: FunctionDeclaration[] = TOOLS.map((t) => t.declaration);

/** All known tool names (for error messages). */
export const TOOL_NAMES = TOOLS.map((t) => t.name);

/**
 * Validate + run a tool call from the model.
 * - Unknown tool        -> ok:false result telling the model the valid names.
 * - Bad args (Zod)      -> ok:false result with the validation error.
 * - Handler throws       -> ok:false result with the error message.
 * The loop turns every ok:false into a tool-role observation so the model corrects.
 */
export async function dispatch(
  session: BrowserSession,
  name: string,
  rawArgs: Record<string, unknown>,
): Promise<ToolResult> {
  const spec = BY_NAME.get(name);
  if (!spec) {
    return {
      ok: false,
      message: `Unknown tool "${name}". Valid tools: ${TOOL_NAMES.join(", ")}.`,
    };
  }

  const parsed = spec.zod.safeParse(rawArgs);
  if (!parsed.success) {
    return {
      ok: false,
      message: `Invalid arguments for ${name}: ${parsed.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ")}`,
    };
  }

  try {
    return await spec.run(session, parsed.data);
  } catch (err) {
    return { ok: false, message: `${name} failed: ${(err as Error).message}` };
  }
}
