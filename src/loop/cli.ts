import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatCostUsd } from "./cost";
import type { LoopFinalStatus } from "./handoff";
import { runRepairLoop } from "./orchestrator";
import type { ProviderMode } from "./providers";

export interface ParsedCliArgs {
  suite?: "replay";
  fixture: string;
  mode: ProviderMode;
  model?: string;
  judgeModel?: string;
  maxRetries?: number;
  maxCostUsd?: number;
  openPr: boolean;
  keepBranch: boolean;
  ignoreDedup: boolean;
  printPr: boolean;
  help: boolean;
}

const VALID_MODES = new Set<ProviderMode>(["replay", "codex", "claude"]);

export const CLI_USAGE = [
  "Usage: npm run loop:run -- [options]",
  "",
  "Options:",
  "  --fixture <path>         SERP Snapshot HTML path (default: fixtures/scenarios/google-v2-layout-drift.html)",
  "  --mode <mode>            Provider mode: replay | codex | claude (default: replay)",
  "  --model <name>           Model override for Repair Agent (live modes)",
  "  --judge-model <name>     Model override for Patch Judge (live modes)",
  "  --max-retries <int>      Maximum repair attempts (positive integer, default: 2)",
  "  --max-cost-usd <number>  Pre-attempt cost ceiling in USD (positive number, default: 0.25)",
  "  --open-pr                Commit, push, and open a Draft PR via gh CLI",
  "  --keep-branch            Retain the verified local branch after completion",
  "  --ignore-dedup           Skip active drift-signature deduplication check",
  "  --print-pr               Print the full Markdown PR/report body to stdout",
  "  --suite replay           Run the full offline replay suite across all triage scenarios",
  "  --help                   Show this help message",
].join("\n");

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const result: ParsedCliArgs = {
    fixture: "fixtures/scenarios/google-v2-layout-drift.html",
    mode: "replay",
    openPr: false,
    keepBranch: false,
    ignoreDedup: false,
    printPr: false,
    help: false,
  };

  const readValue = (flag: string, index: number): string => {
    const val = argv[index + 1];
    if (!val || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token) {
      continue;
    }

    switch (token) {
      case "--help":
      case "-h":
        result.help = true;
        break;
      case "--fixture":
        result.fixture = readValue(token, i);
        i++;
        break;
      case "--mode": {
        const val = readValue(token, i);
        if (!VALID_MODES.has(val as ProviderMode)) {
          throw new Error(`Invalid --mode "${val}". Expected one of: replay, codex, claude`);
        }
        result.mode = val as ProviderMode;
        i++;
        break;
      }
      case "--model":
        result.model = readValue(token, i);
        i++;
        break;
      case "--judge-model":
        result.judgeModel = readValue(token, i);
        i++;
        break;
      case "--max-retries": {
        const raw = readValue(token, i);
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error(`Invalid --max-retries "${raw}". Must be a positive integer.`);
        }
        result.maxRetries = parsed;
        i++;
        break;
      }
      case "--max-cost-usd": {
        const raw = readValue(token, i);
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`Invalid --max-cost-usd "${raw}". Must be a positive number.`);
        }
        result.maxCostUsd = parsed;
        i++;
        break;
      }
      case "--suite": {
        const val = readValue(token, i);
        if (val !== "replay") {
          throw new Error(`Invalid --suite "${val}". Only "replay" is supported.`);
        }
        result.suite = "replay";
        i++;
        break;
      }
      case "--open-pr":
        result.openPr = true;
        break;
      case "--keep-branch":
        result.keepBranch = true;
        break;
      case "--ignore-dedup":
        result.ignoreDedup = true;
        break;
      case "--print-pr":
        result.printPr = true;
        break;
      default:
        throw new Error(`Unknown argument: ${token}`);
    }
  }

  return result;
}

function printScenarioResult(label: string, outcome: ReturnType<typeof runRepairLoop>): void {
  const { entry } = outcome;
  const prunedLine =
    entry.prunedChars > 0
      ? `${entry.rawChars} -> ${entry.prunedChars} chars (~${entry.approxContextTokensBefore} -> ~${entry.approxContextTokensAfter} approx. tokens, -${entry.contextReductionPct}%)`
      : `skipped (${entry.rawChars} raw chars; zero-LLM short-circuit)`;

  const staticLabel =
    entry.staticCheckPassed === null ? "n/a" : entry.staticCheckPassed ? "PASS" : "FAIL";
  const llmLabel = entry.llmJudgeStatus ?? "n/a";

  console.log(`\n=== ${label} ===`);
  console.log(`Snapshot:       ${entry.fixture}`);
  console.log(`Triage Verdict: ${entry.verdict} (signature: ${entry.driftSignature})`);
  console.log(`DOM Pruned:     ${prunedLine}`);
  console.log(
    `Execution:      mode=${entry.mode} attempts=${entry.attempts} cost=${formatCostUsd(entry.estimatedCostUsd)} static=${staticLabel} llmJudge=${llmLabel}`,
  );
  console.log(`Final Status:   ${entry.finalStatus}`);
  console.log(`Run Artifact:   ${path.relative(process.cwd(), outcome.artifactDir)}`);
  console.log(`Summary:        ${entry.summary}`);
  if (outcome.prTitle) {
    console.log(`PR Title:       ${outcome.prTitle}`);
  }
  if (outcome.escalationReport) {
    console.log(outcome.escalationReport);
  }
}

function main(): void {
  let args: ParsedCliArgs;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(`\n${CLI_USAGE}`);
    process.exit(2);
  }

  if (args.help) {
    console.log(CLI_USAGE);
    return;
  }

  const repoRoot = process.cwd();

  if (args.suite === "replay") {
    const scenarios: Array<{
      label: string;
      file: string;
      expectedStatuses: LoopFinalStatus[];
    }> = [
      {
        label: "Scenario 1: Baseline Healthy SERP (v1)",
        file: "fixtures/baseline/google-v1-healthy.html",
        expectedStatuses: ["HEALTHY_NOOP"],
      },
      {
        label:
          "Scenario 2: Baseline Optional Fields (No AI Overview / Final Page / Missing Snippet)",
        file: "fixtures/baseline/google-v1-optional-fields.html",
        expectedStatuses: ["HEALTHY_NOOP"],
      },
      {
        label: "Scenario 3: Access Block / CAPTCHA (Zero-LLM Circuit Breaker)",
        file: "fixtures/scenarios/google-v3-access-block.html",
        expectedStatuses: ["HALTED_BLOCKED"],
      },
      {
        label: "Scenario 4: Unsupported /goto Redirect (Zero-LLM Circuit Breaker)",
        file: "fixtures/scenarios/google-v4-unsupported-redirect.html",
        expectedStatuses: ["HALTED_UNSUPPORTED"],
      },
      {
        label: "Scenario 5: Unknown Error Page (Zero-LLM Fail-Closed)",
        file: "fixtures/scenarios/google-v5-unknown-error.html",
        expectedStatuses: ["HALTED_UNKNOWN"],
      },
      {
        label:
          "Scenario 6: Google Layout Drift (Staged Repair + Exact Verification + Static Check)",
        file: "fixtures/scenarios/google-v2-layout-drift.html",
        expectedStatuses: ["CANDIDATE_READY", "HEALTHY_NOOP"],
      },
    ];

    let mismatches = 0;
    for (const scenario of scenarios) {
      const outcome = runRepairLoop({
        repoRoot,
        fixturePath: path.join(repoRoot, scenario.file),
        mode: "replay",
        ignoreDedup: true,
      });
      printScenarioResult(scenario.label, outcome);
      if (!scenario.expectedStatuses.includes(outcome.entry.finalStatus)) {
        mismatches++;
        console.error(
          `Replay mismatch: ${scenario.label}: expected ${scenario.expectedStatuses.join(" or ")}, got ${outcome.entry.finalStatus}`,
        );
      }
    }
    console.log(
      `\nReplay suite: ${mismatches === 0 ? "PASS" : "FAIL"} (${scenarios.length - mismatches}/${scenarios.length} scenarios matched)`,
    );
    if (mismatches > 0) {
      process.exitCode = 1;
    }
    return;
  }

  const outcome = runRepairLoop({
    repoRoot,
    fixturePath: path.resolve(repoRoot, args.fixture),
    mode: args.mode,
    model: args.model,
    judgeModel: args.judgeModel,
    maxRetries: args.maxRetries,
    maxCostUsd: args.maxCostUsd,
    openPr: args.openPr,
    keepBranch: args.keepBranch,
    ignoreDedup: args.ignoreDedup,
  });

  printScenarioResult(`Single Run (${args.fixture})`, outcome);
  if (outcome.prBody && args.printPr) {
    console.log("\n--- PR BODY ---\n");
    console.log(outcome.prBody);
  }
  if (outcome.entry.finalStatus === "ESCALATED_FAIL_CLOSED") {
    process.exit(1);
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
