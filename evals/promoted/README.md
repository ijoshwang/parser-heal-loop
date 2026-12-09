# Promoted Eval Cases

This directory holds human-reviewed **Eval Cases** permanently enforced by **Deterministic Verification**.

Promotion is a two-step workflow so unreviewed parser output is never auto-blessed as ground truth:

1. **Generate a draft expected JSON:**
   ```sh
   npm run eval:promote -- --html <snapshot.html> --name <slug>
   ```
   This copies the snapshot to `evals/promoted/<slug>.html` and writes `evals/promoted/<slug>.draft.expected.json`. Draft files are ignored by **Deterministic Verification**.

2. **Inspect and confirm after human review:**
   Review (and edit if needed) `evals/promoted/<slug>.draft.expected.json`, then activate it:
   ```sh
   npm run eval:promote -- --html <snapshot.html> --name <slug> --confirm-reviewed
   ```
   This validates the reviewed JSON against the **Extraction Contract** and promotes it to `evals/promoted/<slug>.expected.json`, making it permanently enforced on every `npm run check` and repair verification run.
