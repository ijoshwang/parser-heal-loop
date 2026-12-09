# Parser Repair Loop — Product & System Design

## Purpose and Scope

`parser-heal-loop` is a bounded engineering workflow for maintaining HTML data parsers when upstream page markup changes silently. When a search results page alters its DOM structure, HTTP collection still returns `200 OK`, while structured extraction drops required fields or returns malformed values. This system diagnoses a supplied **SERP Snapshot**, filters out non-parser incidents before spending model tokens, generates a parser-only **Candidate Patch** in isolation, validates it through two complementary gates, and hands a reviewable draft pull request and **Run Artifact** to a human maintainer.

The project targets a single Google-style SERP parser covering **Organic Results**, **AI Overview**, and **Pagination**. Every stage of the loop is inspectable, reproducible offline via `replay` mode, and executable end-to-end with live coding agents (`codex` or `claude`).

### Explicit Boundaries

Out of scope by design:

- Live web scraping, proxy management, CAPTCHA solving, or browser automation.
- Production alerting infrastructure, continuous monitoring daemons, or web dashboards.
- Multi-vendor model benchmarking, automatic model routing tables, or ROI calculators.
- Autonomous merging or deployment to `main`. Human review and merge remain mandatory.

## Extraction Contract

The parser extracts three structured surfaces from a **SERP Snapshot**:

1. **Organic Results**: Ordered list of `{ position, title, link, domain, snippet }`. `link` must be a clean, unwrapped `http:` or `https:` URL (explicit `/url?q=` wrappers are unwrapped via standard `URL` parsing; encrypted `/goto?url=` links are never faked). `snippet` is optional (`string | null`), matching real search results where individual entries may omit a snippet.
2. **AI Overview**: Optional `{ summary, citations }`. Absence is valid when the snapshot contains no AI Overview module; failure occurs only when an AI Overview landmark is present in the page (or required by an **Eval Case**) and extraction yields `null` or invalid data.
3. **Pagination**: `{ current_page, next_url }` where `next_url` is nullable. A final results page without a "Next" control is valid unless a specific **Eval Case** expects pagination.

## End-to-End Loop

```mermaid
flowchart TD
    A["1. SERP Snapshot"] --> B{"2. Zero-LLM Triage"}
    B -->|"healthy"| H["Exit ($0.00)"]
    B -->|"blocked / unsupported / unknown"| E1["Fail-Closed Escalation ($0.00)"]
    B -->|"drift"| C["3. Repair Agent (Staged Workspace)"]
    C --> D{"4. Scope + Deterministic Verification"}
    D -->|"fail"| R{"Retries & Budget Left?"}
    D -->|"pass"| J{"5. Static Check + Patch Judge"}
    J -->|"fail"| R
    R -->|"yes"| C
    R -->|"no"| E2["Persist Run Artifact + Escalation"]
    J -->|"pass"| P["6. Persist Run Artifact + Optional Draft PR"]
```

### 1. Trigger and Run Modes

The loop runs via CLI (`npm run loop:run`) or manual GitHub Actions (`workflow_dispatch`). Every invocation declares an explicit run mode:

- **`live` (`codex` or `claude`)**: Invokes a real **Repair Agent** and a fresh-context **Patch Judge**, recording real model identifiers, structured token usage, and rate-based cost estimates.
- **`replay`**: Exercises the full orchestration, isolation, verification, artifact, and handoff pipeline offline using a predefined patch and zero LLM calls (`$0.00`). Replay reports explicitly state that no live **Repair Agent** or LLM **Patch Judge** ran.

In production deployments, an external monitor or scheduled job triggers this CLI whenever field-coverage alerts fire on a live collection pipeline.

### 2. Zero-LLM Triage (5-Way Verdict)

Before invoking any model, triage inspects the **SERP Snapshot** and emits one of five verdicts:

| Verdict | Condition | Action | Model Cost |
| --- | --- | --- | --- |
| `healthy` | Passes **Extraction Contract** for the snapshot's page-level expectations. | Exit cleanly. | `$0.00` |
| `blocked` | Matches anti-bot interstitial, CAPTCHA widget, or empty JS challenge shell. | Halt; recommend collection/proxy escalation. | `$0.00` |
| `unsupported` | Contains encrypted `/goto?url=` redirect tokens. | Halt; recommend network/browser resolver escalation. | `$0.00` |
| `drift` | Fails **Extraction Contract** AND exhibits positive SERP document landmarks (search form/input or result container structure). | Prune DOM noise and enter repair loop. | Enters repair |
| `unknown` | Fails **Extraction Contract** without positive SERP landmarks (e.g., HTTP 500 page, login wall, unrelated HTML). | Halt fail-closed; escalate to human. | `$0.00` |

DOM pruning strips `<script>`, `<style>`, `<svg>`, inline event handlers, and comments before handing HTML to the **Repair Agent**. Character-based context reduction metrics are labeled separately from billed model tokens.

### 3. Isolated Repair Agent Execution

For each attempt (bounded by `maxRetries`, per-call `timeoutMs`, and pre-attempt `maxCostUsd`):

- **Staged Workspace**: The **Repair Agent** runs inside a clean temporary workspace containing only the baseline files it needs (`src/parser/`, `src/schema/`, `tests/parser.test.ts`, `fixtures/baseline/`, `package.json`, `tsconfig.json`, and linked `node_modules`). Hidden holdout pages, target expected outputs, and the offline replay patch are excluded from this directory.
- **Write-Scope Enforcement**: Any modification outside `src/parser/` (or zero modifications) fails immediately and feeds the exact violation into the next retry attempt.
- **Trusted Worktree Sync**: Valid `src/parser/` changes are applied into a clean `git worktree` branched from `HEAD` to capture a full unified diff (including newly added files) and run verification from the trusted parent runner.

### 4. Deterministic Verification

A **Candidate Patch** must pass all non-LLM checks before reaching the **Patch Judge**:

1. TypeScript typecheck (`tsc --noEmit`).
2. Parser and triage unit tests (`vitest run`).
3. Exact expected-output deep equality (field values and ordering, not merely non-empty counts) across:
   - Baseline legacy v1 fixtures (`fixtures/baseline/`) to guarantee concurrent A/B backward compatibility.
   - Target drifted snapshot (`evals/verification/`).
   - Unseen holdout snapshot (`evals/verification/`) to catch overfitting or hardcoded values.
   - All human-promoted **Eval Cases** (`evals/promoted/`).

Repository-wide quality checks (`npm run check`) additionally enforce Biome lint and formatting (`biome check src tests`) alongside `tsc --noEmit` and the full `vitest run` suite.

### 5. Static Diff Check and Fresh-Context Patch Judge

After **Deterministic Verification** passes, review happens in two explicitly separated stages:

1. **Static Diff Pre-Check (`$0.00`)**: Deterministic diff inspection catching obvious hardcoded strings, deleted legacy selectors, oversized patches, brittle positional `:nth-child` chains, or prohibited `/goto` decoding hacks.
2. **Fresh-Context LLM Patch Judge (`live` mode only)**: Invoked with zero conversation history from the **Repair Agent**. Receives the binary rubric (`evals/judge-rubric.md`), the unified diff, the updated parser and schema source files, and the deterministic verification summary.
   - Output is validated against a strict Zod schema requiring an explicit boolean `passed`, all five named rubric criteria with strict boolean verdicts and non-empty reasons, and `passed === criteria.every(c => c.passed)`.
   - Any missing criterion, non-boolean value, malformed JSON, timeout, or runtime error fails closed.
   - In `replay` mode, the LLM **Patch Judge** is explicitly recorded as `skipped (replay)`—never `PASS`.

### 6. Run Artifacts, Deduplication, Draft PR, and Eval Promotion

- **Durable Run Artifacts**: Every run—success, verification failure, Judge rejection, triage halt, or unhandled provider/publisher exception—writes a durable bundle under `runs/<run-id>/` (`result.json`, `report.md`, and `candidate.patch` when a diff exists) before temporary workspaces are cleaned up, and appends a structured record to `runs/ledger.local.jsonl`. `runs/` is gitignored so local artifacts never pollute commits.
- **Attempt History**: Before retrying or cleaning up, save `attempts/NN/result.json` (feedback received, gate outcomes, command output, fixture results, and Judge reasons) and `candidate.patch`, including rejected or partial edits. Attempts after the first also save `changes-from-previous.patch`, comparing candidates even though each Repair Agent starts from the same baseline. The final bundle includes this history; the PR shows failure reasons and Judge reassessments with collapsible evidence. Historical runs without these records remain explicitly incomplete.
- **Deduplication**: Drift signatures combine the failing contract dimensions with a normalized DOM landmark fingerprint. Deduplication skips a new repair only when an active, surviving candidate (an open PR or retained branch) already exists for that signature—never because of a previously discarded dry run.
- **PR Authoring Skill**: The trusted parent runner reads `.agents/skills/pr/SKILL.md` and renders its first fenced Markdown template using the recorded Candidate Patch and verification evidence. Summary, Evidence, and Merge Danger lead the report; detailed matrices and accounting are collapsible. This is deterministic template rendering, not an additional LLM call. Missing or invalid template slots stop publication.
- **Draft PR Handoff**: Passing `--open-pr` pushes the verified branch and opens a **Draft PR** (`gh pr create --draft`) containing the before/after extraction delta, verification matrix, static check + Patch Judge breakdown, token usage, and rate-based cost estimate.
- **Eval Promotion (`npm run eval:promote`)**: Captures a corrected snapshot into `evals/promoted/` as a draft expected JSON first, requiring explicit human review confirmation (`--confirm-reviewed`) before activating it as a permanent **Eval Case**.

## Token Usage, Cost Estimation, and Budgets

All hardcoded per-call dollar constants are prohibited.

- For `live` runs, provider adapters parse structured JSON output from `codex exec --json` and `claude -p --output-format json` to extract the model identifier, uncached input tokens, cached input tokens, and output tokens across every **Repair Agent** and **Patch Judge** call (including retries).
- Estimated model cost is calculated transparently from configured per-million-token rates:

  `cost_usd = sum((uncached_input_tokens * input_rate + cached_input_tokens * cached_rate + output_tokens * output_rate) / 1_000_000)`

- Reports record the exact model names, token counts, and rate table used. Unavailable usage is reported explicitly as `unknown` rather than guessed; zero model calls always report `$0.00`.
- Budget enforcement is documented accurately as a **pre-attempt cost ceiling** (`maxCostUsd` checked before starting each retry based on accumulated known cost), paired with `maxRetries` and per-call `timeoutMs`.

## Repository Layout

```text
├── GLOSSARY.md
├── README.md
├── docs/
│   ├── design.md
│   └── adr/
├── evals/
│   ├── judge-rubric.md
│   ├── verification/         # Hidden expected outputs & holdout snapshots
│   └── promoted/             # Human-reviewed permanent Eval Cases
├── fixtures/
│   ├── baseline/             # Legacy v1 & optional-field healthy snapshots
│   └── scenarios/            # Drift, access block, unsupported redirect, unknown
├── src/
│   ├── schema/               # Extraction Contract (Zod schemas)
│   ├── parser/               # Google SERP parser & ordered fallback selectors
│   └── loop/                 # Triage, staging/worktree sandbox, providers, judge, handoff, CLI
└── tests/
```
