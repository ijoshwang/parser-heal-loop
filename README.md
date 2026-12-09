# parser-heal-loop

A bounded engineering workflow for diagnosing HTML **Layout Drift** on structured search result parsers, verifying **Candidate Patches** against regression and holdout suites, and handing reviewable Draft PRs and **Run Artifacts** to a human maintainer.

When an upstream search results page changes its DOM structure, HTTP collection still returns `200 OK` while structured extraction silently drops fields or returns malformed values. `parser-heal-loop` filters out non-parser incidents before spending model tokens, isolates the **Repair Agent** from hidden verification answers, enforces exact expected-output verification plus an independent **Patch Judge**, and never merges to `main` automatically.

## Architecture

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

- **Zero-LLM 5-Way Triage (`healthy | blocked | unsupported | drift | unknown`)**: Halts CAPTCHA walls (`blocked`), encrypted `/goto?url=` links (`unsupported`), and unrecognized error pages (`unknown`) at `$0.00` model cost. Legitimate optional omissions (missing snippets, no AI Overview, final page without `next_url`) pass as `healthy`.
- **Staged Workspace Isolation**: The **Repair Agent** edits only `src/parser/` inside a minimal temporary directory excluding `.git`, `evals/verification/` (holdout pages and expected JSONs), `evals/promoted/`, and `src/loop/replay-fixture.ts`.
- **Two-Gate Verification**:
  1. **Deterministic Verification**: `tsc --noEmit`, unit tests, and exact deep-equality expected-output assertions across baseline v1 fixtures, the target drifted snapshot, an unseen holdout snapshot, and promoted **Eval Cases**.
  2. **Static Diff Pre-Check + Fresh-Context Patch Judge**: Zero-cost static diff checks followed (in live mode) by an independent LLM **Patch Judge** validated against a strict 5-criterion Zod schema.
- **Durable Run Artifacts & Transparent Cost Accounting**: Every run writes `runs/<run-id>/{result.json,report.md,candidate.patch}` and appends to `runs/ledger.local.jsonl`. Live runs parse real model token usage (`uncached_input`, `cached_input`, `output`) and compute rate-based cost estimates without hardcoded per-call constants.

See [docs/design.md](docs/design.md), [GLOSSARY.md](GLOSSARY.md), and [docs/adr/](docs/adr/) for full design and architecture decisions.

## Quickstart (Offline Replay)

Run typecheck, unit tests, and the offline replay suite (zero LLM calls, `$0.00`):

```sh
npm install
npm run check
npm run loop:replay
```

> **Note on `replay` vs `live`:** `replay` exercises the full orchestration, staged workspace isolation, exact **Deterministic Verification**, static diff pre-check, and **Run Artifact** pipeline using a predefined patch. In `replay` mode, the LLM **Patch Judge** is explicitly recorded as `skipped`.

## Running with a Live Coding Agent

With the Codex CLI (`codex`) or Claude Code (`claude`) installed and authenticated locally:

```sh
npm run loop:run -- --fixture fixtures/scenarios/google-v2-layout-drift.html --mode codex --print-pr
npm run loop:run -- --fixture fixtures/scenarios/google-v2-layout-drift.html --mode claude --print-pr
```

Pass `--open-pr` to push the verified branch and open a **Draft PR** via `gh pr create --draft` for human review, or `--keep-branch` to retain the verified local branch without pushing. Optional flags include `--model <name>`, `--judge-model <name>`, `--max-retries <int>`, and `--max-cost-usd <number>`.

See [PR #2](https://github.com/ijoshwang/parser-heal-loop/pull/2) for a live Draft PR generated end-to-end by `codex` (isolated **Repair Agent**, exact **Deterministic Verification**, static diff pre-check, and fresh-context LLM **Patch Judge**).

## Reviewable PR Bodies

The parent runner reads the first Markdown template in the repository-local
[PR skill](.agents/skills/pr/SKILL.md) for every Candidate Patch report. It fills
**Summary**, **Evidence**, and **Merge Danger** from the actual diff and recorded
verification results, with detailed checks and usage in collapsible sections.
This uses the same body for `report.md`, `--print-pr`, and Draft PR publication,
without another model call. The skill stays outside the Repair Agent workspace.

Edit the skill's template to change the report layout. Preserve its three named
slots; invalid templates stop handoff with a diagnostic. Skipped checks, missing
expected outputs, unknown costs, and unavailable retry history remain explicit.

## Promoting Human-Reviewed Eval Cases

When a human reviewer refines a patch for a new edge case, promote that **SERP Snapshot** into `evals/promoted/` in two explicit steps:

```sh
# 1. Capture snapshot and generate draft expected JSON (ignored by verification until reviewed)
npm run eval:promote -- --html <snapshot.html> --name <slug>

# 2. Inspect/edit evals/promoted/<slug>.draft.expected.json, then activate it
npm run eval:promote -- --html <snapshot.html> --name <slug> --confirm-reviewed
```
