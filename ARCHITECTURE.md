# Architecture & Design Decisions

This document explains **what the agent is, how it works, and why every choice
was made**. It is the companion to the code and the basis for defending the
design.

---

## 1. What this is

A **reactive (ReAct-style) GenAI agent**. An LLM (Gemini 2.5 Flash) is the
*reasoning brain*; Playwright is the *acting hands*. The model cannot click a
button or read live DOM state — tools give it that ability. Each turn it
**perceives** the page, **reasons** about one next step, **acts** through a tool,
and **observes** the result, looping until the form is filled.

It is a single-shot CLI program. There is no server, database, or UI by design
(see §9).

---

## 2. The agent loop (perceive → reason → act → observe)

```
openBrowser() → navigateToUrl(TARGET_URL)        [driven by the loop, not the model]
   │
   ▼
   ┌──────────────────────── loop, capped at MAX_TURNS ─────────────────────────┐
   │ PERCEIVE   takeScreenshot()  +  getInteractiveElements()                    │
   │            → downscaled image + numbered element list with center coords     │
   │ REASON     brain.decide(system + task + memory + observation)               │
   │            → { thought (CoT), toolCall: { name, args } }   (exactly one)     │
   │ TRACE      log the step + append it to runs/<id>/trace.jsonl                │
   │ ACT        dispatch(name, args)  → Zod-validate → run the Playwright wrapper │
   │ OBSERVE    push (action, result) into short-term memory                     │
   └── repeat until toolCall == finish (verified) OR maxTurns OR a guard fires ───┘
```

Implemented in [`src/loop.ts`](src/loop.ts). One LLM call and one tool call per
turn keeps the reasoning auditable — exactly what we replay from the trace.

**Why reactive, not a fixed plan?** A web page is non-deterministic: fields move,
content loads late, the page can change between runs. A pre-baked plan would break.
Reactively re-perceiving every turn means the agent always acts on what is *truly*
on screen now. We keep *light* planning only in the prompt (focus → type → verify
→ finish), not as hardcoded steps.

---

## 3. Element detection — hybrid "set-of-marks" (the core intelligence)

This is the most important design decision and the reason the agent is robust.

1. Playwright queries the **live DOM** for genuinely interactive elements
   (`input`, `textarea`, `button`, `select`, `[role=…]`, `[contenteditable]`,
   `[onclick]`, links). Done inside `page.evaluate` in
   [`src/tools/perception.ts`](src/tools/perception.ts).
2. For each visible element we compute its **bounding-box center (x, y)** and an
   accessible name (label → `aria-label` → `aria-labelledby` → placeholder →
   `name` → text), and build a numbered list:

   ```
   [37] textbox "Bug Title"   @ (640, 798)  value=""
   [38] textbox "Description" @ (640, 924)  value=""
   ```
3. We send the **screenshot + this numbered list** to the model.
4. The model picks an element and calls `clickOnScreen(x, y)` using the **real
   DOM coordinates from the list** — not pixels it guessed off the image.

**Why this beats "pure vision".** If the model invents coordinates by eyeballing
a screenshot, it is frequently a few pixels off, and downscaling makes it worse.
Here the *decision* (which field, what to type) stays with the LLM — that is the
intelligence — but the *coordinate* is grounded in the DOM and therefore exact.
This is how the reference library (Browser Use) works.

**Why we still send the screenshot.** The image gives the model spatial context
(layout, grouping, which label belongs to which box) that the flat text list
alone can't convey. Text grounds the action; the image grounds the understanding.

**Non-hardcoding guarantee.** The code never references "Name" or "Description"
selectors or coordinates. It enumerates *whatever* is interactive and lets the
model match field semantics to the task. Verified live: the page now shows a
"Bug Title" field, and the agent fills it as the name field with zero code change.

---

## 4. Tools (the model's action surface)

Defined and validated in [`src/tools/registry.ts`](src/tools/registry.ts). Each
tool is a small single-responsibility function with a **Zod schema** (validation)
and a **Gemini function declaration** (what the model is told it can call).

| Tool | Signature | Notes |
|---|---|---|
| `openBrowser` | `() ⇒ void` | Launch Chromium + context + page at the viewport. *(loop-driven)* |
| `navigateToUrl` | `(url)` | `goto(..., { waitUntil: "domcontentloaded" })`. *(loop-driven at start if a URL is given; also LLM-callable so the agent can open any site itself)* |
| `takeScreenshot` | `() ⇒ path` | Save full-res PNG; send a **downscaled JPEG** to the model. *(perceive)* |
| `getInteractiveElements` | `() ⇒ element[]` | The set-of-marks list (§3). *(perceive)* |
| `clickOnScreen` | `(x, y)` | `page.mouse.click`; **validates coords are in the viewport**. |
| `doubleClick` | `(x, y)` | `page.mouse.dblclick`; focus + select existing text before overwrite. |
| `sendKeys` | `(text)` | `page.keyboard.type`; `{Enter}`/`{Tab}` tokens for those keys. |
| `scroll` | `(direction, amount)` | `page.mouse.wheel`; reveal off-screen fields, then re-perceive. |
| `finish` | `(summary)` | Stops the loop — **only after verifying the fields are filled** (§6). |

Perception is driven by the loop (not the model). The model's *decision* each
turn is one of: `navigateToUrl`, `clickOnScreen`, `doubleClick`, `sendKeys`,
`scroll`, `finish`. The agent is **general-purpose**: it takes a free-text task
(CLI arg or `.env`) and can drive any site. The built-in default task is the
assignment's Name+Description form fill; for that task the loop applies an extra
success gate (below). All functions are implemented and unit-tested.

---

## 5. The brain & prompting strategy

[`src/brain.ts`](src/brain.ts) + [`src/prompts.ts`](src/prompts.ts).

- **Provider behind one interface.** `Brain.decide(system, messages)` is the only
  thing the loop sees. `createBrain()` switches on `LLM_PROVIDER`. Swapping
  Gemini for another provider is a one-file change; the loop never knows.
- **ChatML roles.** system (persona + tool contract) / user (task + each
  observation) / model (thought + tool call) / tool (result). Mapped onto
  Gemini's `Content[]` wire format in `brain.ts`.
- **Persona / system prompt.** "You are a precise web-automation agent… think
  briefly, then call exactly one tool…" — with the tool contract spelled out.
- **Chain-of-Thought.** The model emits a short `thought` (captured as text)
  before the tool call. It is logged and traced.
- **Structured output.** Actions are **native function calls validated by Zod**.
  A malformed or unknown call is returned to the model as a tool-result error so
  it self-corrects rather than crashing (§6).
- **Sampling.** `temperature = 0` for near-deterministic tool selection;
  `maxOutputTokens = 1024` (room for a short thought + one call).
- **Zero-shot first.** A clean one-cycle few-shot example exists in `prompts.ts`
  to add only if the model is inconsistent (GIGO — a bad example teaches bad
  actions, so we add examples deliberately, not reflexively).
- **Prompt versioning.** `PROMPT_VERSION = "v1"` is recorded on every trace
  record, so prompt changes are testable against past runs.

---

## 6. Failure modes & guards

| Failure mode | Guard | Where |
|---|---|---|
| Element not ready / off-screen | Re-perceive each turn; model scrolls and re-reads. | loop / `scroll` |
| Coordinates out of bounds | `inViewport()` check; reject with a message, model re-picks. | `session.ts` / `interaction.ts` |
| Navigation timeout / network error | `goto` timeout; fatal errors caught, logged, browser closed cleanly. | `browser.ts` / loop |
| LLM rate limit (429) / 5xx / network | **Exponential backoff + jitter** (1s→2s→4s→8s, 5 tries). | `brain.ts` |
| Invalid / unknown tool or bad args | **Zod validation**; the error is returned as the tool result → self-correction. | `registry.ts` |
| Hallucinated "done" before fields filled | For the default form task, the **loop re-reads the DOM page-wide** and vetoes finish unless ≥2 text fields hold non-empty values. `finish` itself is generic so arbitrary tasks aren't constrained. | `loop.ts` / `registry.ts` |
| No model action | Nudge message fed back; loop continues. | loop |
| Infinite loop / no progress | Hard `MAX_TURNS` cap **and** repeated-identical-action detection → abort with trace. | loop / `memory.ts` |

Nothing crashes silently — every error is logged and traced.

---

## 7. Observability

[`src/observability/`](src/observability/). A structured logger tags every line
with the `runId` (and `stepId` inside the loop), gated by `LOG_LEVEL`. Each turn
appends one JSON line to `runs/<runId>/trace.jsonl`:

```json
{ "step": 4, "thought": "...", "tool": "sendKeys", "args": {"text":"..."},
  "result": "Typed 12 characters...", "screenshotPath": "runs/.../step_4.png",
  "latencyMs": 812, "promptVersion": "v1" }
```

This JSONL + the per-step screenshots are the agent's **execution thread** — open
them together to replay exactly what it saw and decided. This is what answers
"why did it do that?" in failure analysis.

---

## 8. Memory & token economics

[`src/memory.ts`](src/memory.ts).

- **Short-term only.** Memory is the message history *within one run*. The task is
  single-shot; there is no long-term store.
- **Memory vs context window.** History is bounded by the context window, so we
  trim: the **task message is always kept**, and for all but the last *k* turns we
  **drop the screenshot image but keep its text trace**. Stale vision tokens are
  the expensive part; the textual record of what happened is cheap and stays.
- **Token economics.** Screenshots are *vision tokens* (expensive) and we re-send
  context every turn. Mitigations: (1) **downscale** the screenshot (≤1024px,
  JPEG q70) before sending; (2) **drop stale images** from history; (3) send the
  compact **element list as text** so the model reads exact labels/coords instead
  of squinting at tiny pixels.
- **No database.** The only thing written to disk is the trace — that is file I/O
  for observability, not a memory store. A DB would be operational weight for no
  benefit in a single-shot CLI.

---

## 9. Deliberately excluded (scope defense)

- **No RAG / vector DB / embeddings / fine-tuning.** The agent acts on a page it
  can *fully see* each turn — there is no external corpus to retrieve from and no
  new knowledge to teach the model. RAG and friends solve a different problem
  (grounding answers in a large knowledge base) and would be cargo-cult
  complexity here. *If pushed:* RAG could only help in a stretch — e.g. retrieving
  docs about an unfamiliar site's layout — which this task doesn't need.
- **No database / web server / frontend.** A single-shot CLI agent has no
  run-history API or UI requirement; traces are plain files.
- **Hand-rolled loop, not a framework.** We must be able to explain every step of
  the reason+tool loop. A framework (OpenAI Agents SDK / LangGraph) would hide
  exactly the mechanics being graded. It remains a clean optional stretch — the
  same Zod tools would drop straight into an `Agent` + `Runner.run`.

---

## 10. Tech-stack rationale (one line each)

| Choice | Why |
|---|---|
| **Node + TypeScript** | Types make tool schemas and message shapes self-documenting. |
| **Playwright** | JS-first, superior auto-waiting, exposes the DOM/accessibility tree we need for set-of-marks. |
| **Gemini 2.5 Flash** (`@google/genai`) | Free tier with no card/expiry; includes vision + function calling + JSON mode — exactly what the agent needs. Read from `LLM_PROVIDER` so it stays swappable. |
| **Zod** | Schema-driven structured output — validate the model's tool args and self-correct on failure. |
| **sharp** | Downscale screenshots before sending (vision-token economics). |
| **Local files** (`runs/<id>/`) | Traces + screenshots as plain files — no DB needed for a single-shot task. |

---

## 11. Course-topic map (where each concept lives)

- *AI agents; reason+tool loop; planning vs reactive; deterministic vs not* → §2,
  `loop.ts`, `temperature=0`.
- *Agent failure modes* → §6.
- *System vs user prompts; persona; zero/few-shot; CoT; structured output; GIGO;
  ChatML* → §5, `prompts.ts`, `brain.ts`.
- *Temperature / maxTokens sampling* → §5.
- *Why LLMs can't fetch live data → tools* → §1, §4.
- *Tokenisation & token economics; memory vs context window; short/long-term
  memory* → §8.
- *Threads / tracing / debugging / failure analysis* → §7.
- *Prompt versioning & testing; inference vs training* → §5 (`PROMPT_VERSION`).
- *(Optional) Agents SDK / LangGraph; SDK vs framework* → §9 (the loop ports cleanly).
- *(Background) Transformers / attention / next-token prediction* → why the model
  can read the screenshot + element list and pick the right field.
