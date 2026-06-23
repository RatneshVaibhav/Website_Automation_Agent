# NOTES — Viva Deep Dive (Website Automation Agent)

> A top-to-bottom study companion for the viva. It explains **what the project
> is, how every part works, why each decision was made, and how to defend it
> under questioning.** Read alongside [PLAN .md](PLAN%20.md),
> [ARCHITECTURE.md](ARCHITECTURE.md), and [README.md](README.md). Where this
> file and the older docs disagree, **this file reflects the current code**
> (e.g. the brain is now provider-swappable with **Groq** as the default; the
> prompt is at `v2`).

---

## 0. 30-second elevator pitch

> "It's a mini *Browser Use*. An **LLM is the brain** and **Playwright is the
> hands**. Every turn the agent *perceives* the page (a screenshot plus a
> numbered list of the page's interactive elements with their real DOM
> coordinates), the LLM *reasons* and picks **exactly one** tool call, the agent
> *acts* through Playwright, *observes* the result, and loops until the task is
> done. Nothing about the target page is hardcoded — it re-discovers the fields
> every run, which is the whole point of the GenAI approach."

The single most important design constraint: **no hardcoded selectors or
coordinates for the target page.** The agent must discover fields at runtime.

---

## 1. The assignment, and exactly where each requirement lives

| Assignment requirement | Where it is implemented |
|---|---|
| `take_screenshot` | `takeScreenshot()` — [src/tools/perception.ts](src/tools/perception.ts) |
| `open_browser` | `openBrowser()` — [src/tools/browser.ts](src/tools/browser.ts) |
| `navigate_to_url` | `navigateToUrl()` — [src/tools/browser.ts](src/tools/browser.ts) |
| `click_on_screen(x, y)` | `clickOnScreen()` — [src/tools/interaction.ts](src/tools/interaction.ts) |
| `send_keys` | `sendKeys()` — [src/tools/interaction.ts](src/tools/interaction.ts) |
| `scroll` | `scroll()` — [src/tools/browser.ts](src/tools/browser.ts) |
| `double_click` | `doubleClick()` — [src/tools/interaction.ts](src/tools/interaction.ts) |
| Element detection (intelligent) | `getInteractiveElements()` set-of-marks — [src/tools/perception.ts](src/tools/perception.ts) |
| Error handling | guards in [src/loop.ts](src/loop.ts), backoff in [src/brain.ts](src/brain.ts), Zod in [src/tools/registry.ts](src/tools/registry.ts) |
| Logging | [src/observability/logger.ts](src/observability/logger.ts) + [src/observability/trace.ts](src/observability/trace.ts) |
| Configuration via env | [src/config.ts](src/config.ts) + `.env` |
| README / Architecture docs | [README.md](README.md), [ARCHITECTURE.md](ARCHITECTURE.md), this file |

**Rubric mapping:** Functionality 40% (agent fills the fields end-to-end),
Code Quality 25% (modular files, one responsibility each, commented), Agent
Intelligence 20% (set-of-marks + CoT decisions), Error Handling 10% (§9 guards),
Documentation 5% (these docs + inline comments).

---

## 2. How a real run flows (end to end)

Take the run we did: `npm start -- "open youtube and search for dhruv rathee"`.
The trace (`runs/<id>/trace.jsonl`) was 4 turns:

```
turn 1: navigateToUrl({url:"https://www.youtube.com"})  -> Navigated to youtube.com
turn 2: clickOnScreen({x:589,y:28})                      -> Focused <input> "Search" (editable)
turn 3: sendKeys({text:"dhruv rathee"})                  -> Typed 12 chars into Search
turn 4: finish({summary:"Searched for Dhruv Rathee"})    -> Task complete
```

Each turn = **exactly one LLM call = one provider request**. So *requests =
turns used*. A typical task is 4–8 turns.

The control flow, precisely (from [src/run.ts](src/run.ts) → [src/loop.ts](src/loop.ts)):

1. **`run.ts`** parses CLI args (`--url` + free-text goal), loads config,
   resolves the task, makes a `runId`, builds the `Logger` and the `Brain`,
   calls `runAgent(...)`, then prints the RUN REPORT and exits `0/1`.
2. **`loop.ts` setup:** `openBrowser()`; if a `startUrl` is known, `navigateToUrl()`
   (otherwise the model navigates itself on turn 1). The task is pushed into
   memory as the first user message.
3. **The loop** (`for turn = 1..maxTurns`):
   - **PERCEIVE** — `takeScreenshot()` (saved to `step_<n>.png`) +
     `getInteractiveElements()` → rendered element list. Both pushed into memory
     as a user message.
   - **REASON** — `brain.decide(SYSTEM_PROMPT, memory)` → `{ thought, toolCall }`.
   - **GUARDS** — no-tool-call nudge; repeated-identical-action abort.
   - **ACT** — `dispatch(session, name, args)` → Zod-validate → run the Playwright
     wrapper → `ToolResult { ok, message, done? }`.
   - **SUCCESS GATE** (default form task only) — if `finish` and
     `minFilledFields` is set, re-read the DOM page-wide and **veto** the finish
     unless ≥2 text fields are non-empty.
   - **OBSERVE/REMEMBER** — push the tool result into memory; append a `StepRecord`
     to `trace.jsonl`.
   - Break on `done`; else `sleep(stepDelayMs)` and continue.
4. **Teardown** — final screenshot (`final.png`), `closeBrowser()` in `finally`.

---

## 3. The agent loop — design rationale (`loop.ts`)

- **Reactive (ReAct-style), not a fixed plan.** A web page is non-deterministic:
  fields move, content loads late, the page can change between runs. A pre-baked
  plan would break. Re-perceiving every turn means the agent acts on *what is
  truly on screen now*. Light planning lives only in the prompt
  (focus → type → verify → finish), not as hardcoded steps.
- **One LLM call + one tool call per turn.** Keeps the reasoning auditable — each
  decision is a single, replayable record. This is exactly what we read back from
  `trace.jsonl`.
- **Perception is loop-driven, not model-chosen.** The model never *asks* for a
  screenshot; the loop always hands it the fresh observation. So the model's
  action surface is just the 5 acting tools + `finish`. This removes a whole
  class of "the model forgot to look" failures.

**Likely Q — "Why ReAct and not a planner?"** Because the environment is
non-deterministic and partially observable; a plan made on turn 1 is stale by
turn 3. ReAct interleaves observation and action so every decision uses current
state. Trade-off: more LLM calls than a one-shot planner — acceptable, and capped
by `MAX_TURNS`.

---

## 4. Element detection — hybrid "set-of-marks" (the core intelligence, 20%)

This is the most important thing to be able to defend.

**What it does** (`getInteractiveElements()` in
[src/tools/perception.ts](src/tools/perception.ts)):
1. Inside `page.evaluate`, query the **live DOM** for genuinely interactive
   elements: `input:not([type=hidden])`, `textarea`, `select`, `button`,
   `a[href]`, `[role=textbox|button|combobox|checkbox|switch]`,
   `[contenteditable=true]`, `[onclick]`.
2. Keep only **visible, in-viewport** elements (size ≥ 2px, not
   `display:none`/`visibility:hidden`/`opacity:0`, rectangle intersects the
   viewport) — so every coordinate we hand the model is actually clickable.
3. For each, compute its **bounding-box center (x, y)** and a best-effort
   **accessible name** (priority: `aria-label` → `aria-labelledby` target →
   `<label for>` → `placeholder` → `name` → trimmed text).
4. Number them and render a compact text block:
   ```
   [37] textbox "Bug Title"   @ (640, 798)  value=""
   [38] textbox "Description" @ (640, 924)  value=""
   ```
5. The model picks an element and calls `clickOnScreen(x, y)` using the **real
   DOM coordinates from the list** — not pixels guessed off the image.

**Why this beats pure vision.** If the model eyeballs a screenshot to invent
coordinates, it's frequently a few pixels off, and downscaling makes it worse.
Here the *decision* (which field, what to type) stays with the LLM — that's the
intelligence — while the *coordinate* is grounded in the DOM and therefore exact.
This is how the reference library (Browser Use) works.

**"Set-of-marks"** = the technique of overlaying/numbering candidate elements so
a model refers to them by mark/coordinate instead of describing pixels. Ours is
*hybrid*: text marks with real coordinates, plus the screenshot for spatial
context (on vision providers).

**Non-hardcoding guarantee.** The code never references "Name"/"Description"
selectors. It enumerates *whatever* is interactive and lets the model match field
semantics to the task. Proven live: the shadcn page now labels its field "Bug
Title", and the agent fills it as the name field with zero code change.

---

## 5. The brain — providers, prompting, sampling (`brain.ts`, `prompts.ts`)

### 5.1 Provider abstraction (this part is newer than ARCHITECTURE.md)
- One interface: `Brain.decide(systemPrompt, messages) → { thought, toolCall }`.
  The loop never sees a provider.
- `createBrain()` switches on `LLM_PROVIDER`. **Two providers are implemented:**
  - **`groq`** (default) — Llama 3.3 70B via Groq's OpenAI-compatible REST API
    (plain `fetch`, no SDK dependency). **Text + function calling.** It drives off
    the *text element list* (which already carries coordinates), so it needs no
    vision. Chosen because Groq's free tier is far more generous (~30 req/min,
    ~1,000 req/day) and much faster than Gemini's free tier.
  - **`gemini`** — Gemini 2.5 Flash via `@google/genai`. **Vision + function
    calling.** Sends the screenshot too. Lower free-tier limits (~5 req/min).
- **One tool contract feeds both.** The Zod-backed declarations live once in the
  registry. For Groq they're converted to OpenAI/JSON-Schema (a small recursive
  `toJsonSchema` that lowercases the Gemini `Type` enum: `OBJECT`→`object`, etc.).

**Why dropping vision is fine (and better):** the model was already acting on the
element list's coordinates, never on guessed pixels. Removing the image removes
the slowest, most token-heavy part of each turn and loses nothing for this task.
The screenshot is still captured every turn for the *human* trace.

### 5.2 Message format (ChatML roles)
`system` (persona + tool contract) / `user` (task + each observation) / `model`
(thought + tool call) / `tool` (result). `brain.ts` maps these provider-neutral
messages onto each wire format — Gemini `Content[]`, or OpenAI `messages[]` with
`tool_calls`/`tool` roles (matched by a deterministic `call_<n>` id).

### 5.3 Prompting strategy (`prompts.ts`)
- **Persona / system prompt:** "You are a precise, autonomous web-automation
  agent… think briefly, then call EXACTLY ONE tool." The full tool contract and
  behaviour rules (focus before typing, always use coords from the list, scroll
  to reveal missing elements) are spelled out.
- **Chain-of-Thought:** the model emits a short `thought` before the tool call;
  it is logged and traced.
- **Structured output:** actions are **native function calls validated by Zod**.
  A malformed/unknown call is returned to the model as a tool-result error so it
  self-corrects rather than crashing.
- **Zero-shot first:** a clean one-cycle few-shot example exists
  (`FEW_SHOT_EXAMPLE`) to add only if the model is inconsistent — GIGO: a bad
  example teaches bad actions, so examples are added deliberately, not reflexively.
- **Prompt versioning:** `PROMPT_VERSION = "v2"` is recorded on every trace
  record, so prompt changes are testable against past runs.

### 5.4 Sampling
`temperature = 0` for near-deterministic tool selection; `maxOutputTokens/
max_tokens = 1024` (room for a short thought + one call).

**Likely Q — "Why temperature 0?"** Tool selection should be reproducible and
boring — we want the *correct* action, not a creative one. Low temperature makes
the same observation map to the same action, which also makes runs debuggable.

---

## 6. Tools & the registry (`tools/registry.ts`)

Each tool ties together three things in one place:
- a **Zod schema** (validates the args the model produced — structured output);
- a **function declaration** (what the model is told it can call);
- a **handler** (a thin Playwright wrapper).

`dispatch(session, name, args)` is the single entry point:
- **Unknown tool** → `ok:false` listing valid names.
- **Bad args (Zod fail)** → `ok:false` with the validation message.
- **Handler throws** → caught → `ok:false` with the error.
Every `ok:false` becomes a tool-role observation so the model corrects itself —
**nothing crashes the loop.**

`finish` is intentionally **generic** (`{ summary }` → `done:true`) so the agent
can do arbitrary tasks. Task-specific success checks (the 2-field gate) live in
the loop, which can veto a premature finish — keeping the gate without coupling
the tool to one task.

### Focus is the subtle part of interaction (`interaction.ts`)
Click happens on one turn, typing on the next. So:
- the click tools **report what they focused** (e.g. "editable — ready for
  sendKeys") as feedback for the model and the trace;
- `sendKeys` **refuses to type when nothing editable is focused** — otherwise a
  stray Space goes to `document` and scrolls the page, derailing the run. It
  returns an error so the model re-clicks the field first.
- `{Enter}` / `{Tab}` are special tokens mapped to key presses.
- `clickOnScreen`/`doubleClick` validate `(x,y)` is inside the viewport before
  acting, so the model can never click off-screen.

---

## 7. Memory & token economics (`memory.ts`)

- **Short-term only.** Memory is the message history *within one run*. The task is
  single-shot; there is no long-term store and no database.
- **Why trim?** We re-send the whole history every turn, and screenshots are
  expensive *vision tokens*. So: the **task message is always kept**; for all but
  the last `imageWindow` (=2) messages we **drop the screenshot image but keep its
  text trace** (`"[screenshot dropped to save tokens]"`).
- **Other economies:** downscale the screenshot to ≤1024px JPEG q70 before sending
  (perception.ts via `sharp`); send the compact element list as text so the model
  reads exact labels/coords instead of squinting at pixels. (On Groq the image is
  dropped entirely.)
- **`isRepeatOf(name,args)`** lives here too — detects the same tool+args called
  twice in a row, feeding the loop's stuck-detection guard.

**Memory vs context window:** "memory" is what we *choose* to resend; the context
window is the hard model limit. Trimming is how we keep memory inside the window.

---

## 8. Observability & tracing (`observability/`)

- **Structured logger** tags every line with `runId` (and step where relevant),
  gated by `LOG_LEVEL` (INFO normal, DEBUG full per-step incl. chain-of-thought).
- **Per-step trace** appends one JSON line to `runs/<runId>/trace.jsonl`:
  `{ step, thought, tool, args, result, screenshotPath, latencyMs, promptVersion }`.
- The JSONL + the per-step PNGs are the agent's **execution thread** — open them
  together to replay exactly what it saw and decided. This is what answers "why
  did it do that?" in failure analysis. Inspect with
  `cat runs/<id>/trace.jsonl | jq .`.

---

## 9. Failure modes & guards (10%)

| Failure mode | Guard | Where |
|---|---|---|
| Element not ready / off-screen | Re-perceive each turn; model scrolls + re-reads. | loop / `scroll` |
| Coordinates out of bounds | `inViewport()` check; reject with a message → model re-picks. | `session.ts` / `interaction.ts` |
| Typing with nothing focused | `sendKeys` refuses; returns an error → model re-clicks first. | `interaction.ts` |
| Navigation timeout / network error | `goto` 30s timeout; fatal errors caught, logged, browser closed cleanly. | `browser.ts` / loop |
| LLM rate limit (429) / 5xx / network | **Backoff (≤6 tries) honoring the server's retry hint**, else exponential + jitter. | `brain.ts` |
| Invalid / unknown tool or bad args | **Zod validation**; the error is returned as the tool result → self-correction. | `registry.ts` |
| Hallucinated "done" before fields filled | For the default form task, the loop **re-reads the DOM page-wide** and vetoes `finish` unless ≥2 text fields are non-empty. | `loop.ts` |
| No model action this turn | Nudge message fed back ("you must call exactly one tool"); loop continues. | loop |
| Infinite loop / no progress | Hard `MAX_TURNS` cap **and** repeated-identical-action detection (2 in a row → abort with trace). | loop / `memory.ts` |

Nothing crashes silently — every error is logged and traced.

**Anti-hallucination gate, in detail:** `finish` returns `done:true`, but the loop
intercepts it for the default task. It calls `readTextFieldValues()` — which reads
**every** text input/textarea/contenteditable page-wide (NOT viewport-filtered, so
a filled field that scrolled off-screen still counts) — and only accepts the finish
if ≥`minFilledFields` (=2) hold non-empty text. Otherwise it rewrites the result to
`ok:false` with a "fill the remaining field(s)" instruction.

---

## 10. Configuration (`config.ts`, `.env`)

Everything tunable is read once from the environment and validated. Key vars:
`LLM_PROVIDER` (groq|gemini), `GROQ_API_KEY`/`GROQ_MODEL`,
`GEMINI_API_KEY`/`GEMINI_MODEL`, `TARGET_URL`, `TASK`, `MAX_TURNS` (15),
`HEADLESS`, `STEP_DELAY_MS`, `VIEWPORT_WIDTH/HEIGHT`, `LOG_LEVEL`. Only the
*active* provider's API key is required, so tests/tooling that don't call an LLM
still load config. Secrets live in `.env`, which is **gitignored**.

---

## 11. Provider comparison & rate-limit math (demo planning)

| | **Groq** (default) | **Gemini** |
|---|---|---|
| Model | llama-3.3-70b-versatile | gemini-2.5-flash |
| Modality used | text + tools | vision + tools |
| Free req/min | ~30 | ~5 |
| Free req/day | ~1,000 | ~20–50 |
| Free tokens/day | ~100,000 | (separate caps) |
| Speed | very fast | moderate |

- **Requests per run = turns used** (one LLM call per turn). Typical run: 4–8.
- By request count Groq gives ~200 runs/day; the **tokens-per-day cap is the real
  limit** (each turn re-sends growing history), so realistically several to ~10
  full runs/day. Plenty for a demo — just don't burn it all rehearsing.
- **Always have the fallback ready:** flip `LLM_PROVIDER=gemini` if Groq is down or
  capped. (Verify your live numbers at console.groq.com/settings/limits.)

---

## 12. Deliberately excluded (scope defense)

- **No RAG / vector DB / embeddings / fine-tuning.** The agent acts on a page it
  can fully *see* each turn — there is no external corpus to retrieve from and no
  new knowledge to teach. RAG solves a different problem (grounding answers in a
  large knowledge base) and would be cargo-cult complexity here. *If pushed:* RAG
  could only help in a stretch — retrieving docs about an unfamiliar site's layout.
- **No database / web server / frontend.** A single-shot CLI agent has no
  run-history API or UI requirement; traces are plain files (file I/O, not a
  memory store).
- **Hand-rolled loop, not a framework.** We must explain every step of the
  reason+tool loop. A framework (OpenAI Agents SDK / LangGraph) would hide exactly
  the mechanics being graded. It's a clean optional stretch — the same Zod tools
  drop straight into an `Agent` + `Runner.run`.

---

## 13. Tech-stack rationale (one line each)

- **Node + TypeScript** — types make tool schemas and message shapes self-documenting.
- **Playwright** — JS-first, superior auto-waiting, exposes the DOM/accessibility
  tree we need for set-of-marks.
- **Groq / Gemini behind one interface** — free tiers, function calling; provider
  read from `LLM_PROVIDER` so it stays swappable.
- **Zod** — schema-driven structured output: validate the model's tool args and
  self-correct on failure.
- **sharp** — downscale screenshots before sending (vision-token economics).
- **Local files (`runs/<id>/`)** — traces + screenshots, no DB for a single-shot task.

---

## 14. Course-topic map (where each concept lives)

- *AI agents; reason+tool loop; planning vs reactive; deterministic vs not* → §3,
  `loop.ts`, `temperature=0`.
- *Agent failure modes* → §9.
- *System vs user prompts; persona; zero/few-shot; CoT; structured output; GIGO;
  ChatML* → §5, `prompts.ts`, `brain.ts`.
- *Temperature / maxTokens sampling* → §5.4.
- *Why LLMs can't fetch live data → tools* → §1/§3 (the model can't click;
  Playwright gives it hands).
- *Tokenisation & token economics; memory vs context window; short/long-term
  memory* → §7.
- *Threads / tracing / debugging / failure analysis* → §8.
- *Prompt versioning & testing; inference vs training* → §5.3 (`PROMPT_VERSION`).
- *(Optional) Agents SDK / LangGraph; SDK vs framework* → §12 (loop ports cleanly).
- *(Background) Transformers / attention / next-token prediction* → why the model
  can read the element list (+ image) and pick the right field.

---

## 15. Likely viva questions — crisp answers

1. **"Walk me through one turn."** Perceive (screenshot + element list) → reason
   (LLM returns thought + one tool call) → guards → act (Zod-validate, run
   Playwright) → observe (push result to memory, append to trace) → loop.
2. **"How do you find the fields without hardcoding?"** Set-of-marks: enumerate
   live-DOM interactive elements, compute centers + accessible names, hand the
   model a numbered list; it picks by semantics and clicks real coordinates. §4.
3. **"Pure vision vs your approach?"** Vision-only guesses pixels (brittle,
   worsened by downscaling). We keep the *decision* with the LLM but *ground the
   coordinate* in the DOM — exact and robust.
4. **"What if the field is below the fold?"** It isn't in the in-viewport element
   list, so the model `scroll`s and we re-perceive at the new position.
5. **"How do you stop it claiming success falsely?"** The loop re-reads the DOM
   page-wide on `finish` and vetoes unless ≥2 text fields are actually filled. §9.
6. **"What stops an infinite loop?"** `MAX_TURNS` cap + repeated-identical-action
   detection (2 in a row aborts).
7. **"How is structured output enforced?"** Native function calling + Zod
   validation in `dispatch`; invalid calls are returned as tool errors for
   self-correction, never crash.
8. **"Why no RAG / DB / framework?"** §12 — the page is fully observable each turn;
   those tools solve problems this task doesn't have.
9. **"How would you swap the LLM?"** Implement `Brain.decide` for the new provider
   and add a `case` in `createBrain`. The loop is untouched — we did exactly this
   to add Groq alongside Gemini.
10. **"Why did you switch to Groq?"** Gemini's free tier (~5 req/min) throttled
    multi-turn tasks; Groq's free tier is ~30 req/min and faster. The agent
    doesn't need vision, so a fast text+tools model is strictly better here. §11.
11. **"Memory vs context window?"** Memory is what we choose to resend; the window
    is the model's hard limit. We trim (keep task + last k images, drop older
    images, keep their text) to stay inside it cheaply. §7.
12. **"How do you debug a bad run?"** Open `runs/<id>/trace.jsonl` next to the
    `step_<n>.png` files and replay what the agent saw and decided each turn. §8.

---

## 16. Honest limitations / quirks (good to volunteer)

- **Search submission edge case:** the model sometimes types the query and calls
  `finish` without a separate `{Enter}`. The success summary can then claim the
  search ran even if results didn't load. Fixable by tightening the prompt to
  require `{Enter}` before finishing a search task, or a search-specific success
  gate (analogous to the form gate).
- **Token cap, not request cap, bounds the free tier** — long pages (many
  elements) grow each turn's prompt; very long tasks could hit the daily token
  limit before the request limit.
- **Groq is text-only here** — if a task genuinely needed pixel-level vision (e.g.
  reading a chart with no DOM text), switch to `LLM_PROVIDER=gemini`.
- **Single-shot, single-tab** — no cross-run memory, no multi-tab orchestration;
  out of scope by design.

---

## 17. Run & demo checklist

```bash
cd WebsiteAutomationAgent
npm install                 # also installs Chromium (postinstall)
# set GROQ_API_KEY in .env  (LLM_PROVIDER defaults to groq)
npm run typecheck           # clean
npm test                    # 8/8 pass
npm start                   # default task: fill the shadcn form's Name + Description
npm start -- "open youtube and search for lofi beats"   # any task
```

Demo tips: rehearse once early, then leave quota for the real demo; keep the
browser visible (`HEADLESS=false`) so examiners see it act; have
`LLM_PROVIDER=gemini` ready as a fallback; open a `runs/<id>/` afterwards to show
the trace + screenshots.
