import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { REPLAY_PATCHED_PARSER, REPLAY_PATCHED_SELECTORS } from "./replay-fixture.js";

export type ProviderMode = "replay" | "codex" | "claude";

export interface ActorContext {
  worktreePath: string;
  prunedHtml: string;
  violations: string[];
  previousFailures: string[];
  attempt: number;
}

export interface ActorRunResult {
  provider: string;
  estimatedCostUsd: number;
  notes: string;
}

export interface HealingActorAdapter {
  readonly name: string;
  run(ctx: ActorContext): ActorRunResult;
}

export interface LlmJudgeAdapter {
  readonly name: string;
  audit(prompt: string): { rawOutput: string; estimatedCostUsd: number };
}

export interface ProviderBundle {
  actor: HealingActorAdapter;
  llmJudge: LlmJudgeAdapter | null;
}

export function buildActorPrompt(ctx: ActorContext): string {
  const retryBlock =
    ctx.previousFailures.length > 0
      ? `\nPrevious attempt failed verification with these exact errors:\n${ctx.previousFailures.map((f) => `- ${f}`).join("\n")}\nFix every item above.\n`
      : "";

  return [
    "You are an autonomous SERP parser healing agent running inside an isolated git worktree.",
    "",
    "HARD CONSTRAINTS:",
    "1. You may ONLY edit files inside `src/parser/` (`src/parser/selectors.ts` and `src/parser/google-serp.ts`).",
    "2. Do NOT edit `src/schema/`, `tests/`, `fixtures/`, `evals/`, or `.github/` (edits outside `src/parser/` fail Tamper Guard immediately).",
    "3. APPEND new selectors as fallbacks rather than deleting v1 selectors (concurrent Google A/B rollout invariant).",
    "4. Unwrap `/url?q=<encoded>` redirect links cleanly using `URL` parsing. Never attempt to decode encrypted `/goto?url=` tokens.",
    "5. Never hardcode query text, titles, or fixture strings.",
    "",
    "DETECTED COVERAGE VIOLATIONS:",
    ...ctx.violations.map((v) => `- ${v}`),
    retryBlock,
    "PRUNED SERP HTML SKELETON:",
    "```html",
    ctx.prunedHtml,
    "```",
  ].join("\n");
}

function runCodexCli(args: string[], prompt: string, cwd?: string, timeout = 180_000): string {
  return execFileSync("codex", args, {
    cwd,
    input: prompt,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout,
  });
}

function runClaudeCli(args: string[], cwd?: string, timeout = 180_000): string {
  return execFileSync("claude", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
  });
}

export const replayActorAdapter: HealingActorAdapter = {
  name: "replay",
  run(ctx: ActorContext): ActorRunResult {
    writeFileSync(path.join(ctx.worktreePath, "src/parser/selectors.ts"), REPLAY_PATCHED_SELECTORS, "utf8");
    writeFileSync(path.join(ctx.worktreePath, "src/parser/google-serp.ts"), REPLAY_PATCHED_PARSER, "utf8");
    return {
      provider: "replay",
      estimatedCostUsd: 0.04,
      notes: "Deterministic replay patch (appends v2 fallback selectors + /url?q= unwrapper)",
    };
  },
};

export const codexActorAdapter: HealingActorAdapter = {
  name: "codex",
  run(ctx: ActorContext): ActorRunResult {
    runCodexCli(
      ["exec", "--ephemeral", "--sandbox", "workspace-write", "--color", "never", "-"],
      buildActorPrompt(ctx),
      ctx.worktreePath,
      180_000,
    );
    return {
      provider: "codex",
      estimatedCostUsd: 0.06,
      notes: "Headless `codex exec --ephemeral --sandbox workspace-write`",
    };
  },
};

export const claudeActorAdapter: HealingActorAdapter = {
  name: "claude",
  run(ctx: ActorContext): ActorRunResult {
    runClaudeCli(
      ["-p", "--permission-mode", "acceptEdits", "--allowedTools", "Read,Edit,Write", buildActorPrompt(ctx)],
      ctx.worktreePath,
      180_000,
    );
    return {
      provider: "claude",
      estimatedCostUsd: 0.08,
      notes: "Headless `claude -p --allowedTools Read,Edit,Write`",
    };
  },
};

export const codexJudgeAdapter: LlmJudgeAdapter = {
  name: "codex",
  audit(prompt: string): { rawOutput: string; estimatedCostUsd: number } {
    const rawOutput = runCodexCli(
      ["exec", "--ephemeral", "--sandbox", "read-only", "--color", "never", "-"],
      prompt,
      undefined,
      120_000,
    );
    return { rawOutput, estimatedCostUsd: 0.02 };
  },
};

export const claudeJudgeAdapter: LlmJudgeAdapter = {
  name: "claude",
  audit(prompt: string): { rawOutput: string; estimatedCostUsd: number } {
    const rawOutput = runClaudeCli(["-p", "--tools", "", prompt], undefined, 120_000);
    return { rawOutput, estimatedCostUsd: 0.02 };
  },
};

export function createProviderAdapters(mode: ProviderMode): ProviderBundle {
  if (mode === "codex") {
    return { actor: codexActorAdapter, llmJudge: codexJudgeAdapter };
  }
  if (mode === "claude") {
    return { actor: claudeActorAdapter, llmJudge: claudeJudgeAdapter };
  }
  return { actor: replayActorAdapter, llmJudge: null };
}
