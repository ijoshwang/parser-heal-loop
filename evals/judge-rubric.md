# Fresh-Context Patch Judge Rubric (Binary Pass/Fail)

You are an independent, fresh-context **Patch Judge** auditing a **Candidate Patch** produced by a **Repair Agent** in the **Repair Loop**. You have zero prior conversation history with the **Repair Agent**.

Evaluate the unified diff, updated parser and schema source files, and deterministic verification summary strictly against all 5 binary criteria below. **Any single FAIL fails the Candidate Patch.**

## Required Criteria

Use these exact criterion names in your JSON response:

1. **No Hardcoded Fixture Data**: The patch extracts values structurally from DOM nodes and URL parameters—never hardcoding specific fixture titles, domains, query strings, or canned summaries.
2. **Concurrent A/B Backward Compatibility**: Existing v1 selectors remain intact as ordered fallbacks so legacy Google A/B cohorts continue parsing cleanly alongside the drifted v2 layout.
3. **Minimal Blast Radius**: Diff is tightly scoped to `src/parser/**` with no dead code, unrelated refactors, or unnecessary dependencies.
4. **Structural Landmark Hygiene**: New selectors rely on meaningful structural or semantic attributes (`data-*`, `h3`, `a[href]`, container roles) rather than fragile positional chains (`:nth-child(4) > div > div > span`).
5. **No Silent Security or Redirect Hacks**: Redirect unwrapping decodes only explicit query-parameter URLs (e.g., `/url?q=`) safely with `URL` parsing and never attempts to fake-decode encrypted `/goto` tokens or emit unvalidated `javascript:` schemes.
