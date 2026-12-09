# `parser-heal-loop`

A runnable TypeScript reference implementation (`Node 22+`, `TypeScript 7`, `Cheerio`, `Zod 4`, `Vitest 5`) of an autonomous HTML parser self-healing loop, using a Google SERP parser as the built-in example.

When an upstream webpage changes its DOM overnight, HTTP still returns `200 OK` while structured fields silently drop to empty. This loop detects silent schema drift, refuses to act on non-parser failures (like CAPTCHAs or encrypted redirects), repairs the parser inside an isolated `git worktree`, verifies the patch against legacy and unseen hold-out pages, and opens a reviewable PR for a human engineer.

---

## 1. How the Loop Is Triggered

In production, this loop runs via three entry points (see `.github/workflows/serp-heal-loop.yml` and `src/loop/cli.ts`):

- **Scheduled check:** A GitHub Actions cron job (or OS scheduler) runs periodically against captured HTML snapshots.
- **Drift webhook / manual dispatch:** Triggered on demand when monitoring detects a drop in field fill rates (organic count, snippet coverage, clean unwrapped URLs, AI Overview, or pagination).
- **Local zero-key replay:** Run `npm run loop:replay` to exercise all four production scenarios locally in under 10 seconds with no API keys.

---

## 2. How the Loop Works (4 Stages)

```mermaid
flowchart LR
    S1["1. Trigger & Detect<br/>Cheerio + Zod contract<br/>field-coverage check"]
    S2["2. Zero-LLM Triage<br/>Healthy -> exit $0<br/>CAPTCHA / /goto -> halt $0"]
    S3["3. Isolated Heal & Verify<br/>Prune HTML -> git worktree<br/>Tamper Guard + v1/v2/hold-out + Judge"]
    S4["4. Human Review & Flywheel<br/>Open PR (or fail closed)<br/>eval:promote -> permanent test"]

    S1 --> S2
    S2 -->|"Confirmed DOM drift"| S3
    S3 -->|"Pass (<=2 retries, <=$0.25)"| S4
```

1. **Trigger & Detect (`src/loop/detect.ts`):** Never trusts `HTTP 200` alone. Validates extracted JSON against a strict `Zod` schema (`src/schema/google-serp.ts`) and field-coverage thresholds.
2. **Zero-LLM Triage (`src/loop/classifier.ts`):** Before spending a token, deterministic rules classify the failure:
   - **Healthy** → exits at `$0`.
   - **CAPTCHA / bot-block shell** → halts at `$0` and routes to `proxy-ops` (never corrupts parser selectors on a block page).
   - **Encrypted `/goto?url=` redirect tokens** → halts at `$0` and routes to `resolver-team` (encrypted links need network resolution, not a regex guess).
   - **Confirmed DOM drift** → strips `<script>/<style>/<svg>` noise (`src/loop/prune-html.ts`), checks for an existing PR with the same drift signature (`src/loop/ledger.ts`), and enters repair.
3. **Isolated Heal & Verify (`src/loop/orchestrator.ts`):** Runs a headless coding agent (`codex exec`, `claude -p`, or built-in `--replay`) inside an ephemeral `git worktree`, capped at 2 attempts and `$0.25`. Every candidate patch must clear three gates:
   - **Tamper Guard (`src/loop/tamper-guard.ts`):** Rejects any diff touching files outside `src/parser/**` (locking schemas, tests, fixtures, and workflows).
   - **Regression + Unseen Hold-Out (`src/loop/verify-worktree.ts`):** Must keep legacy `v1` pages passing (concurrent A/B rollout safety), fix the drifted `v2` page, and pass an unseen `v2` hold-out query omitted from the actor's prompt (defeating hardcoded strings).
   - **Independent Diff Judge (`src/loop/judge.ts`):** A stateless evaluator checks the `git diff` against a 5-item pass/fail checklist (`evals/judge-rubric.md`). If retries or budget run out, the loop fails closed with a diagnostic report instead of opening a broken PR.
4. **Human Review & Eval Flywheel (`src/loop/pr-handoff.ts`, `src/loop/promote-eval.ts`):** The loop never auto-merges to `main`. It opens a PR with all evidence attached.

---

## 3. What the Human Checks on the PR

When you open a loop-generated PR (see **[PR #1](https://github.com/ijoshwang/parser-heal-loop/pull/1)** on this repo), you don't have to debug from scratch—just verify four things:

1. **Before/after field-coverage table:** Did organic results, unwrapped URLs, AI Overview, and pagination recover to 100%?
2. **Regression & hold-out matrix:** Are legacy `v1` pages and the unseen `v2` hold-out query all green?
3. **Surgical diff & cost ledger:** Did the patch only touch `src/parser/**` using clean fallback selectors, within the retry and cost budget?
4. **Close the flywheel on edits:** If you tweak the PR to catch an edge case, run:
   ```sh
   npm run eval:promote -- --html <snapshot.html> --name <slug>
   ```
   This saves the HTML and verified JSON into `fixtures/regressions/` so the same mistake can never regress again.

---

## 4. Quickstart (Standard `npm`, No API Keys Required)

```sh
npm install
npm run check
npm run loop:replay
```

To run against a live headless coding agent instead of the zero-key replay:

```sh
npm run loop:run -- --fixture fixtures/google-v2-dom-drift.html --mode codex --print-pr
npm run loop:run -- --fixture fixtures/google-v2-dom-drift.html --mode claude --print-pr
```

---

## Code Reading Order

- `src/loop/orchestrator.ts` — Full 4-stage flow in one file.
- `src/loop/classifier.ts` — Zero-LLM CAPTCHA and `/goto` circuit breaker.
- `src/loop/tamper-guard.ts` — Write-scope allowlist (`src/parser/**` only).
- `src/loop/judge.ts` + `evals/judge-rubric.md` — Stateless diff audit.
- `src/parser/` — The only directory the healing actor is allowed to modify.
