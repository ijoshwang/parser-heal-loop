import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { calculateUsageCostUsd, type ModelCallMetrics, type TokenUsage } from "./cost";
import { REPLAY_PATCHED_PARSER, REPLAY_PATCHED_SELECTORS } from "./replay-fixture";

export type ProviderMode = "replay" | "codex" | "claude";

export interface RepairAgentContext {
  workspacePath: string;
  prunedHtml: string;
  violations: string[];
  previousFailures: string[];
  attempt: number;
}

export interface RepairAgentRunResult extends ModelCallMetrics {
  provider: string;
  notes: string;
}

export interface RepairAgentAdapter {
  readonly name: string;
  run(ctx: RepairAgentContext): RepairAgentRunResult;
}

export interface LlmJudgeAuditResult extends ModelCallMetrics {
  rawOutput: string;
}

export interface LlmJudgeAdapter {
  readonly name: string;
  audit(prompt: string, outputSchema?: Record<string, unknown>): LlmJudgeAuditResult;
}

export interface ProviderBundle {
  repairAgent: RepairAgentAdapter;
  llmJudge: LlmJudgeAdapter | null;
}

export interface ProviderOptions {
  model?: string;
  judgeModel?: string;
  timeoutMs?: number;
}

export interface ParsedCliResponse {
  text: string;
  model: string | null;
  usage: TokenUsage | null;
}

/**
 * Parses JSONL output from `codex exec --json`.
 * OpenAI/Codex reports `input_tokens` inclusive of `cached_input_tokens`, so
 * uncached input tokens are computed as `max(0, input_tokens - cached_input_tokens)`
 * to avoid double-counting.
 */
export function parseCodexJsonlOutput(
  stdout: string,
  fallbackModel: string | null = null,
): ParsedCliResponse {
  let model: string | null = fallbackModel;
  let uncachedInputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let sawUsage = false;
  let lastMessage = "";

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) {
      continue;
    }

    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (typeof event.model === "string" && event.model.trim().length > 0) {
      model = event.model.trim();
    }

    const item = event.item as Record<string, unknown> | undefined;
    if (item && typeof item === "object") {
      if (typeof item.model === "string" && item.model.trim().length > 0) {
        model = item.model.trim();
      }
      if (item.type === "agent_message") {
        if (typeof item.text === "string" && item.text.trim().length > 0) {
          lastMessage = item.text.trim();
        } else if (Array.isArray(item.content)) {
          const joined = item.content
            .map((part) =>
              typeof part === "object" && part !== null && "text" in part
                ? String((part as { text?: unknown }).text ?? "")
                : "",
            )
            .join("")
            .trim();
          if (joined) {
            lastMessage = joined;
          }
        }
      }
    }

    const usageObj = event.usage as Record<string, unknown> | undefined;
    if (usageObj && typeof usageObj === "object") {
      const totalInput = Number(usageObj.input_tokens ?? 0);
      const cached = Number(usageObj.cached_input_tokens ?? 0);
      const output = Number(usageObj.output_tokens ?? 0);
      if (Number.isFinite(totalInput) && Number.isFinite(cached) && Number.isFinite(output)) {
        sawUsage = true;
        uncachedInputTokens += Math.max(0, totalInput - cached);
        cachedInputTokens += Math.max(0, cached);
        outputTokens += Math.max(0, output);
      }
    }
  }

  return {
    text: lastMessage || stdout.trim(),
    model,
    usage: sawUsage
      ? {
          uncachedInputTokens,
          cachedInputTokens,
          outputTokens,
        }
      : null,
  };
}

/**
 * Parses JSON output from `claude -p --output-format json`.
 * Anthropic reports `input_tokens` separate from `cache_read_input_tokens`.
 */
export function parseClaudeJsonOutput(
  stdout: string,
  fallbackModel: string | null = null,
): ParsedCliResponse {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { text: "", model: fallbackModel, usage: null };
  }

  let payload: Record<string, unknown> | null = null;
  try {
    payload = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    // Fallback if CLI emitted JSONL lines; take the last parseable result object.
    for (const line of trimmed.split("\n").reverse()) {
      const candidate = line.trim();
      if (!candidate.startsWith("{")) {
        continue;
      }
      try {
        payload = JSON.parse(candidate) as Record<string, unknown>;
        break;
      } catch {}
    }
  }

  if (!payload) {
    return { text: trimmed, model: fallbackModel, usage: null };
  }

  const text = typeof payload.result === "string" ? payload.result : trimmed;
  let model: string | null = fallbackModel;

  const modelUsage = payload.modelUsage as Record<string, Record<string, unknown>> | undefined;
  if (modelUsage && typeof modelUsage === "object") {
    const entries = Object.entries(modelUsage);
    if (entries.length > 0) {
      const firstEntry = entries[0];
      if (firstEntry?.[0]) {
        model = firstEntry[0];
      }
      let uncachedInputTokens = 0;
      let cachedInputTokens = 0;
      let outputTokens = 0;
      for (const [, stats] of entries) {
        uncachedInputTokens +=
          Number(stats.inputTokens ?? 0) + Number(stats.cacheCreationInputTokens ?? 0);
        cachedInputTokens += Number(stats.cacheReadInputTokens ?? 0);
        outputTokens += Number(stats.outputTokens ?? 0);
      }
      return {
        text,
        model,
        usage: { uncachedInputTokens, cachedInputTokens, outputTokens },
      };
    }
  }

  const usageObj = payload.usage as Record<string, unknown> | undefined;
  if (usageObj && typeof usageObj === "object") {
    const uncachedInputTokens =
      Number(usageObj.input_tokens ?? 0) + Number(usageObj.cache_creation_input_tokens ?? 0);
    const cachedInputTokens = Number(usageObj.cache_read_input_tokens ?? 0);
    const outputTokens = Number(usageObj.output_tokens ?? 0);
    return {
      text,
      model: typeof payload.model === "string" ? payload.model : model,
      usage: { uncachedInputTokens, cachedInputTokens, outputTokens },
    };
  }

  return {
    text,
    model: typeof payload.model === "string" ? payload.model : model,
    usage: null,
  };
}

export function buildRepairAgentPrompt(ctx: RepairAgentContext): string {
  const retryBlock =
    ctx.previousFailures.length > 0
      ? `\nPrevious attempt failed verification with these exact errors:\n${ctx.previousFailures.map((f) => `- ${f}`).join("\n")}\nFix every item above.\n`
      : "";

  return [
    "You are a Repair Agent fixing HTML layout drift inside an isolated workspace.",
    "",
    "HARD CONSTRAINTS:",
    "1. You may ONLY edit files inside `src/parser/` (`src/parser/selectors.ts` and `src/parser/google-serp.ts`).",
    "2. Do NOT edit `src/schema/`, `tests/`, `fixtures/`, `package.json`, or `tsconfig.json` (any change outside `src/parser/` fails write-scope enforcement immediately).",
    "3. APPEND new selectors as ordered fallbacks rather than deleting legacy v1 selectors (concurrent A/B cohort invariant).",
    "4. Unwrap explicit `/url?q=<encoded>` redirect links cleanly using `URL` parsing. Never attempt to decode encrypted `/goto?url=` tokens.",
    "5. Never hardcode query text, titles, domains, or fixture strings.",
    "6. Keep `snippet` as `string | null` (returning `null` when an organic result has no snippet).",
    "",
    "DETECTED EXTRACTION CONTRACT VIOLATIONS:",
    ...ctx.violations.map((v) => `- ${v}`),
    retryBlock,
    "PRUNED SERP HTML SKELETON:",
    "```html",
    ctx.prunedHtml,
    "```",
  ].join("\n");
}

function readStreamField(err: unknown, field: "stdout" | "stderr"): string {
  if (typeof err !== "object" || err === null || !(field in err)) {
    return "";
  }
  const value = (err as Record<string, unknown>)[field];
  if (typeof value === "string") {
    return value.trim();
  }
  if (Buffer.isBuffer(value)) {
    return value.toString("utf8").trim();
  }
  return "";
}

function extractTurnFailedDiagnostic(stdout: string): string | null {
  let lastDiagnostic: string | null = null;

  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) {
      continue;
    }
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (event.type === "turn.failed" || event.type === "error") {
      const errObj = event.error;
      if (
        typeof errObj === "object" &&
        errObj !== null &&
        typeof (errObj as { message?: unknown }).message === "string"
      ) {
        const msg = (errObj as { message: string }).message.trim();
        if (msg) {
          lastDiagnostic = msg;
        }
      } else if (typeof errObj === "string" && errObj.trim()) {
        lastDiagnostic = errObj.trim();
      } else if (typeof event.message === "string" && event.message.trim()) {
        lastDiagnostic = event.message.trim();
      }
    } else if (event.is_error === true) {
      if (typeof event.result === "string" && event.result.trim()) {
        lastDiagnostic = event.result.trim();
      } else if (typeof event.error === "string" && event.error.trim()) {
        lastDiagnostic = event.error.trim();
      }
    }
  }

  return lastDiagnostic;
}

export function extractCliErrorDiagnostic(cliName: string, err: unknown): string {
  const stdout = readStreamField(err, "stdout");
  const stderr = readStreamField(err, "stderr");

  const structured = stdout ? extractTurnFailedDiagnostic(stdout) : null;
  if (structured) {
    return `${cliName} CLI failed: ${structured.slice(0, 500)}`;
  }

  if (stderr) {
    return `${cliName} CLI failed: ${stderr.slice(0, 500)}`;
  }

  if (stdout) {
    return `${cliName} CLI failed: ${stdout.slice(0, 500)}`;
  }

  const fallback = err instanceof Error ? err.message : String(err);
  return `${cliName} CLI failed: ${fallback}`;
}

function runCodexCli(args: string[], prompt: string, cwd: string, timeoutMs: number): string {
  try {
    return execFileSync("codex", args, {
      cwd,
      input: prompt,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: timeoutMs,
    });
  } catch (err) {
    throw new Error(extractCliErrorDiagnostic("codex", err));
  }
}

function runClaudeCli(args: string[], cwd: string, timeoutMs: number): string {
  try {
    return execFileSync("claude", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
    });
  } catch (err) {
    throw new Error(extractCliErrorDiagnostic("claude", err));
  }
}

export const replayRepairAgentAdapter: RepairAgentAdapter = {
  name: "replay",
  run(ctx: RepairAgentContext): RepairAgentRunResult {
    writeFileSync(
      path.join(ctx.workspacePath, "src/parser/selectors.ts"),
      REPLAY_PATCHED_SELECTORS,
      "utf8",
    );
    writeFileSync(
      path.join(ctx.workspacePath, "src/parser/google-serp.ts"),
      REPLAY_PATCHED_PARSER,
      "utf8",
    );
    return {
      provider: "replay",
      model: null,
      usage: null,
      costUsd: 0,
      rateKey: null,
      rate: null,
      notes:
        "Offline replay patch (appends v2 fallback selectors + /url?q= unwrapper; zero LLM calls)",
    };
  },
};

export function createCodexRepairAgentAdapter(options: ProviderOptions = {}): RepairAgentAdapter {
  const timeoutMs = options.timeoutMs ?? 180_000;
  return {
    name: "codex",
    run(ctx: RepairAgentContext): RepairAgentRunResult {
      const args = [
        "exec",
        "--json",
        "--ephemeral",
        "--skip-git-repo-check",
        "--sandbox",
        "workspace-write",
        "--color",
        "never",
      ];
      if (options.model) {
        args.push("-m", options.model);
      }
      args.push("-");

      const stdout = runCodexCli(args, buildRepairAgentPrompt(ctx), ctx.workspacePath, timeoutMs);
      const parsed = parseCodexJsonlOutput(stdout, options.model ?? null);
      const { costUsd, rateKey, rate } = calculateUsageCostUsd(parsed.model, parsed.usage);
      return {
        provider: "codex",
        model: parsed.model,
        usage: parsed.usage,
        costUsd,
        rateKey,
        rate,
        notes: "Headless `codex exec --json --ephemeral --sandbox workspace-write`",
      };
    },
  };
}

export function createClaudeRepairAgentAdapter(options: ProviderOptions = {}): RepairAgentAdapter {
  const timeoutMs = options.timeoutMs ?? 180_000;
  return {
    name: "claude",
    run(ctx: RepairAgentContext): RepairAgentRunResult {
      const args = [
        "-p",
        "--output-format",
        "json",
        "--permission-mode",
        "acceptEdits",
        "--allowedTools",
        "Read,Edit,Write",
      ];
      if (options.model) {
        args.push("--model", options.model);
      }
      args.push(buildRepairAgentPrompt(ctx));

      const stdout = runClaudeCli(args, ctx.workspacePath, timeoutMs);
      const parsed = parseClaudeJsonOutput(stdout, options.model ?? null);
      const { costUsd, rateKey, rate } = calculateUsageCostUsd(parsed.model, parsed.usage);
      return {
        provider: "claude",
        model: parsed.model,
        usage: parsed.usage,
        costUsd,
        rateKey,
        rate,
        notes: "Headless `claude -p --output-format json --allowedTools Read,Edit,Write`",
      };
    },
  };
}

export function createCodexJudgeAdapter(options: ProviderOptions = {}): LlmJudgeAdapter {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const model = options.judgeModel ?? options.model;
  return {
    name: "codex",
    audit(prompt: string, outputSchema?: Record<string, unknown>): LlmJudgeAuditResult {
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), "parser-repair-judge-"));
      try {
        const args = [
          "exec",
          "--json",
          "--ephemeral",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "--color",
          "never",
        ];
        if (outputSchema) {
          const schemaPath = path.join(tmpDir, "judge-schema.json");
          writeFileSync(schemaPath, JSON.stringify(outputSchema, null, 2), "utf8");
          args.push("--output-schema", schemaPath);
        }
        if (model) {
          args.push("-m", model);
        }
        args.push("-");

        const stdout = runCodexCli(args, prompt, tmpDir, timeoutMs);
        const parsed = parseCodexJsonlOutput(stdout, model ?? null);
        const { costUsd, rateKey, rate } = calculateUsageCostUsd(parsed.model, parsed.usage);
        return {
          rawOutput: parsed.text,
          model: parsed.model,
          usage: parsed.usage,
          costUsd,
          rateKey,
          rate,
        };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  };
}

export function createClaudeJudgeAdapter(options: ProviderOptions = {}): LlmJudgeAdapter {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const model = options.judgeModel ?? options.model;
  return {
    name: "claude",
    audit(prompt: string): LlmJudgeAuditResult {
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), "parser-repair-judge-"));
      try {
        const args = ["-p", "--output-format", "json", "--tools", ""];
        if (model) {
          args.push("--model", model);
        }
        args.push(prompt);

        const stdout = runClaudeCli(args, tmpDir, timeoutMs);
        const parsed = parseClaudeJsonOutput(stdout, model ?? null);
        const { costUsd, rateKey, rate } = calculateUsageCostUsd(parsed.model, parsed.usage);
        return {
          rawOutput: parsed.text,
          model: parsed.model,
          usage: parsed.usage,
          costUsd,
          rateKey,
          rate,
        };
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  };
}

export function createProviderAdapters(
  mode: ProviderMode,
  options: ProviderOptions = {},
): ProviderBundle {
  if (mode === "codex") {
    return {
      repairAgent: createCodexRepairAgentAdapter(options),
      llmJudge: createCodexJudgeAdapter(options),
    };
  }
  if (mode === "claude") {
    return {
      repairAgent: createClaudeRepairAgentAdapter(options),
      llmJudge: createClaudeJudgeAdapter(options),
    };
  }
  return { repairAgent: replayRepairAgentAdapter, llmJudge: null };
}
