import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { auditPatchDiff } from "../src/loop/judge.js";
import { runSelfHealingLoop } from "../src/loop/orchestrator.js";
import { replayActorAdapter, type HealingActorAdapter, type LlmJudgeAdapter } from "../src/loop/providers.js";
import { evaluateHtmlCoverage } from "../src/loop/triage.js";

const REPO_ROOT = process.cwd();
const V2_FIXTURE = path.join(REPO_ROOT, "fixtures/google-v2-dom-drift.html");
const V2_HOLDOUT = path.join(REPO_ROOT, "fixtures/google-v2-holdout.html");
const RUBRIC_PATH = path.join(REPO_ROOT, "evals/judge-rubric.md");

function withTempLedger(fn: (ledgerPath: string) => void): void {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "parser-heal-test-"));
  try {
    fn(path.join(tmpDir, "ledger.jsonl"));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe("Adversarial Judge module", () => {
  it("rejects hardcoded fixture strings and /goto hacks at $0 before invoking LLM judge", () => {
    let llmCalled = false;
    const fakeLlm: LlmJudgeAdapter = {
      name: "fake-llm",
      audit() {
        llmCalled = true;
        return { rawOutput: '{"passed": true, "criteria": []}', estimatedCostUsd: 0.02 };
      },
    };

    const badDiff = `diff --git a/src/parser/google-serp.ts b/src/parser/google-serp.ts
+const title = "Google Flights API";
+const decoded = atob("/goto?url=abc");`;

    const verdict = auditPatchDiff({
      rubricPath: RUBRIC_PATH,
      diff: badDiff,
      beforeSummary: "organic=0",
      afterSummary: "organic=4",
      llmJudge: fakeLlm,
    });

    expect(verdict.passed).toBe(false);
    expect(verdict.estimatedCostUsd).toBe(0);
    expect(llmCalled).toBe(false);
  });

  it("fails closed when the fresh-context LLM judge returns malformed or non-JSON output", () => {
    const cleanDiff = `diff --git a/src/parser/selectors.ts b/src/parser/selectors.ts
+  organicCard: ["div.MjjYud", 'article[data-serp-card="organic-v2"]'],`;

    const malformedJudge: LlmJudgeAdapter = {
      name: "mock-llm",
      audit() {
        return { rawOutput: "Looks good to me! {broken json", estimatedCostUsd: 0.02 };
      },
    };

    const verdict = auditPatchDiff({
      rubricPath: RUBRIC_PATH,
      diff: cleanDiff,
      beforeSummary: "organic=0",
      afterSummary: "organic=4",
      llmJudge: malformedJudge,
    });

    expect(verdict.passed).toBe(false);
    expect(verdict.criteria[0]?.criterion).toBe("Judge JSON Contract");
  });
});

describe("Self-healing orchestrator (end-to-end & injected adapter seam)", () => {
  it("short-circuits CAPTCHA and encrypted /goto fixtures at $0 LLM cost", () => {
    withTempLedger((ledgerPath) => {
      const captchaOutcome = runSelfHealingLoop({
        repoRoot: REPO_ROOT,
        fixturePath: path.join(REPO_ROOT, "fixtures/google-v3-captcha-block.html"),
        mode: "replay",
        ledgerPath,
      });
      expect(captchaOutcome.entry.finalStatus).toBe("HALTED_ANTI_BOT");
      expect(captchaOutcome.entry.attempts).toBe(0);
      expect(captchaOutcome.entry.estimatedCostUsd).toBe(0);

      const gotoOutcome = runSelfHealingLoop({
        repoRoot: REPO_ROOT,
        fixturePath: path.join(REPO_ROOT, "fixtures/google-v4-goto-redirect.html"),
        mode: "replay",
        ledgerPath,
      });
      expect(gotoOutcome.entry.finalStatus).toBe("HALTED_ENCRYPTED_REDIRECT");
      expect(gotoOutcome.entry.attempts).toBe(0);
      expect(gotoOutcome.entry.estimatedCostUsd).toBe(0);
    });
  });

  it("heals 3am DOM drift in isolated worktree and deduplicates repeated triggers", () => {
    const alreadyHealed = evaluateHtmlCoverage(readFileSync(V2_FIXTURE, "utf8")).healthy;

    withTempLedger((ledgerPath) => {
      const first = runSelfHealingLoop({
        repoRoot: REPO_ROOT,
        fixturePath: V2_FIXTURE,
        mode: "replay",
        ledgerPath,
      });

      if (alreadyHealed) {
        expect(first.entry.finalStatus).toBe("HEALTHY_NOOP");
        expect(first.entry.attempts).toBe(0);
        expect(first.entry.estimatedCostUsd).toBe(0);
        expect(evaluateHtmlCoverage(readFileSync(V2_HOLDOUT, "utf8")).healthy).toBe(true);
        return;
      }

      expect(first.entry.finalStatus).toBe("PR_READY");
      expect(first.entry.judgePassed).toBe(true);
      expect(first.entry.attempts).toBe(1);
      expect(first.verifications?.every((v) => v.healthy)).toBe(true);
      expect(first.verifications?.some((v) => v.role === "legacy-v1")).toBe(true);
      expect(first.verifications?.some((v) => v.role === "unseen-holdout")).toBe(true);
      expect(first.prTitle).toContain("fix(parser): heal Google SERP DOM drift");

      const duplicate = runSelfHealingLoop({
        repoRoot: REPO_ROOT,
        fixturePath: V2_FIXTURE,
        mode: "replay",
        ledgerPath,
      });
      expect(duplicate.entry.finalStatus).toBe("SKIPPED_DUPLICATE_PR");
      expect(duplicate.entry.attempts).toBe(0);
      expect(duplicate.entry.estimatedCostUsd).toBe(0);
    });
  });

  it("retries with failure feedback after tamper violation and publishes PR with live budget config", () => {
    if (evaluateHtmlCoverage(readFileSync(V2_FIXTURE, "utf8")).healthy) {
      return;
    }

    withTempLedger((ledgerPath) => {
      const seenFailures: string[][] = [];
      const flakyActor: HealingActorAdapter = {
        name: "flaky-test-actor",
        run(ctx) {
          seenFailures.push([...ctx.previousFailures]);
          if (ctx.attempt === 1) {
            writeFileSync(path.join(ctx.worktreePath, "tests/parser.test.ts"), "// illegal edit\n", "utf8");
            return { provider: "flaky-test-actor", estimatedCostUsd: 0.03, notes: "attempt 1 tamper" };
          }
          return replayActorAdapter.run(ctx);
        },
      };

      const publishedCalls: Array<{ branchName: string; title: string; body: string }> = [];
      let createdBranch: string | undefined;
      try {
        const outcome = runSelfHealingLoop({
          repoRoot: REPO_ROOT,
          fixturePath: V2_FIXTURE,
          mode: "replay",
          maxRetries: 3,
          maxCostUsd: 0.5,
          openPr: true,
          ledgerPath,
          actor: flakyActor,
          prPublisher: {
            publish(input) {
              publishedCalls.push({ branchName: input.branchName, title: input.title, body: input.body });
              return "https://github.com/example/parser-heal-loop/pull/99";
            },
          },
        });
        createdBranch = outcome.entry.branchName;

        expect(outcome.entry.finalStatus).toBe("PR_OPENED");
        expect(outcome.entry.attempts).toBe(2);
        expect(outcome.entry.prUrl).toBe("https://github.com/example/parser-heal-loop/pull/99");
        expect(seenFailures[1]?.[0]).toContain("Write-scope violation");
        expect(publishedCalls).toHaveLength(1);
        expect(outcome.prBody).toContain("max 3");
        expect(outcome.prBody).toContain("cap `$0.50`");
      } finally {
        if (createdBranch) {
          try {
            execFileSync("git", ["branch", "-D", createdBranch], { cwd: REPO_ROOT, stdio: "ignore" });
          } catch {
            // Ignore cleanup if branch was already removed.
          }
        }
      }
    });
  });

  it("escalates fail-closed when budget ceiling is exceeded without opening a PR", () => {
    if (evaluateHtmlCoverage(readFileSync(V2_FIXTURE, "utf8")).healthy) {
      return;
    }

    withTempLedger((ledgerPath) => {
      const expensiveNoopActor: HealingActorAdapter = {
        name: "expensive-actor",
        run() {
          return { provider: "expensive-actor", estimatedCostUsd: 0.15, notes: "no changes" };
        },
      };

      const outcome = runSelfHealingLoop({
        repoRoot: REPO_ROOT,
        fixturePath: V2_FIXTURE,
        mode: "replay",
        maxRetries: 3,
        maxCostUsd: 0.1,
        ledgerPath,
        actor: expensiveNoopActor,
      });

      expect(outcome.entry.finalStatus).toBe("ESCALATED_FAIL_CLOSED");
      expect(outcome.entry.attempts).toBe(1);
      expect(outcome.escalationReport).toContain("Budget ceiling $0.10 reached");
    });
  });
});
