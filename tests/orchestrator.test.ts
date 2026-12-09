import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AttemptRecord } from "../src/loop/attempts";
import { parseCliArgs } from "../src/loop/cli";
import {
  aggregateModelCalls,
  calculateUsageCostUsd,
  MODEL_RATES_USD_PER_MILLION,
} from "../src/loop/cost";
import {
  formatAppliedRatesLine,
  formatTokenUsageLine,
  hasActiveDriftSignature,
} from "../src/loop/handoff";
import { auditPatchDiff, REQUIRED_JUDGE_CRITERIA } from "../src/loop/judge";
import { runRepairLoop } from "../src/loop/orchestrator";
import { promoteEvalCase } from "../src/loop/promote-eval";
import {
  extractCliErrorDiagnostic,
  type LlmJudgeAdapter,
  parseClaudeJsonOutput,
  parseCodexJsonlOutput,
  type RepairAgentAdapter,
  replayRepairAgentAdapter,
} from "../src/loop/providers";
import { createPatchSandbox } from "../src/loop/sandbox";
import { triageSerpHtml } from "../src/loop/triage";

// Keep a known failing starting point even after the production parser learns v2.
vi.mock("../src/parser/selectors", () => import("./fixtures/legacy-selectors"));

const REPO_ROOT = process.cwd();
const V1_HEALTHY = path.join(REPO_ROOT, "fixtures/baseline/google-v1-healthy.html");
const V3_BLOCKED = path.join(REPO_ROOT, "fixtures/scenarios/google-v3-access-block.html");
const V4_UNSUPPORTED = path.join(
  REPO_ROOT,
  "fixtures/scenarios/google-v4-unsupported-redirect.html",
);
const V5_UNKNOWN = path.join(REPO_ROOT, "fixtures/scenarios/google-v5-unknown-error.html");
const RUBRIC_PATH = path.join(REPO_ROOT, "evals/judge-rubric.md");

const SAMPLE_SOURCES = {
  selectorsTs: 'export const GOOGLE_SERP_SELECTORS = { organicCard: ["div.MjjYud"] };',
  parserTs: "export function parseGoogleSerp() {}",
  schemaTs: "export const GoogleSerpSchema = {};",
};

function removeTempDir(dir: string): void {
  if (process.platform === "darwin") {
    execFileSync("/usr/bin/trash", [dir]);
  } else {
    rmSync(dir, { recursive: true, force: true });
  }
}

function withTempRunDir(fn: (tmpDir: string, ledgerPath: string) => void): void {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "parser-repair-test-"));
  try {
    fn(tmpDir, path.join(tmpDir, "ledger.local.jsonl"));
  } finally {
    removeTempDir(tmpDir);
  }
}

function withCommittedRepoCopy(fn: (tmpRepo: string) => void, useLegacySelectors = false): void {
  const tmpRepo = mkdtempSync(path.join(os.tmpdir(), "parser-repair-repo-"));
  try {
    for (const rel of [
      "src",
      "tests",
      "fixtures",
      "evals",
      ".agents",
      "package.json",
      "tsconfig.json",
      ".gitignore",
    ]) {
      const src = path.join(REPO_ROOT, rel);
      if (existsSync(src)) {
        cpSync(src, path.join(tmpRepo, rel), { recursive: true });
      }
    }
    symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(tmpRepo, "node_modules"), "dir");
    if (useLegacySelectors) {
      cpSync(
        path.join(REPO_ROOT, "tests/fixtures/legacy-selectors.ts"),
        path.join(tmpRepo, "src/parser/selectors.ts"),
      );
    }
    execFileSync("git", ["init"], { cwd: tmpRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: tmpRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: tmpRepo,
      stdio: "ignore",
    });
    execFileSync("git", ["add", "-A"], { cwd: tmpRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "snapshot"], { cwd: tmpRepo, stdio: "ignore" });
    fn(tmpRepo);
  } finally {
    removeTempDir(tmpRepo);
  }
}

function withRepairRepo(fn: (repoRoot: string, runsDir: string, ledgerPath: string) => void): void {
  withCommittedRepoCopy((repoRoot) => {
    const target = path.join(repoRoot, "fixtures/scenarios/google-v2-layout-drift.html");
    expect(triageSerpHtml(readFileSync(target, "utf8")).verdict).toBe("drift");
    const runsDir = path.join(repoRoot, "runs");
    fn(repoRoot, runsDir, path.join(runsDir, "ledger.local.jsonl"));
  }, true);
}

function makeValidJudgeJson(allPass = true): string {
  return JSON.stringify({
    passed: allPass,
    criteria: REQUIRED_JUDGE_CRITERIA.map((criterion, idx) => ({
      criterion,
      passed: allPass ? true : idx !== 0,
      reason: allPass
        ? "Verified clean"
        : idx === 0
          ? "Detected hardcoded literal"
          : "Verified clean",
    })),
  });
}

describe("Strict Patch Judge (Static Pre-Check + Fresh-Context LLM Schema)", () => {
  it("rejects hardcoded fixture strings and /goto hacks at $0 before invoking LLM judge", () => {
    let llmCalled = false;
    const fakeLlm: LlmJudgeAdapter = {
      name: "fake-llm",
      audit() {
        llmCalled = true;
        return {
          rawOutput: makeValidJudgeJson(true),
          model: "gpt-5.2",
          usage: null,
          costUsd: null,
          rateKey: null,
          rate: null,
        };
      },
    };

    const badDiff = `diff --git a/src/parser/google-serp.ts b/src/parser/google-serp.ts
+const title = "Google Flights API";
+const decoded = atob("/goto?url=abc");`;

    const verdict = auditPatchDiff({
      rubricPath: RUBRIC_PATH,
      diff: badDiff,
      sourceFiles: SAMPLE_SOURCES,
      verificationSummary: "all passed",
      llmJudge: fakeLlm,
    });

    expect(verdict.passed).toBe(false);
    expect(verdict.staticDiffCheck.passed).toBe(false);
    expect(verdict.llmJudge.status).toBe("skipped");
    expect(llmCalled).toBe(false);
  });

  it("allows defensive /goto rejection guards without false-positive static check failure", () => {
    const defensiveDiff = `diff --git a/src/parser/google-serp.ts b/src/parser/google-serp.ts
+if (url.pathname === "/goto") {
+  return "";
+}`;

    const verdict = auditPatchDiff({
      rubricPath: RUBRIC_PATH,
      diff: defensiveDiff,
      sourceFiles: SAMPLE_SOURCES,
      verificationSummary: "all passed",
      llmJudge: null,
    });

    expect(verdict.staticDiffCheck.passed).toBe(true);
    expect(verdict.llmJudge.status).toBe("skipped");
  });

  it("fails closed on string booleans, missing criteria, inconsistent verdict, and runtime exceptions", () => {
    const cleanDiff = `diff --git a/src/parser/selectors.ts b/src/parser/selectors.ts
+  organicCard: ["div.MjjYud", 'article[data-serp-card="organic-v2"]'],`;

    // 1. String boolean "true" instead of boolean true
    const stringBoolJudge: LlmJudgeAdapter = {
      name: "mock-llm",
      audit() {
        return {
          rawOutput: JSON.stringify({
            passed: "true",
            criteria: REQUIRED_JUDGE_CRITERIA.map((c) => ({
              criterion: c,
              passed: "true",
              reason: "ok",
            })),
          }),
          model: "gpt-5.2",
          usage: null,
          costUsd: null,
          rateKey: null,
          rate: null,
        };
      },
    };
    const r1 = auditPatchDiff({
      rubricPath: RUBRIC_PATH,
      diff: cleanDiff,
      sourceFiles: SAMPLE_SOURCES,
      verificationSummary: "all passed",
      llmJudge: stringBoolJudge,
    });
    expect(r1.passed).toBe(false);
    expect(r1.llmJudge.status).toBe("evaluated");

    // 2. Missing rubric criteria (only 1 of 5)
    const missingCriteriaJudge: LlmJudgeAdapter = {
      name: "mock-llm",
      audit() {
        return {
          rawOutput: JSON.stringify({
            passed: true,
            criteria: [{ criterion: REQUIRED_JUDGE_CRITERIA[0], passed: true, reason: "ok" }],
          }),
          model: "gpt-5.2",
          usage: null,
          costUsd: null,
          rateKey: null,
          rate: null,
        };
      },
    };
    const r2 = auditPatchDiff({
      rubricPath: RUBRIC_PATH,
      diff: cleanDiff,
      sourceFiles: SAMPLE_SOURCES,
      verificationSummary: "all passed",
      llmJudge: missingCriteriaJudge,
    });
    expect(r2.passed).toBe(false);

    // 3. Inconsistent passed=true while a criterion is false
    const inconsistentJudge: LlmJudgeAdapter = {
      name: "mock-llm",
      audit() {
        return {
          rawOutput: JSON.stringify({
            passed: true,
            criteria: REQUIRED_JUDGE_CRITERIA.map((c, idx) => ({
              criterion: c,
              passed: idx !== 2,
              reason: "checked",
            })),
          }),
          model: "gpt-5.2",
          usage: null,
          costUsd: null,
          rateKey: null,
          rate: null,
        };
      },
    };
    const r3 = auditPatchDiff({
      rubricPath: RUBRIC_PATH,
      diff: cleanDiff,
      sourceFiles: SAMPLE_SOURCES,
      verificationSummary: "all passed",
      llmJudge: inconsistentJudge,
    });
    expect(r3.passed).toBe(false);

    // 4. Runtime exception from LLM Judge fails closed cleanly
    const throwingJudge: LlmJudgeAdapter = {
      name: "mock-llm",
      audit() {
        throw new Error("CLI timeout after 120s");
      },
    };
    const r4 = auditPatchDiff({
      rubricPath: RUBRIC_PATH,
      diff: cleanDiff,
      sourceFiles: SAMPLE_SOURCES,
      verificationSummary: "all passed",
      llmJudge: throwingJudge,
    });
    expect(r4.passed).toBe(false);
    expect(r4.llmJudge.status).toBe("evaluated");
    if (r4.llmJudge.status === "evaluated") {
      expect(r4.llmJudge.error).toContain("CLI timeout");
    }
  });
});

describe("Token Usage Parsing & Rate-Based Cost Accounting", () => {
  it("parses codex exec --json without double-counting cached_input_tokens", () => {
    const jsonl = [
      JSON.stringify({ type: "thread.started", thread_id: "t1", model: "gpt-5.3-codex" }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: '{"passed": true}' },
      }),
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 500 },
      }),
    ].join("\n");

    const parsed = parseCodexJsonlOutput(jsonl);
    expect(parsed.model).toBe("gpt-5.3-codex");
    expect(parsed.text).toBe('{"passed": true}');
    expect(parsed.usage).toEqual({
      uncachedInputTokens: 2000,
      cachedInputTokens: 8000,
      outputTokens: 500,
    });

    const cost = calculateUsageCostUsd(parsed.model, parsed.usage);
    // (2000 * 1.75 + 8000 * 0.175 + 500 * 14.0) / 1_000_000 = (3500 + 1400 + 7000) / 1_000_000 = 0.0119
    expect(cost.costUsd).toBeCloseTo(0.0119, 6);
  });

  it("parses claude -p --output-format json and handles unknown model/usage cleanly", () => {
    const stdout = JSON.stringify({
      result: "Done",
      modelUsage: {
        "claude-sonnet-4-5-20250929": {
          inputTokens: 4000,
          cacheCreationInputTokens: 1000,
          cacheReadInputTokens: 10000,
          outputTokens: 1000,
        },
      },
    });
    const parsed = parseClaudeJsonOutput(stdout);
    expect(parsed.model).toBe("claude-sonnet-4-5-20250929");
    expect(parsed.usage).toEqual({
      uncachedInputTokens: 5000,
      cachedInputTokens: 10000,
      outputTokens: 1000,
    });

    const cost = calculateUsageCostUsd(parsed.model, parsed.usage);
    // (5000 * 3.0 + 10000 * 0.3 + 1000 * 15.0) / 1_000_000 = (15000 + 3000 + 15000) / 1_000_000 = 0.033
    expect(cost.costUsd).toBeCloseTo(0.033, 6);

    expect(calculateUsageCostUsd("unknown-local-model", parsed.usage).costUsd).toBeNull();
    expect(calculateUsageCostUsd("gpt-5.3-codex", null).costUsd).toBeNull();
    expect(aggregateModelCalls([]).totalCostUsd).toBe(0);
  });

  it("extracts concise diagnostics from turn.failed JSONL events and stderr", () => {
    const turnFailedJsonl = [
      JSON.stringify({ type: "thread.started", thread_id: "t1" }),
      JSON.stringify({
        type: "turn.failed",
        error: { message: "Model quota exceeded for gpt-5.3-codex" },
      }),
    ].join("\n");

    expect(
      extractCliErrorDiagnostic("codex", {
        stdout: turnFailedJsonl,
        stderr: "some verbose warning",
        message: "Command failed: codex exec ...",
      }),
    ).toBe("codex CLI failed: Model quota exceeded for gpt-5.3-codex");

    expect(
      extractCliErrorDiagnostic("claude", {
        stdout: "",
        stderr: "Error: ANTHROPIC_API_KEY is not set",
        message: "Command failed: claude -p ...",
      }),
    ).toBe("claude CLI failed: Error: ANTHROPIC_API_KEY is not set");
  });
});

describe("Repair Loop Orchestrator (Run Artifacts, Honest Dedup, Exception Safety)", () => {
  it("short-circuits blocked, unsupported, and unknown snapshots at $0.00 and writes Run Artifacts", () => {
    withTempRunDir((runsDir, ledgerPath) => {
      const blocked = runRepairLoop({
        repoRoot: REPO_ROOT,
        fixturePath: V3_BLOCKED,
        mode: "replay",
        ledgerPath,
        runsDir,
      });
      expect(blocked.entry.finalStatus).toBe("HALTED_BLOCKED");
      expect(blocked.entry.estimatedCostUsd).toBe(0);
      expect(existsSync(path.join(blocked.artifactDir, "result.json"))).toBe(true);
      expect(existsSync(path.join(blocked.artifactDir, "report.md"))).toBe(true);

      const unsupported = runRepairLoop({
        repoRoot: REPO_ROOT,
        fixturePath: V4_UNSUPPORTED,
        mode: "replay",
        ledgerPath,
        runsDir,
      });
      expect(unsupported.entry.finalStatus).toBe("HALTED_UNSUPPORTED");
      expect(unsupported.entry.estimatedCostUsd).toBe(0);

      const unknown = runRepairLoop({
        repoRoot: REPO_ROOT,
        fixturePath: V5_UNKNOWN,
        mode: "replay",
        ledgerPath,
        runsDir,
      });
      expect(unknown.entry.finalStatus).toBe("HALTED_UNKNOWN");
      expect(unknown.entry.estimatedCostUsd).toBe(0);
      expect(existsSync(path.join(unknown.artifactDir, "report.md"))).toBe(true);
    });
  });

  it("repairs layout drift in replay mode with $0.00 cost, skipped LLM Judge, durable artifacts, and honest dedup", () => {
    withRepairRepo((tmpRepo, runsDir, ledgerPath) => {
      // 1. Dry run (does NOT retain branch) -> CANDIDATE_READY, $0.00, llmJudge=skipped
      const dryRun = runRepairLoop({
        repoRoot: tmpRepo,
        fixturePath: path.join(tmpRepo, "fixtures/scenarios/google-v2-layout-drift.html"),
        mode: "replay",
        ledgerPath,
        runsDir,
      });

      expect(dryRun.entry.finalStatus).toBe("CANDIDATE_READY");
      expect(dryRun.entry.estimatedCostUsd).toBe(0);
      expect(dryRun.prBody).toContain("Applied model rates:** none (zero model calls)");
      expect(dryRun.prBody).toContain("Billed model token usage:** none (0 model calls)");
      expect(dryRun.entry.staticCheckPassed).toBe(true);
      expect(dryRun.entry.llmJudgeStatus).toBe("skipped");
      expect(dryRun.entry.branchRetained).toBe(false);
      expect(dryRun.verifications?.every((v) => v.healthy && v.exactMatch === true)).toBe(true);
      expect(existsSync(path.join(dryRun.artifactDir, "result.json"))).toBe(true);
      expect(existsSync(path.join(dryRun.artifactDir, "report.md"))).toBe(true);
      expect(existsSync(path.join(dryRun.artifactDir, "candidate.patch"))).toBe(true);

      // 2. Discarded dry run must NOT block a subsequent repair!
      let retainedBranch: string | undefined;
      try {
        const keptRun = runRepairLoop({
          repoRoot: tmpRepo,
          fixturePath: path.join(tmpRepo, "fixtures/scenarios/google-v2-layout-drift.html"),
          mode: "replay",
          keepBranch: true,
          ledgerPath,
          runsDir,
        });
        retainedBranch = keptRun.entry.branchName;
        expect(keptRun.entry.finalStatus).toBe("CANDIDATE_READY");
        expect(keptRun.entry.branchRetained).toBe(true);

        // 3. Now that a retained branch actually exists, dedup SHOULD skip!
        const duplicate = runRepairLoop({
          repoRoot: tmpRepo,
          fixturePath: path.join(tmpRepo, "fixtures/scenarios/google-v2-layout-drift.html"),
          mode: "replay",
          ledgerPath,
          runsDir,
        });
        expect(duplicate.entry.finalStatus).toBe("SKIPPED_DUPLICATE");
        expect(duplicate.entry.attempts).toBe(0);
      } finally {
        if (retainedBranch) {
          try {
            execFileSync("git", ["branch", "-D", retainedBranch], {
              cwd: tmpRepo,
              stdio: "ignore",
            });
          } catch {
            // Ignore cleanup if already absent.
          }
        }
      }
    });
  });

  it("retries after write-scope violation, runs live Patch Judge, and publishes Draft PR", () => {
    withRepairRepo((tmpRepo, runsDir, ledgerPath) => {
      const seenFailures: string[][] = [];
      const flakyAgent: RepairAgentAdapter = {
        name: "mock-codex",
        run(ctx) {
          seenFailures.push([...ctx.previousFailures]);
          if (ctx.attempt === 1) {
            writeFileSync(
              path.join(ctx.workspacePath, "tests/parser.test.ts"),
              "// illegal\n",
              "utf8",
            );
            return {
              provider: "mock-codex",
              model: "gpt-5.3-codex",
              usage: { uncachedInputTokens: 1000, cachedInputTokens: 0, outputTokens: 200 },
              costUsd: 0.00455,
              rateKey: "gpt-5.3-codex",
              rate: MODEL_RATES_USD_PER_MILLION["gpt-5.3-codex"] ?? null,
              notes: "attempt 1 tamper",
            };
          }
          replayRepairAgentAdapter.run(ctx);
          return {
            provider: "mock-codex",
            model: "gpt-5.3-codex",
            usage: { uncachedInputTokens: 2000, cachedInputTokens: 1000, outputTokens: 400 },
            costUsd: 0.009275,
            rateKey: "gpt-5.3-codex",
            rate: MODEL_RATES_USD_PER_MILLION["gpt-5.3-codex"] ?? null,
            notes: "attempt 2 valid patch",
          };
        },
      };

      const passingJudge: LlmJudgeAdapter = {
        name: "mock-judge",
        audit(prompt) {
          expect(prompt).toContain("UPDATED src/parser/selectors.ts:");
          expect(prompt).toContain("EXTRACTION CONTRACT src/schema/google-serp.ts:");
          return {
            rawOutput: makeValidJudgeJson(true),
            model: "gpt-5.3-codex",
            usage: { uncachedInputTokens: 1500, cachedInputTokens: 0, outputTokens: 150 },
            costUsd: 0.004725,
            rateKey: "gpt-5.3-codex",
            rate: MODEL_RATES_USD_PER_MILLION["gpt-5.3-codex"] ?? null,
          };
        },
      };

      // Uncommitted dirty file must NOT leak into the pushed PR branch.
      writeFileSync(path.join(tmpRepo, "dirty-uncommitted.txt"), "do not leak\n", "utf8");

      const outcome = runRepairLoop({
        repoRoot: tmpRepo,
        fixturePath: path.join(tmpRepo, "fixtures/scenarios/google-v2-layout-drift.html"),
        mode: "codex",
        maxRetries: 3,
        maxCostUsd: 0.5,
        openPr: true,
        ledgerPath,
        runsDir,
        repairAgent: flakyAgent,
        llmJudge: passingJudge,
        prPublisher: {
          publish() {
            return "https://github.com/example/parser-heal-loop/pull/42";
          },
        },
      });
      const createdBranch = outcome.entry.branchName;

      expect(outcome.entry.finalStatus).toBe("PR_OPENED");
      expect(outcome.entry.attempts).toBe(2);
      expect(outcome.entry.llmJudgeStatus).toBe("pass");
      expect(outcome.entry.estimatedCostUsd).toBeCloseTo(0.01855, 5);
      expect(seenFailures[1]?.[0]).toContain("Write-scope violation");
      const rejected = JSON.parse(
        readFileSync(path.join(outcome.artifactDir, "attempts/01/result.json"), "utf8"),
      ) as AttemptRecord;
      expect(rejected.outcome).toBe("scope-rejected");
      expect(rejected.inspection.diff).toContain("+// illegal");
      expect(rejected.verification).toBeNull();
      expect(rejected.audit).toBeNull();
      expect(outcome.prBody).toContain("Applied model rates:");
      expect(outcome.prBody).toContain(
        "`gpt-5.3-codex` ($1.75 in / $0.175 cached / $14 out per 1M)",
      );
      const resultJson = JSON.parse(
        readFileSync(path.join(outcome.artifactDir, "result.json"), "utf8"),
      ) as { costSummary: { calls: Array<{ rate: unknown }> } };
      expect(resultJson.costSummary.calls[0]?.rate).toEqual(
        MODEL_RATES_USD_PER_MILLION["gpt-5.3-codex"],
      );
      if (createdBranch) {
        const branchFiles = execFileSync("git", ["ls-tree", "-r", "--name-only", createdBranch], {
          cwd: tmpRepo,
          encoding: "utf8",
        });
        expect(branchFiles).not.toContain("dirty-uncommitted.txt");
      }
    });
  });

  it("persists Judge rejection before retry and publishes the actual revision with reassessment", () => {
    withRepairRepo((tmpRepo, runsDir, ledgerPath) => {
      let firstRecord = "";
      let firstPatch = "";
      const rejection =
        "Pagination copies an unvalidated href, so next_url can contain a javascript: URL.";
      const improvement =
        "Pagination now accepts only HTTP(S) URLs; unsupported protocols return null.";
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal source code for the candidate patch
      const unsafeLine = 'nextUrl = href.startsWith("/") ? `https://www.google.com${href}` : href;';
      const safeLines =
        'const candidate = new URL(href, "https://www.google.com");\n      nextUrl = ["http:", "https:"].includes(candidate.protocol) ? candidate.href : null;';
      const agent: RepairAgentAdapter = {
        name: "scripted-retry",
        run(ctx) {
          if (ctx.attempt === 2) {
            const run = readdirSync(runsDir).find((name) => name !== "ledger.local.jsonl");
            const attemptDir = path.join(runsDir, run ?? "missing", "attempts/01");
            firstRecord = readFileSync(path.join(attemptDir, "result.json"), "utf8");
            firstPatch = readFileSync(path.join(attemptDir, "candidate.patch"), "utf8");
            expect(firstRecord).toContain(rejection);
            expect(firstPatch).toContain('a[data-nav="next-page"][href]');
            expect(ctx.previousFailures).toEqual([
              `Patch Judge FAIL (No Silent Security or Redirect Hacks): ${rejection}`,
            ]);
          }
          const result = replayRepairAgentAdapter.run(ctx);
          if (ctx.attempt === 2) {
            const file = path.join(ctx.workspacePath, "src/parser/google-serp.ts");
            const original = readFileSync(file, "utf8");
            expect(original).toContain(unsafeLine);
            writeFileSync(file, original.replace(unsafeLine, safeLines));
          }
          return result;
        },
      };
      let judgeCalls = 0;
      const judge: LlmJudgeAdapter = {
        name: "scripted-judge",
        audit(prompt) {
          judgeCalls++;
          const passed = judgeCalls === 2;
          expect(prompt).toContain(passed ? safeLines : unsafeLine);
          return {
            rawOutput: JSON.stringify({
              passed,
              criteria: REQUIRED_JUDGE_CRITERIA.map((criterion) => ({
                criterion,
                passed: criterion === "No Silent Security or Redirect Hacks" ? passed : true,
                reason:
                  criterion === "No Silent Security or Redirect Hacks"
                    ? passed
                      ? improvement
                      : rejection
                    : "Checked in this scripted test.",
              })),
            }),
            model: null,
            usage: null,
            costUsd: null,
            rateKey: null,
            rate: null,
          };
        },
      };
      let publishedBody = "";
      const outcome = runRepairLoop({
        repoRoot: tmpRepo,
        fixturePath: path.join(tmpRepo, "fixtures/scenarios/google-v2-layout-drift.html"),
        mode: "codex",
        maxRetries: 2,
        ledgerPath,
        runsDir,
        openPr: true,
        repairAgent: agent,
        llmJudge: judge,
        prPublisher: {
          publish({ body }) {
            const run = readdirSync(runsDir).find((name) => name !== "ledger.local.jsonl");
            expect(
              existsSync(path.join(runsDir, run ?? "missing", "attempts/02/result.json")),
            ).toBe(true);
            publishedBody = body;
            return "https://github.com/example/parser-heal-loop/pull/43";
          },
        },
      });
      expect(outcome.entry.finalStatus, outcome.escalationReport).toBe("PR_OPENED");
      expect(judgeCalls).toBe(2);
      const history = JSON.parse(
        readFileSync(path.join(outcome.artifactDir, "result.json"), "utf8"),
      ).attemptHistory as AttemptRecord[];
      expect(history.map((record) => record.outcome)).toEqual(["judge-rejected", "passed"]);
      expect(
        history.every((record) =>
          record.verification?.verifications.every((result) => result.exactMatch === true),
        ),
      ).toBe(true);
      expect(history[0]?.verification?.checks.map((check) => check.status)).toEqual([
        "passed",
        "passed",
        "passed",
      ]);
      expect(readFileSync(path.join(outcome.artifactDir, "attempts/01/result.json"), "utf8")).toBe(
        firstRecord,
      );
      expect(
        readFileSync(path.join(outcome.artifactDir, "attempts/01/candidate.patch"), "utf8"),
      ).toBe(firstPatch);
      const revision = readFileSync(
        path.join(outcome.artifactDir, "attempts/02/changes-from-previous.patch"),
        "utf8",
      );
      expect(revision).toContain(`-      ${unsafeLine}`);
      expect(revision).toContain(
        '+      nextUrl = ["http:", "https:"].includes(candidate.protocol)',
      );
      expect(revision).not.toContain("diff --git a/src/parser/selectors.ts");
      expect(publishedBody).toBe(outcome.prBody);
      expect(publishedBody).toContain("Attempt 1 — JUDGE-REJECTED");
      expect(publishedBody).toContain(rejection);
      expect(publishedBody).toContain(`FAIL → PASS. ${improvement}`);
      expect(publishedBody).toContain(revision);
      expect(publishedBody).not.toContain("retry reasons are unavailable");
      // Both saved patches must reconstruct the actual candidates, and their delta must apply.
      const reconstruction = path.join(tmpRepo, "runs/reconstructed");
      mkdirSync(reconstruction);
      cpSync(path.join(tmpRepo, "src"), path.join(reconstruction, "src"), { recursive: true });
      execFileSync("git", ["init"], { cwd: reconstruction, stdio: "ignore" });
      execFileSync(
        "git",
        ["apply", path.join(outcome.artifactDir, "attempts/01/candidate.patch")],
        { cwd: reconstruction },
      );
      execFileSync(
        "git",
        ["apply", path.join(outcome.artifactDir, "attempts/02/changes-from-previous.patch")],
        { cwd: reconstruction },
      );
      expect(
        readFileSync(path.join(reconstruction, "src/parser/google-serp.ts"), "utf8"),
      ).toContain(safeLines);
      for (const file of ["src/parser/google-serp.ts", "src/parser/selectors.ts"]) {
        expect(readFileSync(path.join(reconstruction, file), "utf8")).toBe(
          execFileSync("git", ["show", `${outcome.entry.branchName}:${file}`], {
            cwd: tmpRepo,
            encoding: "utf8",
          }),
        );
      }
    });
  });

  it("keeps partial crash edits without carrying previous verification or Judge results forward", () => {
    withRepairRepo((tmpRepo, runsDir, ledgerPath) => {
      const outcome = runRepairLoop({
        repoRoot: tmpRepo,
        fixturePath: path.join(tmpRepo, "fixtures/scenarios/google-v2-layout-drift.html"),
        mode: "codex",
        maxRetries: 2,
        ledgerPath,
        runsDir,
        repairAgent: {
          name: "partial-crash",
          run(ctx) {
            const result = replayRepairAgentAdapter.run(ctx);
            if (ctx.attempt === 2) {
              writeFileSync(
                path.join(ctx.workspacePath, "src/parser/partial.ts"),
                "// partial edit before crash\n",
              );
              throw new Error("provider stopped after partial edit");
            }
            return result;
          },
        },
        llmJudge: {
          name: "rejecting-judge",
          audit() {
            return {
              rawOutput: makeValidJudgeJson(false),
              model: null,
              usage: null,
              costUsd: null,
              rateKey: null,
              rate: null,
            };
          },
        },
      });
      expect(outcome.entry.finalStatus).toBe("ESCALATED_FAIL_CLOSED");
      expect(outcome.entry.llmJudgeStatus).toBeNull();
      expect(outcome.verifications).toEqual([]);
      const result = JSON.parse(
        readFileSync(path.join(outcome.artifactDir, "result.json"), "utf8"),
      );
      expect(result.attemptHistory[0].audit.passed).toBe(false);
      expect(result.attemptHistory[1].audit).toBeNull();
      expect(result.attemptHistory[1].verification).toBeNull();
      expect(result.attemptHistory[1].inspection.diff).toContain("partial edit before crash");
      expect(outcome.escalationReport).toContain("LLM Judge NOT RUN");
    });
  });

  it("distinguishes a static rejection from a Judge that was never invoked", () => {
    withRepairRepo((tmpRepo, runsDir, ledgerPath) => {
      const outcome = runRepairLoop({
        repoRoot: tmpRepo,
        fixturePath: path.join(tmpRepo, "fixtures/scenarios/google-v2-layout-drift.html"),
        mode: "codex",
        maxRetries: 1,
        ledgerPath,
        runsDir,
        repairAgent: {
          name: "hardcoded-agent",
          run(ctx) {
            const result = replayRepairAgentAdapter.run(ctx);
            writeFileSync(
              path.join(ctx.workspacePath, "src/parser/hardcoded.ts"),
              'export const title = "Google Flights API";\n',
            );
            return result;
          },
        },
        llmJudge: {
          name: "must-not-run",
          audit() {
            throw new Error("Judge should not run");
          },
        },
      });
      const record = JSON.parse(
        readFileSync(path.join(outcome.artifactDir, "attempts/01/result.json"), "utf8"),
      ) as AttemptRecord;
      expect(record.outcome).toBe("static-rejected");
      expect(record.verification?.passed).toBe(true);
      expect(record.audit?.llmJudge.status).toBe("skipped");
      expect(record.failures.join(" ")).toContain("Static Check FAIL");
      expect(outcome.escalationReport).toContain("LLM Judge SKIPPED");
    });
  });

  it("retains the rejected attempt when the cost ceiling prevents another attempt", () => {
    withRepairRepo((tmpRepo, runsDir, ledgerPath) => {
      const outcome = runRepairLoop({
        repoRoot: tmpRepo,
        fixturePath: path.join(tmpRepo, "fixtures/scenarios/google-v2-layout-drift.html"),
        mode: "codex",
        maxRetries: 2,
        maxCostUsd: 0.01,
        ledgerPath,
        runsDir,
        repairAgent: {
          name: "budgeted-agent",
          run(ctx) {
            replayRepairAgentAdapter.run(ctx);
            writeFileSync(
              path.join(ctx.workspacePath, "tests/parser.test.ts"),
              "// rejected edit\n",
            );
            return {
              provider: "scripted",
              model: null,
              usage: null,
              costUsd: 0.02,
              rateKey: null,
              rate: null,
              notes: "test cost",
            };
          },
        },
        llmJudge: null,
      });
      expect(outcome.entry.attempts).toBe(1);
      expect(outcome.entry.finalStatus).toBe("ESCALATED_FAIL_CLOSED");
      const result = JSON.parse(
        readFileSync(path.join(outcome.artifactDir, "result.json"), "utf8"),
      );
      expect(result.attemptHistory).toHaveLength(1);
      expect(result.failures.join(" ")).toContain("before attempt 2");
      expect(result.attemptHistory[0].failures.join(" ")).not.toContain("cost ceiling");
      expect(existsSync(path.join(outcome.artifactDir, "attempts/02"))).toBe(false);
    });
  });

  it("records failed typecheck output and leaves later checks unrun", () => {
    withRepairRepo((tmpRepo, runsDir, ledgerPath) => {
      const outcome = runRepairLoop({
        repoRoot: tmpRepo,
        fixturePath: path.join(tmpRepo, "fixtures/scenarios/google-v2-layout-drift.html"),
        mode: "replay",
        maxRetries: 1,
        ledgerPath,
        runsDir,
        repairAgent: {
          name: "invalid-types",
          run(ctx) {
            const result = replayRepairAgentAdapter.run(ctx);
            writeFileSync(
              path.join(ctx.workspacePath, "src/parser/broken.ts"),
              "export const broken: number = 'wrong';\n",
            );
            return result;
          },
        },
      });
      const record = JSON.parse(
        readFileSync(path.join(outcome.artifactDir, "attempts/01/result.json"), "utf8"),
      ) as AttemptRecord;
      expect(record.outcome).toBe("verification-failed");
      expect(record.verification?.checks.map((check) => check.status)).toEqual([
        "failed",
        "not-run",
        "not-run",
      ]);
      expect(record.verification?.checks[0]?.output).toContain("TS2322");
      expect(record.audit).toBeNull();
      expect(record.inspection.diff).toContain("broken.ts");
    });
  });

  it("catches Repair Agent and PR publisher exceptions cleanly and persists escalation Run Artifacts", () => {
    withRepairRepo((tmpRepo, runsDir, ledgerPath) => {
      const crashingAgent: RepairAgentAdapter = {
        name: "crashing-agent",
        run() {
          throw new Error("spawn codex ENOENT");
        },
      };

      const crashedOutcome = runRepairLoop({
        repoRoot: tmpRepo,
        fixturePath: path.join(tmpRepo, "fixtures/scenarios/google-v2-layout-drift.html"),
        mode: "codex",
        maxRetries: 1,
        ledgerPath,
        runsDir,
        repairAgent: crashingAgent,
        llmJudge: null,
      });

      expect(crashedOutcome.entry.finalStatus).toBe("ESCALATED_FAIL_CLOSED");
      expect(crashedOutcome.escalationReport).toContain("spawn codex ENOENT");
      expect(existsSync(path.join(crashedOutcome.artifactDir, "result.json"))).toBe(true);
      expect(existsSync(path.join(crashedOutcome.artifactDir, "report.md"))).toBe(true);

      // Also verify publisher failure is caught fail-closed
      const publishFail = runRepairLoop({
        repoRoot: tmpRepo,
        fixturePath: path.join(tmpRepo, "fixtures/scenarios/google-v2-layout-drift.html"),
        mode: "replay",
        openPr: true,
        ledgerPath,
        runsDir,
        prPublisher: {
          publish() {
            throw new Error("gh auth login required");
          },
        },
      });
      expect(publishFail.entry.finalStatus).toBe("ESCALATED_FAIL_CLOSED");
      expect(publishFail.escalationReport).toContain("gh auth login required");
      expect(existsSync(path.join(publishFail.artifactDir, "attempts/01/candidate.patch"))).toBe(
        true,
      );
      expect(
        JSON.parse(
          readFileSync(path.join(publishFail.artifactDir, "attempts/01/result.json"), "utf8"),
        ).outcome,
      ).toBe("passed");
      expect(existsSync(path.join(publishFail.artifactDir, "candidate.patch"))).toBe(true);
    });
  });
  it("reports unavailable usage and unlisted model rates explicitly rather than as zero calls", () => {
    withRepairRepo((tmpRepo, runsDir, ledgerPath) => {
      const noUsageAgent: RepairAgentAdapter = {
        name: "mock-codex",
        run(ctx) {
          replayRepairAgentAdapter.run(ctx);
          return {
            provider: "mock-codex",
            model: "custom-unlisted-model",
            usage: null,
            costUsd: null,
            rateKey: null,
            rate: null,
            notes: "valid patch without usage",
          };
        },
      };

      const outcome = runRepairLoop({
        repoRoot: tmpRepo,
        fixturePath: path.join(tmpRepo, "fixtures/scenarios/google-v2-layout-drift.html"),
        mode: "codex",
        ledgerPath,
        runsDir,
        repairAgent: noUsageAgent,
        llmJudge: null,
      });

      expect(outcome.entry.finalStatus).toBe("CANDIDATE_READY");
      expect(outcome.entry.estimatedCostUsd).toBeNull();
      expect(outcome.prBody).toContain("Billed model token usage:** unknown (usage unavailable)");
      expect(outcome.prBody).not.toContain("none (0 model calls)");
      expect(outcome.prBody).toContain("Applied model rates:** unknown (unlisted model rate)");
    });

    const partialSummary = aggregateModelCalls([
      {
        role: "repair-agent",
        provider: "codex",
        model: "gpt-5.3-codex",
        usage: { uncachedInputTokens: 100, cachedInputTokens: 50, outputTokens: 25 },
        costUsd: 0.000534,
        rateKey: "gpt-5.3-codex",
        rate: MODEL_RATES_USD_PER_MILLION["gpt-5.3-codex"] ?? null,
      },
      {
        role: "patch-judge",
        provider: "codex",
        model: "unlisted-model",
        usage: null,
        costUsd: null,
        rateKey: null,
        rate: null,
      },
    ]);
    expect(formatTokenUsageLine(partialSummary)).toBe(
      "uncached_input=100, cached_input=50, output=25 (partial; usage unavailable for 1 call)",
    );
    expect(formatAppliedRatesLine(partialSummary)).toContain("`gpt-5.3-codex`");
    expect(formatAppliedRatesLine(partialSummary)).toContain(
      "unknown (unlisted model rate for 1 call)",
    );
  });

  it("checks live PR state for PR_OPENED deduplication so closed/merged PRs do not block new repairs", () => {
    withTempRunDir((_runsDir, ledgerPath) => {
      writeFileSync(
        ledgerPath,
        `${JSON.stringify({
          runId: "abcd1234",
          timestamp: "2026-01-01T00:00:00.000Z",
          fixture: "google-v2-layout-drift.html",
          mode: "codex",
          verdict: "drift",
          driftSignature: "sig-deadbeef",
          rawChars: 1000,
          prunedChars: 400,
          approxContextTokensBefore: 250,
          approxContextTokensAfter: 100,
          contextReductionPct: 60,
          attempts: 1,
          modelsUsed: ["gpt-5.3-codex"],
          uncachedInputTokens: 100,
          cachedInputTokens: 0,
          outputTokens: 50,
          estimatedCostUsd: 0.001,
          staticCheckPassed: true,
          llmJudgeStatus: "pass",
          finalStatus: "PR_OPENED",
          branchName: "repair/google-serp-sig-deadbeef",
          branchRetained: true,
          prUrl: "https://github.com/example/parser-heal-loop/pull/99",
          artifactDir: "/tmp/abcd1234",
          summary: "Opened Draft PR",
        })}\n`,
        "utf8",
      );

      expect(hasActiveDriftSignature(REPO_ROOT, ledgerPath, "sig-deadbeef", () => true)).toBe(true);
      expect(hasActiveDriftSignature(REPO_ROOT, ledgerPath, "sig-deadbeef", () => false)).toBe(
        false,
      );
    });
  });

  it("branches from committed HEAD when baseRef='HEAD' so dirty working-tree files cannot leak into PR branches", () => {
    const tmpRepo = mkdtempSync(path.join(os.tmpdir(), "parser-sandbox-dirty-test-"));
    try {
      execFileSync("git", ["init"], { cwd: tmpRepo, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: tmpRepo, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: tmpRepo,
        stdio: "ignore",
      });
      mkdirSync(path.join(tmpRepo, "src/parser"), { recursive: true });
      writeFileSync(path.join(tmpRepo, "src/parser/selectors.ts"), "export const v = 1;\n", "utf8");
      execFileSync("git", ["add", "-A"], { cwd: tmpRepo, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "initial"], { cwd: tmpRepo, stdio: "ignore" });

      // Introduce an uncommitted dirty file in the working tree.
      writeFileSync(path.join(tmpRepo, "dirty-uncommitted.txt"), "secret local draft\n", "utf8");

      const prSandbox = createPatchSandbox(tmpRepo, "repair/from-head", { baseRef: "HEAD" });
      try {
        expect(existsSync(path.join(prSandbox.worktreePath, "dirty-uncommitted.txt"))).toBe(false);
      } finally {
        prSandbox.cleanup(true);
      }

      const localSandbox = createPatchSandbox(tmpRepo, "repair/from-worktree");
      try {
        expect(existsSync(path.join(localSandbox.worktreePath, "dirty-uncommitted.txt"))).toBe(
          true,
        );
      } finally {
        localSandbox.cleanup(true);
      }
    } finally {
      removeTempDir(tmpRepo);
    }
  });
});

describe("Two-Step Eval Case Promotion & CLI Argument Validation", () => {
  it("requires an existing draft before --confirm-reviewed and promotes only after draft review", () => {
    const tmpRepo = mkdtempSync(path.join(os.tmpdir(), "parser-promote-test-"));
    try {
      expect(() =>
        promoteEvalCase({
          repoRoot: tmpRepo,
          htmlPath: V1_HEALTHY,
          name: "sample-case",
          confirmReviewed: true,
        }),
      ).toThrow(/before a reviewed draft exists/);
      expect(existsSync(path.join(tmpRepo, "evals/promoted/sample-case.expected.json"))).toBe(
        false,
      );
      expect(existsSync(path.join(tmpRepo, "evals/promoted/sample-case.html"))).toBe(false);

      const draftRes = promoteEvalCase({
        repoRoot: tmpRepo,
        htmlPath: V1_HEALTHY,
        name: "sample-case",
        confirmReviewed: false,
      });
      expect(draftRes.status).toBe("draft-created");
      expect(draftRes.jsonDest.endsWith("sample-case.draft.expected.json")).toBe(true);
      expect(existsSync(draftRes.jsonDest)).toBe(true);
      expect(existsSync(path.join(tmpRepo, "evals/promoted/sample-case.expected.json"))).toBe(
        false,
      );

      const promotedRes = promoteEvalCase({
        repoRoot: tmpRepo,
        htmlPath: V1_HEALTHY,
        name: "sample-case",
        confirmReviewed: true,
      });
      expect(promotedRes.status).toBe("promoted");
      expect(promotedRes.jsonDest.endsWith("sample-case.expected.json")).toBe(true);
      expect(existsSync(promotedRes.jsonDest)).toBe(true);
      expect(existsSync(draftRes.jsonDest)).toBe(false);
    } finally {
      removeTempDir(tmpRepo);
    }
  });

  it("validates CLI arguments strictly and rejects invalid flags or values", () => {
    expect(() => parseCliArgs(["--unknown-flag"])).toThrow(/Unknown argument/);
    expect(() => parseCliArgs(["--mode", "invalid"])).toThrow(/Invalid --mode/);
    expect(() => parseCliArgs(["--max-retries", "0"])).toThrow(/Invalid --max-retries/);
    expect(() => parseCliArgs(["--max-cost-usd", "-1"])).toThrow(/Invalid --max-cost-usd/);
    expect(() => parseCliArgs(["--fixture"])).toThrow(/Missing value/);

    const valid = parseCliArgs([
      "--fixture",
      "fixtures/scenarios/google-v2-layout-drift.html",
      "--mode",
      "codex",
      "--model",
      "gpt-5.3-codex",
      "--judge-model",
      "gpt-5.4",
      "--max-retries",
      "3",
      "--max-cost-usd",
      "0.5",
      "--open-pr",
    ]);
    expect(valid.mode).toBe("codex");
    expect(valid.model).toBe("gpt-5.3-codex");
    expect(valid.judgeModel).toBe("gpt-5.4");
    expect(valid.maxRetries).toBe(3);
    expect(valid.maxCostUsd).toBe(0.5);
    expect(valid.openPr).toBe(true);
  });
});

describe("Replay CLI outcomes", () => {
  const runSuite = (repoRoot: string) =>
    spawnSync(process.execPath, ["--import", "tsx", "src/loop/cli.ts", "--suite", "replay"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 60_000,
    });

  it("returns success only when all six scenarios match their expected outcomes", () => {
    withCommittedRepoCopy((repoRoot) => {
      const result = runSuite(repoRoot);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout.match(/=== Scenario/g)).toHaveLength(6);
      expect(result.stdout).toContain("Final Status:   CANDIDATE_READY");
      expect(result.stdout).toContain("Replay suite: PASS (6/6 scenarios matched)");
    }, true);
  });

  it("returns failure when deterministic verification rejects the repair", () => {
    withCommittedRepoCopy((repoRoot) => {
      const expectedPath = path.join(
        repoRoot,
        "evals/verification/google-v2-layout-drift.expected.json",
      );
      const expected = JSON.parse(readFileSync(expectedPath, "utf8"));
      expected.query = "deliberately different expected query";
      writeFileSync(expectedPath, JSON.stringify(expected));
      const result = runSuite(repoRoot);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stdout).toContain("Final Status:   ESCALATED_FAIL_CLOSED");
      expect(result.stderr).toContain("Scenario 6");
      expect(result.stderr).toContain("expected CANDIDATE_READY or HEALTHY_NOOP");
    }, true);
  });

  it("detects the wrong halt reason and still runs the remaining scenarios", () => {
    withCommittedRepoCopy((repoRoot) => {
      cpSync(
        path.join(repoRoot, "fixtures/scenarios/google-v5-unknown-error.html"),
        path.join(repoRoot, "fixtures/scenarios/google-v3-access-block.html"),
      );
      // Keep the final scenario healthy so this failure is solely the wrong halt reason.
      replayRepairAgentAdapter.run({
        workspacePath: repoRoot,
        prunedHtml: "",
        violations: [],
        previousFailures: [],
        attempt: 1,
      });
      const result = runSuite(repoRoot);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain("expected HALTED_BLOCKED, got HALTED_UNKNOWN");
      expect(result.stdout.match(/=== Scenario/g)).toHaveLength(6);
      expect(result.stdout.match(/Final Status: {3}HEALTHY_NOOP/g)).toHaveLength(3);
    }, true);
  });

  it("accepts a healthy v2 snapshot after its parser repair has been adopted", () => {
    withCommittedRepoCopy((repoRoot) => {
      replayRepairAgentAdapter.run({
        workspacePath: repoRoot,
        prunedHtml: "",
        violations: [],
        previousFailures: [],
        attempt: 1,
      });
      const result = runSuite(repoRoot);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout.match(/Final Status: {3}HEALTHY_NOOP/g)).toHaveLength(3);
      expect(result.stdout).toContain("Replay suite: PASS (6/6 scenarios matched)");
    }, true);
  });
});
