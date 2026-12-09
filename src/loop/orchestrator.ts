import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { AttemptRecord } from "./attempts";
import { aggregateModelCalls, type CostSummary, type ModelCallRecord } from "./cost";
import {
  createRunHandoff,
  type LoopFinalStatus,
  type PrPublisher,
  type PrStatusChecker,
  type RunLedgerEntry,
} from "./handoff";
import { auditPatchDiff, type PatchAuditVerdict } from "./judge";
import {
  createProviderAdapters,
  type LlmJudgeAdapter,
  type ProviderMode,
  type RepairAgentAdapter,
} from "./providers";
import {
  createPatchSandbox,
  type FixtureVerification,
  type SandboxChangeInspection,
  type SandboxVerificationResult,
} from "./sandbox";
import { type SerpTriageResult, triageSerpHtml } from "./triage";

export interface LoopOptions {
  repoRoot: string;
  fixturePath: string;
  mode: ProviderMode;
  model?: string;
  judgeModel?: string;
  timeoutMs?: number;
  maxRetries?: number;
  maxCostUsd?: number;
  ledgerPath?: string;
  runsDir?: string;
  ignoreDedup?: boolean;
  openPr?: boolean;
  keepBranch?: boolean;
  repairAgent?: RepairAgentAdapter;
  llmJudge?: LlmJudgeAdapter | null;
  prPublisher?: PrPublisher;
  isPrOpen?: PrStatusChecker;
}

export interface LoopRunOutcome {
  entry: RunLedgerEntry;
  triage: SerpTriageResult;
  verifications?: FixtureVerification[];
  audit?: PatchAuditVerdict;
  costSummary?: CostSummary;
  artifactDir: string;
  prTitle?: string;
  prBody?: string;
  escalationReport?: string;
}

function summarizeVerifications(verifications: FixtureVerification[]): string {
  return verifications
    .map((v) => {
      const exact = v.exactMatch === null ? "n/a" : v.exactMatch ? "exact-match" : "MISMATCH";
      return `- ${v.name} (${v.role}): ${v.healthy ? "PASS" : "FAIL"}, expected=${exact}, organic=${v.organicCount}, cleanLinks=${Math.round(v.cleanLinkRate * 100)}%, aiOverview=${v.aiOverviewExtracted}, nextUrl=${v.paginationNextPresent}`;
    })
    .join("\n");
}

function haltStatusForVerdict(verdict: SerpTriageResult["verdict"]): LoopFinalStatus {
  if (verdict === "blocked") {
    return "HALTED_BLOCKED";
  }
  if (verdict === "unsupported") {
    return "HALTED_UNSUPPORTED";
  }
  return "HALTED_UNKNOWN";
}

export function runRepairLoop(options: LoopOptions): LoopRunOutcome {
  const maxRetries = options.maxRetries ?? 2;
  const maxCostUsd = options.maxCostUsd ?? 0.25;
  const ledgerPath = options.ledgerPath ?? path.join(options.repoRoot, "runs/ledger.local.jsonl");
  const fixtureAbsPath = path.resolve(options.fixturePath);
  const fixtureName = path.basename(fixtureAbsPath);

  const handoff = createRunHandoff({
    repoRoot: options.repoRoot,
    ledgerPath,
    runsDir: options.runsDir,
    runId: randomUUID().slice(0, 8),
    timestamp: new Date().toISOString(),
    fixtureName,
    mode: options.mode,
    maxRetries,
    maxCostUsd,
    publisher: options.prPublisher,
    isPrOpen: options.isPrOpen,
  });

  const rawHtml = readFileSync(fixtureAbsPath, "utf8");
  const triage = triageSerpHtml(rawHtml);

  if (triage.action === "exit-healthy") {
    const entry = handoff.recordNoop(
      triage,
      "HEALTHY_NOOP",
      "Extraction Contract healthy; zero model calls.",
    );
    return { entry, triage, artifactDir: handoff.artifactDir };
  }

  if (triage.action === "escalate") {
    const status = haltStatusForVerdict(triage.verdict);
    const entry = handoff.recordNoop(
      triage,
      status,
      `Circuit breaker halted (${triage.routeTo}): ${triage.reasons[0]}`,
    );
    return { entry, triage, artifactDir: handoff.artifactDir };
  }

  const { coverage, pruned } = triage;
  if (!options.ignoreDedup && handoff.hasActiveCandidate(coverage.driftSignature)) {
    const entry = handoff.recordNoop(
      triage,
      "SKIPPED_DUPLICATE",
      `Active PR or retained branch already exists for drift signature ${coverage.driftSignature}; skipped duplicate repair.`,
    );
    return { entry, triage, artifactDir: handoff.artifactDir };
  }

  const defaults = createProviderAdapters(options.mode, {
    model: options.model,
    judgeModel: options.judgeModel,
    timeoutMs: options.timeoutMs,
  });
  const repairAgent = options.repairAgent ?? defaults.repairAgent;
  const llmJudge = options.llmJudge !== undefined ? options.llmJudge : defaults.llmJudge;

  const branchName = `repair/google-serp-${coverage.driftSignature}`;
  const sandbox = createPatchSandbox(options.repoRoot, branchName, {
    baseRef: options.openPr ? "HEAD" : undefined,
  });
  const rubricPath = path.join(options.repoRoot, "evals/judge-rubric.md");

  const modelCalls: ModelCallRecord[] = [];
  let attempts = 0;
  let failureHistory: string[] = [];
  let lastAudit: PatchAuditVerdict | undefined;
  let lastVerifications: FixtureVerification[] = [];
  let changedFiles: string[] = [];
  let lastDiff = "";
  let succeeded = false;
  let branchRetained = false;

  try {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      const preAttemptCost = aggregateModelCalls(modelCalls);
      if (preAttemptCost.knownCostUsd >= maxCostUsd) {
        failureHistory.push(
          `Pre-attempt cost ceiling $${maxCostUsd.toFixed(2)} reached (known cost $${preAttemptCost.knownCostUsd.toFixed(4)}) before attempt ${attempt}`,
        );
        break;
      }

      attempts = attempt;
      sandbox.reset();
      // These summaries must describe this attempt, even when it stops at an earlier gate.
      lastAudit = undefined;
      lastVerifications = [];
      changedFiles = [];
      lastDiff = "";
      const startedAt = new Date().toISOString();
      const feedbackReceived = [...failureHistory];
      let inspection: SandboxChangeInspection | undefined;
      let verification: SandboxVerificationResult | null = null;
      let outcome: AttemptRecord["outcome"] = "agent-error";

      try {
        let agentRes: ReturnType<RepairAgentAdapter["run"]>;
        try {
          agentRes = repairAgent.run({
            workspacePath: sandbox.stagePath,
            prunedHtml: pruned?.prunedHtml ?? rawHtml,
            violations: coverage.violations,
            previousFailures: failureHistory,
            attempt,
          });
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          failureHistory = [`Repair Agent runtime error on attempt ${attempt}: ${detail}`];
          continue;
        }

        if (agentRes.provider !== "replay") {
          modelCalls.push({
            role: "repair-agent",
            provider: agentRes.provider,
            model: agentRes.model,
            usage: agentRes.usage,
            costUsd: agentRes.costUsd,
            rateKey: agentRes.rateKey,
            rate: agentRes.rate,
          });
        }

        // Gate 1: Write-scope enforcement on staged workspace & sync into git worktree.
        inspection = sandbox.inspectChanges();
        changedFiles = inspection.changedFiles;
        lastDiff = inspection.diff;
        if (!inspection.allowed) {
          outcome = "scope-rejected";
          failureHistory = inspection.violations;
          continue;
        }

        // Gate 2: Deterministic Verification (tsc + Vitest + exact expected outputs across baseline/target/holdout/promoted).
        verification = sandbox.verify(fixtureAbsPath);
        lastVerifications = verification.verifications;
        if (!verification.passed) {
          outcome = "verification-failed";
          failureHistory = [verification.error ?? "Deterministic Verification failed"];
          continue;
        }

        // Gate 3: Static diff pre-check + Fresh-context Patch Judge (live mode).
        const sourceFiles = sandbox.readReviewContext();
        const audit = auditPatchDiff({
          rubricPath,
          diff: inspection.diff,
          sourceFiles,
          verificationSummary: summarizeVerifications(verification.verifications),
          llmJudge,
          skipReason: options.mode === "replay" ? "replay mode (no live LLM invoked)" : undefined,
        });
        if (audit.llmJudge.status === "evaluated") {
          modelCalls.push({
            role: "patch-judge",
            provider: audit.llmJudge.provider,
            model: audit.llmJudge.model,
            usage: audit.llmJudge.usage,
            costUsd: audit.llmJudge.costUsd,
            rateKey: audit.llmJudge.rateKey,
            rate: audit.llmJudge.rate,
          });
        }
        lastAudit = audit;

        if (!audit.passed) {
          outcome = audit.staticDiffCheck.passed ? "judge-rejected" : "static-rejected";
          const failedStatic = audit.staticDiffCheck.criteria
            .filter((c) => !c.passed)
            .map((c) => `Static Check FAIL (${c.criterion}): ${c.reason}`);
          const failedLlm =
            audit.llmJudge.status === "evaluated"
              ? audit.llmJudge.criteria
                  .filter((c) => !c.passed)
                  .map((c) => `Patch Judge FAIL (${c.criterion}): ${c.reason}`)
              : [];
          failureHistory = [...failedStatic, ...failedLlm];
          continue;
        }

        succeeded = true;
        outcome = "passed";
        break;
      } finally {
        // Capture partial edits even if the Repair Agent throws, before any reset/cleanup.
        inspection ??= sandbox.inspectChanges();
        changedFiles = inspection.changedFiles;
        lastDiff = inspection.diff;
        handoff.recordAttempt({
          attempt,
          startedAt,
          completedAt: new Date().toISOString(),
          outcome,
          feedbackReceived,
          failures: outcome === "passed" ? [] : [...failureHistory],
          inspection,
          verification,
          audit: lastAudit ?? null,
        });
      }
    }

    const costSummary = aggregateModelCalls(modelCalls);

    if (!succeeded || !lastAudit) {
      const { entry, escalationReport } = handoff.recordEscalation({
        triage,
        attempts,
        costSummary,
        failures:
          failureHistory.length > 0 ? failureHistory : ["Repair failed without diagnostic detail"],
        verifications: lastVerifications,
        changedFiles,
        diff: lastDiff,
        audit: lastAudit,
      });
      return {
        entry,
        triage,
        verifications: lastVerifications,
        audit: lastAudit,
        costSummary,
        artifactDir: handoff.artifactDir,
        escalationReport,
      };
    }

    const shouldRetainBranch = Boolean(options.openPr || options.keepBranch);
    try {
      if (shouldRetainBranch) {
        const commitTitle = handoff.buildCandidateTitle(coverage.driftSignature);
        sandbox.commit(changedFiles, commitTitle);
        branchRetained = true;
      }

      const { entry, prTitle, prBody } = handoff.recordCandidate({
        triage,
        branchName,
        branchRetained: shouldRetainBranch,
        attempts,
        costSummary,
        verifications: lastVerifications,
        changedFiles,
        diff: lastDiff,
        audit: lastAudit,
        openPr: Boolean(options.openPr),
      });

      return {
        entry,
        triage,
        verifications: lastVerifications,
        audit: lastAudit,
        costSummary,
        artifactDir: handoff.artifactDir,
        prTitle,
        prBody,
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const { entry, escalationReport } = handoff.recordEscalation({
        triage,
        attempts,
        costSummary,
        failures: [`Commit or Draft PR publish failed: ${detail}`],
        verifications: lastVerifications,
        changedFiles,
        diff: lastDiff,
        audit: lastAudit,
      });
      return {
        entry,
        triage,
        verifications: lastVerifications,
        audit: lastAudit,
        costSummary,
        artifactDir: handoff.artifactDir,
        escalationReport,
      };
    }
  } finally {
    sandbox.cleanup(!branchRetained);
  }
}
