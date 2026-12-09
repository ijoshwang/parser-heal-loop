# Staged Workspace Isolation With Trusted Parent Verification

During live repair, the **Repair Agent** runs inside a minimal temporary staging directory containing only the parser, schema, baseline tests, baseline v1 fixtures, and build metadata—excluding `evals/verification/` (holdout snapshots and target expected outputs), `evals/promoted/`, the offline replay patch, and `.git` history. Valid `src/parser/` edits are then synced into a clean `git worktree` and verified by the trusted parent process against the full hidden verification suite.

## Considered Options

- **Direct execution in a full `git worktree`**: Simpler setup, but leaves holdout HTML, expected JSON answers, and the prewritten replay patch directly readable inside the agent's working directory.
- **Container or VM sandboxing (Docker / Firecracker)**: Stronger OS-level isolation against adversarial processes, but adds heavy local setup friction and CI complexity disproportionate to a single-repo CLI tool.

## Consequences

- Prevents straightforward and accidental answer leakage (such as grepping holdout fixtures, reading expected JSONs, or copying the replay solution) during live agent runs while keeping `git diff` and branch creation clean.
- **Boundary limitation**: This is workspace hygiene against context and same-directory leakage, not a hardened OS security boundary against a malicious local process; CLI-level sandboxing (such as Codex `--sandbox workspace-write`) provides the primary filesystem restriction when available.
