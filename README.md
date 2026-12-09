# parser-heal-loop

A demo of an AI repair loop: detect an HTML parser failure, generate a Candidate Patch, verify it, and hand a Draft PR to a human reviewer.

The example uses saved Google-style search pages. When their layout changes, the parser can lose Organic Results, AI Overview, or Pagination even though the page loaded successfully. This project demonstrates the repair workflow; collection and deployment are outside its scope.

## Run the demo

From a Git checkout with Node.js 22+:

```sh
npm ci
npm run check
npm run loop:replay
```

Replay runs the supplied scenarios using a predefined patch, with no model calls. The LLM Patch Judge is marked as skipped. Inspect the console outcomes and the reports in `runs/<run-id>/`; a Candidate Patch is saved as `candidate.patch`.

## Run with a coding agent

Install and authenticate Codex CLI or Claude Code, then run:

```sh
npm run loop:run -- \
  --fixture fixtures/scenarios/google-v2-layout-drift.html \
  --mode codex --print-pr
```

Use `--mode claude` for Claude Code. By default, results stay local. Add `--open-pr` to push the verified branch and create a Draft PR; this requires authenticated `gh` and repository write access. Merging remains a human decision.

See an [example generated PR](https://github.com/ijoshwang/parser-heal-loop/pull/2). For model, retry, and budget options, run `npm run loop:run -- --help`.

## How it works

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

TypeScript coordinates the loop; Cheerio parses HTML and Zod checks the output schema. The Repair Agent works in a separate workspace, and only parser changes are accepted.

Verification compares outputs with the supplied baseline, target, and holdout expectations. Static checks and an independent LLM Patch Judge review the patch before handoff. PR bodies follow the repository's [PR skill](.agents/skills/pr/SKILL.md), showing the change, evidence, and merge risks.

For details, see the [design](docs/design.md), [architecture decisions](docs/adr/), [glossary](GLOSSARY.md), and [human-reviewed Eval Case workflow](evals/promoted/README.md).
