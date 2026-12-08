# `serp-heal-loop` — 3am SERP Parser Self-Healing Loop

> *"A parser breaks at 3am, and by breakfast a fix PR with a passing test is waiting for review."*

A compact, runnable reference implementation of an autonomous **SERP parser self-healing loop** built in strict TypeScript (`Node 22+`, `Cheerio`, `Zod`, `Vitest`). It demonstrates how to separate fast deterministic extraction from bounded, verified, fail-closed AI repair—and how to design the **"STOP" paths** that keep unattended coding loops safe in production.

## Quickstart (Zero API Keys Required)

Clone and run all 4 production scenarios end-to-end in under 10 seconds:

```sh
pnpm install
pnpm check
pnpm loop:replay
```

What `pnpm loop:replay` executes:
1. **`google-v1-healthy.html` → `HEALTHY_NOOP` (`$0.00`)**: Deterministic schema & field-coverage checks pass; zero LLM calls.
2. **`google-v3-captcha-block.html` → `HALTED_ANTI_BOT` (`$0.00`)**: Zero-LLM circuit breaker detects Google `/sorry/index` + reCAPTCHA and routes to `proxy-ops` instead of corrupting parser selectors.
3. **`google-v4-goto-redirect.html` → `HALTED_ENCRYPTED_REDIRECT` (`$0.00`)**: Zero-LLM circuit breaker detects encrypted `google.com/goto?url=` redirect tokens and escalates to `resolver-team` instead of letting an agent hallucinate a regex decoder.
4. **`google-v2-dom-drift.html` → `PR_READY`**: Confirms genuine DOM drift → prunes non-structural HTML noise → runs bounded repair inside an isolated `git worktree` → passes write-scope **Tamper Guard** → passes **legacy v1 + drifted v2 + unseen hold-out v2** tests → passes independent fresh-context **Judge** → produces a reviewable PR bundle + structured run ledger.

To run with a live headless coding agent instead of deterministic `--replay`:

```sh
pnpm loop:run -- --fixture fixtures/google-v2-dom-drift.html --mode codex --print-pr
pnpm loop:run -- --fixture fixtures/google-v2-dom-drift.html --mode claude --print-pr
```

---

## Architecture (7-Gate Loop Design)

```mermaid
flowchart TD
    T["Trigger: Scheduled CI / On-Demand Snapshot"] --> P["1. Deterministic Parse & Contract<br/>(Cheerio + Zod + Field Coverage)"]
    P -->|"Healthy"| OK["Exit HEALTHY ($0)"]
    P -->|"Coverage Drop"| C["2. Zero-LLM Failure Classifier<br/>(Circuit Breaker)"]
    C -->|"CAPTCHA / Shell"| B["HALT: ANTI_BOT_BLOCK -> proxy-ops ($0)"]
    C -->|"Encrypted /goto"| E["HALT: ENCRYPTED_REDIRECT -> resolver-team ($0)"]
    C -->|"Valid SERP DOM Drift"| PRUNE["3. Prune HTML Skeleton + Drift Dedup"]
    PRUNE --> WT["4. Ephemeral git worktree<br/>Pluggable Headless Actor (codex / claude / replay)"]
    WT --> TG["5A. Deterministic Tamper Guard<br/>(Allowlist: src/parser/** ONLY)"]
    TG --> TEST["5B. Hard Oracle: Vitest + v1 Legacy + v2 Drift + Unseen Hold-Out"]
    TEST --> JUDGE["5C. Fresh-Context Adversarial Judge<br/>(Binary Pass/Fail Rubric on Diff)"]
    JUDGE -->|"Fail & Retries < 2 & Cost < $0.25"| WT
    JUDGE -->|"Budget / Retries Exhausted"| INC["6. Fail-Closed Diagnostic Escalation<br/>(No Broken PR)"]
    JUDGE -->|"Pass"| PR["6. Open Reviewable GitHub PR<br/>(Never Auto-Merge)"]
    PR -->|"Human PR Edit"| FLY["7. Eval Flywheel: pnpm eval:promote<br/>(Permanent Regression Fixture)"]
```

---

## Production Failure Modes Addressed

| Real-World Failure Mode | How This Loop Defends Against It |
| --- | --- |
| **HTTP 200 Silent Drift** | Never trusts HTTP status alone; validates extracted JSON via strict `Zod` contracts (`src/schema/google-serp.ts`) and field fill-rate thresholds (`src/loop/detect.ts`). |
| **Fixing a CAPTCHA Page** | Zero-LLM circuit breaker (`src/loop/classifier.ts`) halts immediately on `/sorry/index`, CAPTCHA widgets, empty JS shells, or encrypted `google.com/goto?url=` tokens (`$0` LLM spend). |
| **Concurrent Google A/B Rollouts** | Ordered fallback selector chains (`src/parser/selectors.ts`) verified against **both** legacy `v1` and drifted `v2` fixtures so healing a 30% rollout never breaks the other 70% of traffic. |
| **Agent Test Tampering & Overfitting** | Deterministic **Tamper Guard** (`src/loop/tamper-guard.ts`) rejects any diff touching files outside `src/parser/**` (locking schemas, tests, fixtures, and workflows), paired with an **unseen hold-out fixture** (`fixtures/google-v2-holdout.html`) omitted from the actor prompt. |
| **3am Retry Storms & PR Spam** | Drift-signature deduplication (`src/loop/ledger.ts`), hard `maxRetries = 2`, hard `$0.25/run` cost ceiling, HTML noise pruning (`src/loop/prune-html.ts`), and fail-closed escalation (never opens a broken PR). |
| **Repeating Past Mistakes** | `pnpm eval:promote -- --html <snapshot.html> --name <slug>` (`src/loop/promote-eval.ts`) turns any human PR correction into a permanent regression fixture automatically verified on every future run. |

---

## Repository Layout

- `src/schema/google-serp.ts` — Read-only `Zod` output contract & coverage thresholds (locked by Tamper Guard).
- `src/parser/` — The **only** write-allowed surface for the autonomous healing actor (`selectors.ts`, `google-serp.ts`).
- `src/loop/` — Orchestrator, zero-LLM classifier, HTML pruner, Tamper Guard, isolated `git worktree` runner, pluggable headless actors (`codex` / `claude` / `replay`), fresh-context Judge, run ledger, PR handoff, and eval-promotion CLI.
- `evals/judge-rubric.md` — 5-criterion binary Pass/Fail diff rubric for the independent Judge.
- `fixtures/` — Golden `v1` baseline, `v2` 3am DOM drift, unseen `v2` hold-out, `v3` CAPTCHA block, `v4` encrypted `/goto` redirect, and `regressions/` for human-promoted cases.
- `.github/workflows/` — Deterministic PR CI (`ci.yml`) and scheduled/dispatch healing loop (`serp-heal-loop.yml`).

---

## Live Demo PR

`main` intentionally stays on the pre-drift `v1` parser so reviewers can inspect **PR #1**—opened directly by this loop—showing the verified `v2` fallback-selector + `/url?q=` redirect fix, passing CI checks, full regression matrix, and cost/Judge ledger.
