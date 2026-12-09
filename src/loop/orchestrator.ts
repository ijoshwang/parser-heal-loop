import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  createRunHandoff,
  hasActiveDriftSignature,
  type PrPublisher,
  type RunLedgerEntry,
} from "./handoff.js";
import { auditPatchDiff, type JudgeVerdict } from "./judge.js";
import {
  createProviderAdapters,
  type HealingActorAdapter,
  type LlmJudgeAdapter,
  type ProviderMode,
} from "./providers.js";
import { createPatchSandbox, type FixtureVerification } from "./sandbox.js";
import { triageSerpHtml, type SerpTriageResult } from "./triage.js";

export interface LoopOptions {
  repoRoot: string;
  fixturePath: string;
  mode: ProviderMode;
  maxRetries?: number;
  maxCostUsd?: number;
  ledgerPath?: string;
  ignoreDedup?: boolean;
  openPr?: boolean;
  keepBranch?: boolean;
  actor?: HealingActorAdapter;
  llmJudge?: LlmJudgeAdapter | null;
  prPublisher?: PrPublisher;
}

export interface LoopRunOutcome {
  entry: RunLedgerEntry;
  triage: SerpTriageResult;
  verifications?: FixtureVerification[];
  judge?: JudgeVerdict;
  prTitle?: string;
  prBody?: string;
  escalationReport?: string;
}

export function runSelfHealingLoop(options: LoopOptions): LoopRunOutcome {
  const maxRetries = options.maxRetries ?? 2;
  const maxCostUsd = options.maxCostUsd ?? 0.25;
  const ledgerPath = options.ledgerPath ?? path.join(options.repoRoot, "runs/ledger.local.jsonl");
  const fixtureAbsPath = path.resolve(options.fixturePath);
  const fixtureName = path.basename(fixtureAbsPath);

  const handoff = createRunHandoff({
    repoRoot: options.repoRoot,
    ledgerPath,
    runId: randomUUID().slice(0, 8),
    timestamp: new Date().toISOString(),
    fixtureName,
    mode: options.mode,
    maxRetries,
    maxCostUsd,
    publisher: options.prPublisher,
  });

  const rawHtml = readFileSync(fixtureAbsPath, "utf8");
  const triage = triageSerpHtml(rawHtml);

  if (triage.action === "exit-healthy") {
    const entry = handoff.recordNoop(
      triage,
      "HEALTHY_NOOP",
      "Parser coverage healthy; zero LLM tokens spent.",
    );
    return { entry, triage };
  }

  if (triage.action === "escalate-ops") {
    const status =
      triage.classification === "ANTI_BOT_BLOCK" ? "HALTED_ANTI_BOT" : "HALTED_ENCRYPTED_REDIRECT";
    const entry = handoff.recordNoop(
      triage,
      status,
      `Circuit breaker halted (${triage.routeTo}): ${triage.reasons[0]}`,
    );
    return { entry, triage };
  }

  const { coverage, pruned } = triage;
  if (!options.ignoreDedup && hasActiveDriftSignature(ledgerPath, coverage.driftSignature)) {
    const entry = handoff.recordNoop(
      triage,
      "SKIPPED_DUPLICATE_PR",
      `Active PR already recorded for drift signature ${coverage.driftSignature}; skipped duplicate run.`,
    );
    return { entry, triage };
  }

  const defaults = createProviderAdapters(options.mode);
  const actor = options.actor ?? defaults.actor;
  const llmJudge = options.llmJudge !== undefined ? options.llmJudge : defaults.llmJudge;

  const branchName = `heal/google-serp-${coverage.driftSignature}`;
  const sandbox = createPatchSandbox(options.repoRoot, branchName);
  const rubricPath = path.join(options.repoRoot, "evals/judge-rubric.md");

  let totalCostUsd = 0;
  let attempts = 0;
  let failureHistory: string[] = [];
  let lastJudge: JudgeVerdict | undefined;
  let lastVerifications: FixtureVerification[] = [];
  let changedFiles: string[] = [];
  let succeeded = false;

  try {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (totalCostUsd >= maxCostUsd) {
        failureHistory.push(`Budget ceiling $${maxCostUsd.toFixed(2)} reached before attempt ${attempt}`);
        break;
      }

      attempts = attempt;
      sandbox.reset();

      const actorRes = actor.run({
        worktreePath: sandbox.worktreePath,
        prunedHtml: pruned?.prunedHtml ?? rawHtml,
        violations: coverage.violations,
        previousFailures: failureHistory,
        attempt,
      });
      totalCostUsd = Number((totalCostUsd + actorRes.estimatedCostUsd).toFixed(4));

      // Gate 1: Parser-only write-scope check and full unified diff capture (including untracked files).
      const inspection = sandbox.inspectChanges();
      changedFiles = inspection.changedFiles;
      if (!inspection.allowed) {
        failureHistory = inspection.violations;
        continue;
      }

      // Gate 2: Deterministic oracle (tsc + Vitest + legacy v1 + drifted v2 + unseen hold-out).
      const verification = sandbox.verify(fixtureAbsPath);
      lastVerifications = verification.verifications;
      if (!verification.passed) {
        failureHistory = [verification.error ?? "Deterministic verification failed"];
        continue;
      }

      // Gate 3: Independent adversarial diff Judge (static pre-gate + optional fresh-context LLM).
      const targetAfter = verification.verifications.find((v) => v.role === "drifted-target");
      const judge = auditPatchDiff({
        rubricPath,
        diff: inspection.diff,
        beforeSummary: `organic=${coverage.organicCount}, cleanLinks=${Math.round(coverage.cleanLinkRate * 100)}%, aiOverview=${coverage.aiOverviewExtracted}`,
        afterSummary: `organic=${targetAfter?.organicCount ?? 0}, cleanLinks=${Math.round((targetAfter?.cleanLinkRate ?? 0) * 100)}%, aiOverview=${targetAfter?.aiOverviewExtracted ?? false}`,
        llmJudge,
      });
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
      const { entry, escalationReport } = handoff.recordEscalation({
        triage,
        attempts,
        estimatedCostUsd: totalCostUsd,
        failures: failureHistory,
        judge: lastJudge,
      });
      return {
        entry,
        triage,
        verifications: lastVerifications,
        judge: lastJudge,
        escalationReport,
      };
    }

    const { entry, prTitle, prBody } = handoff.recordHealed({
      triage,
      branchName,
      attempts,
      estimatedCostUsd: totalCostUsd,
      verifications: lastVerifications,
      changedFiles,
      judge: lastJudge,
      openPr: Boolean(options.openPr),
      onBeforePublish:
        options.openPr || options.keepBranch
          ? (title) => {
              sandbox.commit(changedFiles, title);
            }
          : undefined,
    });

    return {
      entry,
      triage,
      verifications: lastVerifications,
      judge: lastJudge,
      prTitle,
      prBody,
    };
  } finally {
    sandbox.cleanup(!(options.openPr || options.keepBranch));
  }
}
