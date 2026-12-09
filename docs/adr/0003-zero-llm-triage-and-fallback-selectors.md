# Zero-LLM 5-Way Triage Circuit Breakers and Append-Only Fallback Selectors

Every **SERP Snapshot** passes through a deterministic, zero-LLM triage stage producing one of five verdicts (`healthy`, `blocked`, `unsupported`, `drift`, `unknown`) before any model is invoked, and all selector updates in `src/parser/selectors.ts` append new selectors as ordered fallbacks rather than replacing legacy selectors. Only snapshots that fail the **Extraction Contract** while showing positive SERP document landmarks enter the **Repair Loop**.

## Considered Options

- **Route all extraction failures to the Repair Agent**: Wastes model tokens on CAPTCHA walls, HTTP 500 error pages, and encrypted `/goto?url=` redirects, and risks prompting the agent to invent unsafe or bogus parser workarounds.
- **Replace legacy CSS selectors in place**: Breaks extraction for concurrent upstream A/B cohorts whenever a search engine rolls out new markup gradually rather than atomically.

## Consequences

- Non-parser incidents (`blocked`, `unsupported`, `unknown`) fail closed immediately at `$0.00` model cost with explicit escalation diagnostics.
- Legitimate optional omissions (such as pages without an AI Overview, final pages without pagination `next_url`, or individual organic results without a snippet) do not trigger false-positive **Layout Drift**.
- Legacy v1 fixtures remain permanently enforced in **Deterministic Verification** so appended fallback chains never silently regress older cohorts.
