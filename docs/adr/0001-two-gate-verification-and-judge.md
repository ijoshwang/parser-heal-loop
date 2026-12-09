# Two-Gate Verification: Deterministic Suite Plus Independent Patch Judge

We require every live **Candidate Patch** to pass two separate gates in order: **Deterministic Verification** (typecheck, unit tests, and exact expected-output assertions across legacy, target, holdout, and promoted **Eval Cases**), followed by an independent, fresh-context **Patch Judge** (preceded by a zero-cost static diff pre-check). Neither gate substitutes for the other, and static pre-checks are always recorded separately from LLM **Patch Judge** verdicts.

## Considered Options

- **Coverage checks only**: Fast and deterministic, but easily gamed—a patch that maps snippets into titles or hardcodes query strings can satisfy non-empty count thresholds.
- **Deterministic expected outputs without an LLM Judge**: Proves exact output correctness on known cases, but cannot reliably detect subtle implementation smells such as brittle selector chains, incidental refactors, or unsafe redirect heuristics that happen to pass current fixtures.
- **LLM Judge without exact expected outputs**: Unreliable as a factual oracle; LLMs can approve plausible-looking diffs that silently extract wrong fields or break ordering.

## Consequences

- Deterministic checks own factual correctness and **Regression** prevention; the **Patch Judge** owns implementation-quality and blast-radius auditing.
- Offline `replay` runs execute **Deterministic Verification** and the static diff pre-check, while explicitly marking the LLM **Patch Judge** as skipped rather than passed.
- Any schema violation, missing rubric criterion, timeout, or runtime exception from the **Patch Judge** fails closed and prevents handoff.
