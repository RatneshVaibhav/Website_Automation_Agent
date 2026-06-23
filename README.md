# Website Automation Agent

A GenAI browser-automation agent — a mini "Browser Use". An **LLM is the brain**
and **Playwright is the hands**. The agent perceives a web page (the page's
interactive elements, with a screenshot too on vision models), decides on a
single next action, executes it through a tool, observes the result, and repeats
until the task is done.

The brain is **provider-swappable**. Two are built in:

- **Groq** (default) — Llama 3.3 70B. Free, very fast, and a high rate limit
  (~30 req/min vs Gemini's ~5). Text + function calling; it drives off the
  page's element list (real DOM coordinates), so it needs no vision.
- **Gemini** — 2.5 Flash. Vision + function calling. Lower free-tier limits.

It is a **standalone Node + TypeScript CLI** — no web server, no database, no
frontend. You run it from the terminal; it drives a browser and prints/saves its
trace.

### The demo task

1. Navigate to `https://ui.shadcn.com/docs/forms/react-hook-form`
2. Discover the form's input fields on the page (e.g. a "Name"/"Title" field and a
   "Description" field).
3. Fill them in autonomously — the LLM decides what to type and where.

> **Nothing about the target page is hardcoded** — no fixed coordinates, no fixed
> selectors. The agent re-discovers the fields every run. (When this was built,
> the live page's fields were labelled *"Bug Title"* and *"Description"*, not
> "Name" — and the agent handles that without code changes. That is the entire
> point of the GenAI approach.)

---

## Requirements

- **Node.js 20+**
- A **Groq API key** (free, no credit card): get one at
  <https://console.groq.com/keys>. _(Or a Gemini key if you set
  `LLM_PROVIDER=gemini`.)_

## Setup

```bash
# 1. Install dependencies (also downloads the Chromium browser via postinstall)
npm install

# If the browser wasn't fetched automatically, run it explicitly:
npx playwright install chromium

# 2. Configure your environment
cp .env.example .env
#   then edit .env and set GROQ_API_KEY=...  (LLM_PROVIDER defaults to groq)
```

## Run

The agent takes a **free-text task**. CLI wins over `.env`; with no task it runs
the built-in default (fill Name + Description on the shadcn form page).

```bash
# Default task — fill the shadcn form's Name + Description:
npm start

# Any task — the agent navigates to the site itself:
npm start -- "open youtube and search for lofi beats"

# Any task with an explicit starting page:
npm start -- --url https://duckduckgo.com "search for playwright automation"
```

You can also drive it from `.env` instead of the CLI: set `TASK=...` (and
`TARGET_URL=...` for the starting page) and just run `npm start`.

> **Rate limits.** Groq's free tier is generous (~30 req/min, thousands/day),
> so a full task (~5–8 requests) runs comfortably. If you switch to Gemini, its
> free tier is much tighter (~5/min, ~20/day on some keys) — enough for only a
> few full runs per day. Either way the agent automatically waits out a
> per-minute limit by honoring the server's retry hint, then retries.

You'll see the browser open (set `HEADLESS=true` in `.env` to hide it), the agent
narrate each perceive→reason→act step, and a final run report:

```
========== RUN REPORT ==========
run id      : 2026-06-23T...
status      : SUCCESS ✅
turns used  : 6
reason      : Task complete. ... Verified filled fields: [37] "Bug Title" = "Ada Lovelace"; ...
trace + shots: runs/<id>/  (trace.jsonl, step_*.png, final.png)
================================
```

## Inspect a run

Every run writes to `runs/<runId>/`:

- `step_<n>.png` — full-resolution screenshot the agent saw on turn *n*
- `final.png` — the page at the end of the run
- `trace.jsonl` — one JSON line per turn: `{ step, thought, tool, args, result,
  screenshotPath, latencyMs, promptVersion }`

Open the JSONL next to the screenshots to **replay exactly what the agent saw and
decided** — this is the substrate for debugging and failure analysis.

```bash
cat runs/<runId>/trace.jsonl | jq .
```

## Test & typecheck

```bash
npm test        # unit tests: tool dispatch + Zod schema validation
npm run typecheck
```

---

## Configuration (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `LLM_PROVIDER` | `groq` | Brain provider: `groq` or `gemini`. |
| `GROQ_API_KEY` | — | **Required when provider=groq.** Your Groq key. |
| `GROQ_MODEL` | `llama-3.3-70b-versatile` | Text + function-calling model. |
| `GEMINI_API_KEY` | — | Required only when provider=gemini. |
| `GEMINI_MODEL` | `gemini-2.5-flash` | Vision + function-calling model. |
| `TASK` | _(empty)_ | Optional free-text task; CLI arg overrides it. Empty ⇒ default form fill. |
| `TARGET_URL` | shadcn forms page | Starting page (default task) / page opened before a custom task. |
| `MAX_TURNS` | `15` | Hard cap on the agent loop. |
| `HEADLESS` | `false` | Run the browser hidden. |
| `STEP_DELAY_MS` | `13000` | Delay between steps (stays under free-tier rate limits). |
| `VIEWPORT_WIDTH` / `VIEWPORT_HEIGHT` | `1280` / `1024` | Browser viewport. |
| `LOG_LEVEL` | `INFO` | `DEBUG` for full per-step detail (incl. chain-of-thought). |

Secrets live in `.env`, which is **gitignored** — never commit it. `.env.example`
documents every variable with no secrets.

## How it works (short version)

```
openBrowser → navigateToUrl(TARGET_URL)
   │
   ▼  ┌─────────────────────────────────────────────── loop (maxTurns cap) ──┐
   └─▶│ PERCEIVE   takeScreenshot + getInteractiveElements (numbered, w/coords)│
      │ REASON     Gemini: system + task + memory + observation → 1 tool call  │
      │ TRACE      append step to runs/<id>/trace.jsonl + log                  │
      │ ACT        dispatch the tool (Zod-validated) → observation             │
      │ REMEMBER   append (action, result) to short-term memory                │
      └── repeat until finish() (verifies fields filled) or maxTurns ──────────┘
```

The element list gives the model the **real DOM coordinates** of each field, so it
clicks `clickOnScreen(x, y)` with grounded numbers instead of guessing pixels from
the image (the "hybrid set-of-marks" strategy). See
[ARCHITECTURE.md](ARCHITECTURE.md) for the full design and the rationale behind
every decision.

## Project layout

```
src/
  run.ts                 CLI entry: run the agent, print + save the trace
  loop.ts                perceive→reason→act→observe loop + all failure guards
  brain.ts               Gemini client wrapper (one provider-neutral interface)
  prompts.ts             system/persona prompt, tool contract, few-shot, version
  memory.ts              short-term history + token-economy trimming
  config.ts              env-driven config (validated)
  tools/
    session.ts           the live browser state shared by every tool
    browser.ts           openBrowser, navigateToUrl, scroll, closeBrowser
    interaction.ts       clickOnScreen, doubleClick, sendKeys
    perception.ts        takeScreenshot, getInteractiveElements (set-of-marks)
    registry.ts          Zod schemas + Gemini declarations + dispatch + finish
  observability/
    logger.ts            structured logger (runId / stepId, level-gated)
    trace.ts             append step records to runs/<id>/trace.jsonl
tests/
  tools.test.ts          unit tests for dispatch + schema validation
runs/                    per-run screenshots + trace.jsonl (gitignored)
```
