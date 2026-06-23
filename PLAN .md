# Build Brief — Website Automation Agent (GenAI, Node + TypeScript)

> Hand this file to Claude Code as the implementation spec. It is written so an
> agent can build the project phase-by-phase, and so the author can defend every
> decision in a viva. Read the whole file before writing any code.

---

## 1. What we are building

A **GenAI browser-automation agent**: a mini "Browser Use". An LLM is the brain;
Playwright is the hands. The agent perceives a web page (screenshot + the page's
interactive elements), decides on a single next action, executes it through a tool,
observes the result, and repeats until the task is done.

It is a **standalone Node + TypeScript CLI program** — no web server, no database, no
frontend. You run it from the terminal; it drives a browser and prints/saves its trace.
That is the whole deliverable.

**Target task (the demo the viva will judge):**
1. Navigate to `https://ui.shadcn.com/docs/forms/react-hook-form`
2. Detect the form's input fields (Name and Description)
3. Fill them in autonomously — the LLM decides what to type and where.

The page can change, so **nothing about the target page may be hardcoded** (no fixed
coordinates, no fixed selectors for Name/Description). The agent must discover the fields
each run. This is the whole point of the GenAI approach and is the single most important
design constraint.

---

## 2. Tech stack (decided — with rationale to defend)

| Choice | Decision | Why (viva answer) |
|---|---|---|
| Runtime | **Node.js 20+ with TypeScript** | Types make the tool schemas and message shapes self-documenting; pure-JS as requested. |
| Browser automation | **Playwright (JS)** | Playwright is JS-first; better auto-waiting than Puppeteer; exposes the DOM/accessibility tree we need for element detection. |
| LLM brain | **Google Gemini 2.5 Flash** via the **`@google/genai`** JS SDK | Free with no credit card and no expiry (OpenAI/Anthropic only give expiring credits); the free tier includes vision, function calling, and JSON mode — exactly what the agent needs. Provider is read from an env var so it stays swappable. |
| Action format | **Native tool / function calling**, schemas via **Zod** | Schema-driven structured output — the robust version of the course's "structured outputs" topic. (Zod also carries over if you ever do the optional Agents-SDK variant in §9.) |
| Orchestration | **Hand-rolled agent loop** | We must explain every step of the reasoning+tool loop in the viva. A framework is an *optional* stretch (§9), not the core. |
| Persistence | **Local files** (`runs/<id>/`) — screenshots + a `trace.jsonl` | No database. Single-shot task, short-term memory only; traces are just files on disk. |

**Deliberately not used:** no MongoDB / no database, no Express, no React, no vector DB.
None of them have a job in a single-shot CLI agent — see §8.

**Free-tier note (Gemini):** the free tier is ~10–15 requests/min with a daily cap in the
hundreds. One LLM call per loop step (~10–15 per run) is well under the daily cap, but add a
short delay between steps and use the exponential backoff in §6 so back-to-back steps don't
brush the per-minute limit. Free-tier prompts may be used by Google for training — fine here
(public form, no sensitive data), but never send anything confidential through it.

---

## 3. Architecture — the agent loop

A **reactive (ReAct-style) agent with light planning**: perceive → reason → act →
observe, one action per turn.

```
            ┌──────────────────────────────────────────────┐
            │                 AGENT LOOP                     │
            │            (maxTurns cap, e.g. 15)             │
            └──────────────────────────────────────────────┘
   openBrowser() → navigateToUrl(TARGET_URL)
            │
            ▼
   ┌─► PERCEIVE:  takeScreenshot()  +  getInteractiveElements()
   │        (downscaled image + numbered list of inputs/buttons with
   │         their center coordinates, derived from the live DOM)
   │            │
   │            ▼
   │   REASON (LLM):  system prompt + task + short-term memory + observation
   │        → returns { thought (CoT), toolCall: { name, args } }
   │            │
   │            ▼
   │   LOG + TRACE the step  (console + append to runs/<id>/trace.jsonl)
   │            │
   │            ▼
   │   ACT:  dispatch the tool via the registry → result/observation
   │            │
   │            ▼
   │   REMEMBER: append (action, result) to short-term memory
   │            │
   └────────────┘  loop until toolCall.name === "finish" or maxTurns hit
            │
            ▼
   final screenshot + run report
```

**Element detection strategy (the "intelligence", 20% of the grade) — hybrid set-of-marks.**
This is how the reference library (Browser Use) works and is the most defensible approach.
1. Use Playwright to query the live DOM/accessibility tree for genuinely interactive
   elements (`input`, `textarea`, `button`, `[role]`, elements with click handlers).
2. Compute each element's bounding-box **center (x, y)** and build a numbered list, e.g.
   `[3] textbox "Name"  @ (412, 286)`.
3. Send the **screenshot + this numbered element list** to the LLM.
4. The LLM picks an element and emits `clickOnScreen(x, y)` using the **real coordinates
   from the DOM** — not pixels it guessed from the image.

This satisfies the required `click_on_screen(x, y)` signature exactly, keeps the LLM in
charge of the decision (intelligent), and avoids the brittleness of a model guessing raw
pixels. Be ready to contrast it with "pure vision" (model invents coordinates) in the viva.

---

## 4. Required tools (implement all 7 + a `finish` action)

Each is a small, single-responsibility function exposed to the LLM with a Zod schema.
Signatures match the assignment; Playwright calls are straight from the docs.

| Tool | Signature | Playwright (JS) notes |
|---|---|---|
| `openBrowser` | `() => void` | `chromium.launch({ headless })`, new context + page, set viewport. |
| `navigateToUrl` | `(url: string)` | `page.goto(url, { waitUntil: "domcontentloaded" })`; timeout/retry. |
| `takeScreenshot` | `() => path` | `page.screenshot()`; save to `runs/<id>/step_<n>.png`; **downscale** before sending to the model (token economics, §8). |
| `getInteractiveElements` | `() => element[]` | Feeds §3 detection; returns indexed elements + center coords. *(Not in the assignment's named list but required to make detection intelligent — keep it.)* |
| `clickOnScreen` | `(x: number, y: number)` | `page.mouse.click(x, y)`. Validate coords are inside the viewport. |
| `doubleClick` | `(x: number, y: number)` | `page.mouse.dblclick(x, y)`. Use to focus / select existing text before overwriting. |
| `sendKeys` | `(text: string)` | `page.keyboard.type(text)` into the focused element; support Tab/Enter when needed. |
| `scroll` | `(direction, amount)` | `page.mouse.wheel(...)`; reveal off-screen fields, then re-perceive. |
| `finish` | `(summary: string)` | Stops the loop; the handler verifies both fields are filled before accepting. |

Keep tool bodies thin; all error handling wraps them (§6).

---

## 5. The brain — prompting strategy

Lives in `src/prompts.ts` and `src/brain.ts`. `brain.ts` wraps the `@google/genai`
client: it sends the message history + tool (function) declarations and parses the
returned function call. (Keep the call shape behind one small interface so a different
provider can be swapped in without touching the loop.)

- **Messages = ChatML roles** (system / user / assistant / tool). System defines the
  agent; user carries the task + each observation; tool results return as tool-role messages.
- **System / persona prompt:** "You are a precise web-automation agent. You see a
  screenshot and a list of interactive elements with coordinates. Each turn, think briefly,
  then call exactly one tool…" Keep the **tool contract** explicit.
- **Chain-of-Thought:** require a short `thought` before each action (which element, why).
  Log it.
- **Few-shot:** 1–2 short examples of a correct perceive→tool-call cycle (zero-shot first;
  add few-shot only if the model is inconsistent — GIGO: bad examples → bad actions).
- **Structured output:** actions are **tool calls validated against Zod schemas**. Reject
  + feed back malformed calls so the model self-corrects.
- **Sampling:** `temperature = 0` (or very low) so tool selection is as **deterministic**
  as possible; a modest `maxTokens` for thought + action.
- **Prompt versioning:** keep the system prompt in one place, version it
  (`PROMPT_VERSION = "v1"`), record which version each run used so prompt changes are testable.

---

## 6. Error handling & agent failure modes (10%)

| Failure mode | Guard |
|---|---|
| Element not found / page not ready | Re-screenshot; if still missing, `scroll` and re-perceive; bounded retries. |
| Coordinates out of bounds | Validate against viewport; reject and ask the model to re-pick. |
| Playwright timeout / network error on navigate | try/catch + backoff + retry; log and fail gracefully. |
| LLM rate limit (HTTP 429) | Exponential backoff with jitter (1s, 2s, 4s…); a small fixed delay between steps keeps you under the free-tier per-minute cap. |
| LLM returns invalid / unknown tool or bad args | Zod-validate; return the validation error as a tool result so the model corrects itself. |
| Hallucinated "done" before fields filled | `finish` handler verifies field values via the DOM before accepting. |
| Infinite loop / no progress | Hard `maxTurns` cap; detect repeated identical actions and abort with a trace. |

Every error is logged; nothing crashes silently.

---

## 7. Observability & logging (course: tracing / debugging / failure analysis)

- **Structured logger** with a per-run `runId` and a `stepId` per turn.
- **Per-step trace record** appended to `runs/<runId>/trace.jsonl`: `{ step, thought, tool,
  args, result, screenshotPath, latencyMs, promptVersion }`.
- This is the agent's "thread" of execution — open the JSONL + screenshots to replay
  exactly what it saw and decided. Use it for the viva's failure-analysis questions.
- Console logs at INFO; full detail at DEBUG via `LOG_LEVEL`.

---

## 8. Memory & token economics (explicitly scoped)

- **Short-term memory only:** the message history within a single run (recent observations
  + actions), held in `src/memory.ts`. That is all this task needs.
- **Memory vs context window:** history is bounded by the context window, so trim old turns
  — keep the system prompt, the task, and the last *k* observations; drop older screenshots
  (their text trace stays). Be ready to explain this tradeoff.
- **No long-term memory and no database.** The task is single-shot; the only thing written
  to disk is the trace, for observability — that is file I/O, not a memory store. A database
  would be operational weight for no benefit.
- **Token economics:** screenshots are *vision tokens* and are expensive, and we re-send
  context each turn. Mitigations: downscale screenshots before sending, drop stale images,
  send the compact element list (text) rather than relying on the model to read tiny pixels.

**Why no RAG / vector DB / fine-tuning (be ready to defend this):** the agent acts on a page
it can already *see* in full each turn — there is no external corpus to retrieve from and no
need to teach the model new knowledge. RAG, embeddings, chunking, re-ranking, HyDE, etc.
solve a different problem (grounding answers in a large knowledge base) and would be
cargo-cult complexity here. *If pushed:* RAG could only help in a stretch (retrieving docs
about an unfamiliar site's layout), not needed here.

---

## 9. File structure & build phases

```
website-automation-agent/
├── README.md                 # setup, deps, how to run (deliverable)
├── ARCHITECTURE.md           # design decisions + workflow (deliverable)
├── package.json
├── tsconfig.json
├── .env.example              # documents env vars (no secrets)
├── src/
│   ├── run.ts                # CLI entry: run the agent on TARGET_URL, print + save trace
│   ├── loop.ts               # perceive→reason→act→observe + maxTurns
│   ├── prompts.ts            # system/persona, few-shot, tool contract, PROMPT_VERSION
│   ├── brain.ts              # LLM client wrapper: send(messages, tools) → tool call
│   ├── memory.ts             # short-term history + trimming
│   ├── config.ts             # env: provider, model, keys, maxTurns, headless, targetUrl, viewport, logLevel
│   ├── tools/
│   │   ├── browser.ts        # openBrowser, navigateToUrl, scroll, close
│   │   ├── interaction.ts    # clickOnScreen, doubleClick, sendKeys
│   │   ├── perception.ts     # takeScreenshot, getInteractiveElements (set-of-marks)
│   │   └── registry.ts       # Zod tool schemas + name→fn dispatch
│   └── observability/
│       ├── logger.ts
│       └── trace.ts          # append step records to runs/<id>/trace.jsonl
├── runs/                     # screenshots + trace.jsonl per run (gitignored)
└── tests/
    └── tools.test.ts         # unit tests for tool dispatch + schema validation
```

**Build phases (in order; verify each before moving on):**

- **Phase 0 — Scaffold:** `package.json`, `tsconfig.json`, `.env.example`, `src/config.ts`,
  `npx playwright install chromium`. Secrets in `.env` (gitignored); never commit them.
- **Phase 1 — Perception:** `openBrowser`, `navigateToUrl`, `takeScreenshot`,
  `getInteractiveElements`. Verify it lists the Name/Description fields with coords.
- **Phase 2 — Interaction:** `clickOnScreen`, `doubleClick`, `sendKeys`, `scroll`. Verify by
  hardcoding coords once (then delete the hardcoding).
- **Phase 3 — Registry:** Zod tool schemas + dispatch map.
- **Phase 4 — Brain:** LLM client, tool-call parsing, prompts (system + few-shot).
- **Phase 5 — Loop + memory + `run.ts`:** wire perceive→reason→act→observe with `maxTurns`.
  **The agent now runs end-to-end from the CLI and fills both fields.**
- **Phase 6 — Robustness + docs:** error handling (§6) + observability/tracing (§7); tune the
  prompt until it's reliable; write `README.md` and `ARCHITECTURE.md`.
- **Phase 7 — (Optional) framework variant:** *only if time allows and you can explain it.*
  Re-implement the same loop with the **OpenAI Agents SDK (JS)** — `Agent` + function tools
  (the same Zod schemas) + `Runner.run` loop + built-in tracing — or **LangGraph (JS)** as an
  explicit state machine. Good for discussing SDK-vs-framework and handoff / agent-as-a-tool.
  The hand-rolled loop stays primary; skip this unless you have spare time.

---

## 10. Course topics → where each is used (viva map)

**Implemented / directly relevant:**
- *What are AI agents; reasoning + tool-execution loop* → the entire architecture (§3).
- *Planning vs reactive; deterministic vs non-deterministic* → reactive ReAct loop; temp=0 (§3, §5).
- *Agent failure modes* → §6.
- *System vs user prompts; persona; zero/few-shot; Chain-of-Thought; structured/schema-driven outputs; GIGO; ChatML* → §5.
- *Softmax / temperature / top-p / maxTokens* → sampling config (§5).
- *Why LLMs can't fetch live data* → the motivation for tools: the model can't click; Playwright gives it hands.
- *Tokenisation & token economics; memory vs context window; short- vs long-term memory; memory storage strategies* → §8.
- *Threads / execution tracing / debugging / observability / failure analysis* → §7 (trace.jsonl + screenshots).
- *Prompt versioning & testing; inference vs training* → §5 (inference only).
- *(Optional) LangChain/LangGraph; Agent SDK; lifecycle; tool-calling patterns; handoff / agent-as-a-tool; SDK vs framework* → §9 Phase 7.

**Background (conceptual, for viva — not code):**
- *GPT / "Attention Is All You Need" / next-token prediction / input embeddings / positional encoding* → why the model can read the screenshot + element list and select the right field.

**Deliberately excluded (and why — scope defense):**
- *RAG, RAG-vs-fine-tuning, vector DBs (Chroma/Pinecone/Qdrant), embeddings/indexing, chunking, query rewriting/translation, LLM judges, sub-query, Corrective RAG, HyDE, re-ranking/cross-encoders, fine-tuning* → no external knowledge base to retrieve from; the agent acts on the page it already sees. Including these would be unjustified complexity (§8).
- *Databases / web stacks (MongoDB, Express, React)* → a single-shot CLI agent has no run-history, API, or UI requirement; traces are plain files.

---

## 11. Deliverables checklist (maps to the rubric)

- [ ] Working CLI agent that fills Name + Description on the target URL (Functionality 40%)
- [ ] Clean, modular, commented TS code per §9 (Code Quality 25%)
- [ ] Hybrid set-of-marks element detection + CoT decisions (Agent Intelligence 20%)
- [ ] Error handling for the failure modes in §6 (Error Handling 10%)
- [ ] `README.md` (setup, deps, run) + `ARCHITECTURE.md` (design + workflow) + inline comments (Documentation 5%)
- [ ] `.env.example`; secrets gitignored; config via env vars

---

## 12. Instructions to Claude Code

Build in the phase order of §9. Get the agent working end-to-end from the CLI (Phases 1–6)
— that is the entire graded deliverable. After each phase, run it and confirm the checkpoint
before continuing. Do not hardcode anything about the target page. Do not add a database,
server, frontend, or vector DB — traces go to local files. Keep each tool a small
single-responsibility function with a Zod schema. Write the README and ARCHITECTURE.md last,
from what was actually built.
