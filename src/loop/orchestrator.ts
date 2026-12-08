import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { runHealingActor, type ActorMode } from "./actors.js";
import { classifyFailure, type ClassificationResult } from "./classifier.js";
import { evaluateHtmlCoverage, type CoverageReport } from "./detect.js";
import { runFreshContextJudge, type JudgeVerdict } from "./judge.js";
import {
  appendLedgerEntry,
  hasActiveDriftSignature,
  type LoopFinalStatus,
  type RunLedgerEntry,
} from "./ledger.js";
import {
  buildEscalationReport,
  buildHealPrBody,
  buildHealPrTitle,
  openGitHubPr,
  type FixtureVerificationRow,
} from "./pr-handoff.js";
import { pruneSerpHtml, type PrunedHtmlResult } from "./prune-html.js";
import { checkWriteScope } from "./tamper-guard.js";
import {
  commitWorktreeChanges,
  createIsolatedWorktree,
  getWorktreeChangedFiles,
  getWorktreeDiff,
} from "./worktree.js";

export interface LoopOptions {
  repoRoot: string;
  fixturePath: string;
  mode: ActorMode;
  maxRetries?: number;
  maxCostUsd?: number;
  ledgerPath?: string;
  ignoreDedup?: boolean;
  openPr?: boolean;
  keepBranch?: boolean;
}

export interface LoopRunOutcome {
  entry: RunLedgerEntry;
  before: CoverageReport;
  classification: ClassificationResult;
  pruned: PrunedHtmlResult;
  verifications?: FixtureVerificationRow[];
  judge?: JudgeVerdict;
  prTitle?: string;
  prBody?: string;
  escalationReport?: string;
}

function runWorktreeVerification(
  worktreePath: string,
  fixturePath: string,
): { passed: boolean; verifications: FixtureVerificationRow[]; error?: string } {
  const tscBin = path.join(worktreePath, "node_modules/.bin/tsc");
  const vitestBin = path.join(worktreePath, "node_modules/.bin/vitest");
  const tsxBin = path.join(worktreePath, "node_modules/.bin/tsx");

  try {
    // 1. Strict TypeScript typecheck on the patched worktree.
    execFileSync(tscBin, ["--noEmit"], {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });

    // 2. Run deterministic unit & regression suites inside the isolated worktree.
    execFileSync(
      vitestBin,
      ["run", "tests/parser.test.ts", "tests/classifier.test.ts", "tests/tamper-guard.test.ts"],
      {
        cwd: worktreePath,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
      },
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { passed: false, verifications: [], error: `Typecheck or Vitest suite failed: ${detail}` };
  }

  try {
    // 2. Verify legacy v1, drifted target v2, unseen hold-out v2, and promoted regressions.
    const raw = execFileSync(tsxBin, ["src/loop/verify-worktree.ts", fixturePath], {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    });
    const parsed = JSON.parse(raw) as {
      allPassed: boolean;
      results: FixtureVerificationRow[];
    };
    return { passed: parsed.allPassed, verifications: parsed.results };
  } catch (err) {
    const stdout =
      typeof err === "object" && err !== null && "stdout" in err
        ? String((err as { stdout?: unknown }).stdout ?? "")
        : "";
    try {
      const parsed = JSON.parse(stdout) as { results: FixtureVerificationRow[] };
      const failedSummary = parsed.results
        .filter((r) => !r.healthy)
        .map((r) => `${r.name} (${r.role}): ${r.violations.join("; ")}`)
        .join(" | ");
      return { passed: false, verifications: parsed.results, error: failedSummary };
    } catch {
      return {
        passed: false,
        verifications: [],
        error: `Worktree fixture verifier crashed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}

export function runSelfHealingLoop(options: LoopOptions): LoopRunOutcome {
  const maxRetries = options.maxRetries ?? 2;
  const maxCostUsd = options.maxCostUsd ?? 0.25;
  const ledgerPath = options.ledgerPath ?? path.join(options.repoRoot, "runs/ledger.local.jsonl");
  const fixtureAbsPath = path.resolve(options.fixturePath);
  const fixtureName = path.basename(fixtureAbsPath);
  const runId = randomUUID().slice(0, 8);
  const timestamp = new Date().toISOString();

  const rawHtml = readFileSync(fixtureAbsPath, "utf8");
  const before = evaluateHtmlCoverage(rawHtml);
  const classification = classifyFailure(rawHtml, before);
  const pruned = pruneSerpHtml(rawHtml);

  const finalizeNoop = (
    finalStatus: LoopFinalStatus,
    summary: string,
  ): LoopRunOutcome => {
    const entry: RunLedgerEntry = {
      runId,
      timestamp,
      fixture: fixtureName,
      mode: options.mode,
      classification: classification.classification,
      driftSignature: before.driftSignature,
      rawHtmlTokens: pruned.estimatedRawTokens,
      prunedHtmlTokens: pruned.estimatedPrunedTokens,
      tokenReductionPct: pruned.reductionPct,
      attempts: 0,
      estimatedCostUsd: 0,
      judgePassed: null,
      finalStatus,
      summary,
    };
    appendLedgerEntry(ledgerPath, entry);
    return { entry, before, classification, pruned };
  };

  if (classification.classification === "HEALTHY") {
    return finalizeNoop("HEALTHY_NOOP", "Parser coverage healthy; zero LLM tokens spent.");
  }
  if (classification.classification === "ANTI_BOT_BLOCK") {
    return finalizeNoop(
      "HALTED_ANTI_BOT",
      `Circuit breaker halted (${classification.routeTo}): ${classification.reasons[0]}`,
    );
  }
  if (classification.classification === "ENCRYPTED_REDIRECT") {
    return finalizeNoop(
      "HALTED_ENCRYPTED_REDIRECT",
      `Circuit breaker halted (${classification.routeTo}): ${classification.reasons[0]}`,
    );
  }

  if (!options.ignoreDedup && hasActiveDriftSignature(ledgerPath, before.driftSignature)) {
    return finalizeNoop(
      "SKIPPED_DUPLICATE_PR",
      `Active PR already recorded for drift signature ${before.driftSignature}; skipped duplicate run.`,
    );
  }

  const branchName = `heal/google-serp-${before.driftSignature}`;
  const worktree = createIsolatedWorktree(options.repoRoot, branchName);
  const rubricPath = path.join(options.repoRoot, "evals/judge-rubric.md");

  let totalCostUsd = 0;
  let attempts = 0;
  let failureHistory: string[] = [];
  let lastJudge: JudgeVerdict | undefined;
  let lastVerifications: FixtureVerificationRow[] = [];
  let succeeded = false;
  let changedFiles: string[] = [];

  try {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (totalCostUsd >= maxCostUsd) {
        failureHistory.push(`Budget ceiling $${maxCostUsd.toFixed(2)} reached before attempt ${attempt}`);
        break;
      }

      attempts = attempt;
      // Reset worktree cleanly before each attempt.
      execFileSync("git", ["checkout", "--", "."], { cwd: worktree.worktreePath, stdio: "ignore" });
      execFileSync("git", ["clean", "-fd", "--exclude=node_modules"], {
        cwd: worktree.worktreePath,
        stdio: "ignore",
      });

      const actorRes = runHealingActor(options.mode, {
        worktreePath: worktree.worktreePath,
        prunedHtml: pruned.prunedHtml,
        violations: before.violations,
        previousFailures: failureHistory,
        attempt,
      });
      totalCostUsd = Number((totalCostUsd + actorRes.estimatedCostUsd).toFixed(4));

      // Gate 5A: Anti-reward-hacking write-scope Tamper Guard.
      changedFiles = getWorktreeChangedFiles(worktree.worktreePath);
      const tamper = checkWriteScope(changedFiles);
      if (!tamper.allowed) {
        failureHistory = tamper.violations;
        continue;
      }

      // Gate 5B: Hard deterministic oracle (Vitest + v1 legacy + v2 target + unseen hold-out).
      const verification = runWorktreeVerification(worktree.worktreePath, fixtureAbsPath);
      lastVerifications = verification.verifications;
      if (!verification.passed) {
        failureHistory = [verification.error ?? "Deterministic verification failed"];
        continue;
      }

      // Gate 5C: Independent fresh-context adversarial Judge.
      const diff = getWorktreeDiff(worktree.worktreePath);
      const targetAfter = verification.verifications.find((v) => v.role === "drifted-target");
      const judge = runFreshContextJudge(
        options.mode,
        rubricPath,
        diff,
        `organic=${before.organicCount}, cleanLinks=${Math.round(before.cleanLinkRate * 100)}%, aiOverview=${before.aiOverviewExtracted}`,
        `organic=${targetAfter?.organicCount ?? 0}, cleanLinks=${Math.round((targetAfter?.cleanLinkRate ?? 0) * 100)}%, aiOverview=${targetAfter?.aiOverviewExtracted ?? false}`,
      );
      totalCostUsd = Number((totalCostUsd + judge.estimatedCostUsd).toFixed(4));
      lastJudge = judge;

      if (!judge.passed) {
        failureHistory = judge.criteria
          .filter((c) => !c.passed)
          .map((c) => `Judge FAIL (${c.criterion}): ${c.reason}`);
        continue;
      }

      succeeded = true;
      break;
    }

    if (!succeeded || !lastJudge) {
      const escalationReport = buildEscalationReport(
        fixtureName,
        before.driftSignature,
        attempts,
        totalCostUsd,
        failureHistory,
      );
      const entry: RunLedgerEntry = {
        runId,
        timestamp,
        fixture: fixtureName,
        mode: options.mode,
        classification: classification.classification,
        driftSignature: before.driftSignature,
        rawHtmlTokens: pruned.estimatedRawTokens,
        prunedHtmlTokens: pruned.estimatedPrunedTokens,
        tokenReductionPct: pruned.reductionPct,
        attempts,
        estimatedCostUsd: totalCostUsd,
        judgePassed: lastJudge?.passed ?? false,
        finalStatus: "ESCALATED_FAIL_CLOSED",
        summary: `Fail-closed after ${attempts} attempt(s): ${failureHistory[0] ?? "unknown failure"}`,
      };
      appendLedgerEntry(ledgerPath, entry);
      return {
        entry,
        before,
        classification,
        pruned,
        verifications: lastVerifications,
        judge: lastJudge,
        escalationReport,
      };
    }

    const prTitle = buildHealPrTitle(fixtureName, before.driftSignature);
    const prBody = buildHealPrBody({
      fixtureName,
      driftSignature: before.driftSignature,
      mode: options.mode,
      attempts,
      estimatedCostUsd: totalCostUsd,
      pruned,
      before,
      verifications: lastVerifications,
      changedFiles,
      judge: lastJudge,
    });

    let prUrl: string | undefined;
    if (options.openPr || options.keepBranch) {
      commitWorktreeChanges(worktree.worktreePath, changedFiles, prTitle);
    }
    if (options.openPr) {
      prUrl = openGitHubPr(options.repoRoot, branchName, prTitle, prBody);
    }

    const finalStatus: LoopFinalStatus = prUrl ? "PR_OPENED" : "PR_READY";
    const entry: RunLedgerEntry = {
      runId,
      timestamp,
      fixture: fixtureName,
      mode: options.mode,
      classification: classification.classification,
      driftSignature: before.driftSignature,
      rawHtmlTokens: pruned.estimatedRawTokens,
      prunedHtmlTokens: pruned.estimatedPrunedTokens,
      tokenReductionPct: pruned.reductionPct,
      attempts,
      estimatedCostUsd: totalCostUsd,
      judgePassed: true,
      finalStatus,
      branchName,
      prUrl,
      summary: prUrl
        ? `Opened reviewable PR: ${prUrl}`
        : `Patch verified across v1 + v2 + unseen hold-out + Judge ($${totalCostUsd.toFixed(2)}); PR bundle ready.`,
    };
    appendLedgerEntry(ledgerPath, entry);

    return {
      entry,
      before,
      classification,
      pruned,
      verifications: lastVerifications,
      judge: lastJudge,
      prTitle,
      prBody,
    };
  } finally {
    worktree.cleanup(!(options.openPr || options.keepBranch));
  }
}
