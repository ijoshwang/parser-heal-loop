import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { JudgeVerdict } from "./judge.js";
import type { ProviderMode } from "./providers.js";
import type { FixtureVerification } from "./sandbox.js";
import type { CoverageReport, FailureClass, PrunedHtmlResult, SerpTriageResult } from "./triage.js";

export type LoopFinalStatus =
  | "HEALTHY_NOOP"
  | "HALTED_ANTI_BOT"
  | "HALTED_ENCRYPTED_REDIRECT"
  | "SKIPPED_DUPLICATE_PR"
  | "PR_READY"
  | "PR_OPENED"
  | "ESCALATED_FAIL_CLOSED";

export interface RunLedgerEntry {
  runId: string;
  timestamp: string;
  fixture: string;
  mode: ProviderMode;
  classification: FailureClass;
  driftSignature: string;
  rawHtmlTokens: number;
  prunedHtmlTokens: number;
  tokenReductionPct: number;
  attempts: number;
  estimatedCostUsd: number;
  judgePassed: boolean | null;
  finalStatus: LoopFinalStatus;
  branchName?: string;
  prUrl?: string;
  summary: string;
}

export interface PrPublishInput {
  repoRoot: string;
  branchName: string;
  title: string;
  body: string;
}

export interface PrPublisher {
  publish(input: PrPublishInput): string;
}

export const githubCliPrPublisher: PrPublisher = {
  publish({ repoRoot, branchName, title, body }: PrPublishInput): string {
    execFileSync("git", ["push", "-u", "origin", branchName], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

    return execFileSync(
      "gh",
      ["pr", "create", "--head", branchName, "--base", "main", "--title", title, "--body", body],
      {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
  },
};

export interface RunHandoffConfig {
  repoRoot: string;
  ledgerPath: string;
  runId: string;
  timestamp: string;
  fixtureName: string;
  mode: ProviderMode;
  maxRetries: number;
  maxCostUsd: number;
  publisher?: PrPublisher;
}

export interface HealedBundleInput {
  triage: SerpTriageResult;
  branchName: string;
  attempts: number;
  estimatedCostUsd: number;
  verifications: FixtureVerification[];
  changedFiles: string[];
  judge: JudgeVerdict;
  openPr: boolean;
  onBeforePublish?: (prTitle: string) => void;
}

export interface EscalationInput {
  triage: SerpTriageResult;
  attempts: number;
  estimatedCostUsd: number;
  failures: string[];
  judge?: JudgeVerdict;
}

function appendLedgerEntry(ledgerPath: string, entry: RunLedgerEntry): void {
  mkdirSync(path.dirname(ledgerPath), { recursive: true });
  appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, "utf8");
}

export function readLedgerEntries(ledgerPath: string): RunLedgerEntry[] {
  if (!existsSync(ledgerPath)) {
    return [];
  }
  return readFileSync(ledgerPath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as RunLedgerEntry);
}

export function hasActiveDriftSignature(ledgerPath: string, driftSignature: string): boolean {
  return readLedgerEntries(ledgerPath).some(
    (entry) =>
      entry.driftSignature === driftSignature &&
      (entry.finalStatus === "PR_OPENED" || entry.finalStatus === "PR_READY"),
  );
}

function buildHealPrTitle(fixtureName: string, driftSignature: string): string {
  return `fix(parser): heal Google SERP DOM drift [${driftSignature}] (${fixtureName})`;
}

function buildHealPrBody(input: {
  fixtureName: string;
  driftSignature: string;
  mode: ProviderMode;
  attempts: number;
  maxRetries: number;
  estimatedCostUsd: number;
  maxCostUsd: number;
  pruned: PrunedHtmlResult | null;
  before: CoverageReport;
  verifications: FixtureVerification[];
  changedFiles: string[];
  judge: JudgeVerdict;
}): string {
  const targetAfter = input.verifications.find((v) => v.role === "drifted-target");
  const pct = (rate: number): string => `${Math.round(rate * 100)}%`;

  const matrixRows = input.verifications
    .map(
      (v) =>
        `| \`${v.name}\` | ${v.role} | ${v.healthy ? "PASS" : "FAIL"} | ${v.organicCount} | ${pct(v.cleanLinkRate)} | ${v.aiOverviewExtracted ? "yes" : "no"} | ${v.paginationNextPresent ? "yes" : "no"} |`,
    )
    .join("\n");

  const judgeRows = input.judge.criteria
    .map((c) => `- **${c.passed ? "PASS" : "FAIL"} — ${c.criterion}:** ${c.reason}`)
    .join("\n");

  const pruningLine = input.pruned
    ? `${input.pruned.estimatedRawTokens} -> ${input.pruned.estimatedPrunedTokens} est. tokens (**${input.pruned.reductionPct}% reduction**)`
    : "skipped";

  return `## Summary

Autonomous self-healing loop detected a Google SERP DOM layout drift on \`${input.fixtureName}\` (drift signature \`${input.driftSignature}\`), verified it was not an anti-bot block or encrypted \`/goto\` redirect, patched \`src/parser/**\` inside an isolated \`git worktree\`, and passed all deterministic + fresh-context Judge gates.

> **Human handoff boundary:** This loop never auto-merges parser changes to \`main\`. If you edit this PR to catch an edge case, run \`npm run eval:promote -- --html <snapshot.html> --name <slug>\` to lock that correction in as a permanent regression fixture.

## Field-Coverage Delta (\`${input.fixtureName}\`)

| Metric | Before (3am Drift) | After (Healed) |
| --- | --- | --- |
| Organic results | ${input.before.organicCount} | ${targetAfter?.organicCount ?? 0} |
| Unwrapped clean URLs | ${pct(input.before.cleanLinkRate)} | ${pct(targetAfter?.cleanLinkRate ?? 0)} |
| AI Overview extracted | ${input.before.aiOverviewExtracted ? "yes" : "no"} | ${targetAfter?.aiOverviewExtracted ? "yes" : "no"} |
| Pagination \`next_url\` | ${input.before.paginationNextPresent ? "yes" : "no"} | ${targetAfter?.paginationNextPresent ? "yes" : "no"} |

## Regression & Unseen Hold-Out Matrix

| Fixture | Role | Status | Organic | Clean Links | AI Overview | Next URL |
| --- | --- | --- | --- | --- | --- | --- |
${matrixRows}

## Safety & Economics Ledger

- **Actor mode:** \`${input.mode}\` (${input.attempts} attempt${input.attempts === 1 ? "" : "s"}, max ${input.maxRetries})
- **Write-scope Tamper Guard:** PASS (\`${input.changedFiles.join("`, `")}\` only; schemas, tests, fixtures, and workflows untouched)
- **DOM Context Pruning:** ${pruningLine}
- **Estimated run cost:** \`$${input.estimatedCostUsd.toFixed(2)}\` (cap \`$${input.maxCostUsd.toFixed(2)}\`)

## Fresh-Context Judge Verdict (\`${input.judge.mode}\`: ${input.judge.passed ? "PASS" : "FAIL"})

${judgeRows}
`;
}

function buildEscalationReport(
  fixtureName: string,
  driftSignature: string,
  attempts: number,
  estimatedCostUsd: number,
  failures: string[],
): string {
  return [
    `FAIL-CLOSED ESCALATION [${driftSignature}] (${fixtureName})`,
    `Attempts: ${attempts} | Estimated cost: $${estimatedCostUsd.toFixed(2)} | No broken PR opened.`,
    "Blocking reasons:",
    ...failures.map((f) => `- ${f}`),
  ].join("\n");
}

/**
 * Deep Run Outcome & Handoff module.
 *
 * Owns ledger entry assembly, drift-signature deduplication, PR/escalation report
 * rendering with live run budgets, and PR publishing through an injected seam.
 */
export function createRunHandoff(config: RunHandoffConfig) {
  const publisher = config.publisher ?? githubCliPrPublisher;

  const baseEntry = (triage: SerpTriageResult) => ({
    runId: config.runId,
    timestamp: config.timestamp,
    fixture: config.fixtureName,
    mode: config.mode,
    classification: triage.classification,
    driftSignature: triage.coverage.driftSignature,
    rawHtmlTokens: triage.rawHtmlTokens,
    prunedHtmlTokens: triage.pruned?.estimatedPrunedTokens ?? 0,
    tokenReductionPct: triage.pruned?.reductionPct ?? 0,
  });

  return {
    recordNoop(triage: SerpTriageResult, finalStatus: LoopFinalStatus, summary: string): RunLedgerEntry {
      const entry: RunLedgerEntry = {
        ...baseEntry(triage),
        attempts: 0,
        estimatedCostUsd: 0,
        judgePassed: null,
        finalStatus,
        summary,
      };
      appendLedgerEntry(config.ledgerPath, entry);
      return entry;
    },

    recordEscalation(input: EscalationInput): { entry: RunLedgerEntry; escalationReport: string } {
      const escalationReport = buildEscalationReport(
        config.fixtureName,
        input.triage.coverage.driftSignature,
        input.attempts,
        input.estimatedCostUsd,
        input.failures,
      );
      const entry: RunLedgerEntry = {
        ...baseEntry(input.triage),
        attempts: input.attempts,
        estimatedCostUsd: input.estimatedCostUsd,
        judgePassed: input.judge?.passed ?? false,
        finalStatus: "ESCALATED_FAIL_CLOSED",
        summary: `Fail-closed after ${input.attempts} attempt(s): ${input.failures[0] ?? "unknown failure"}`,
      };
      appendLedgerEntry(config.ledgerPath, entry);
      return { entry, escalationReport };
    },

    recordHealed(input: HealedBundleInput): {
      entry: RunLedgerEntry;
      prTitle: string;
      prBody: string;
    } {
      const prTitle = buildHealPrTitle(config.fixtureName, input.triage.coverage.driftSignature);
      const prBody = buildHealPrBody({
        fixtureName: config.fixtureName,
        driftSignature: input.triage.coverage.driftSignature,
        mode: config.mode,
        attempts: input.attempts,
        maxRetries: config.maxRetries,
        estimatedCostUsd: input.estimatedCostUsd,
        maxCostUsd: config.maxCostUsd,
        pruned: input.triage.pruned,
        before: input.triage.coverage,
        verifications: input.verifications,
        changedFiles: input.changedFiles,
        judge: input.judge,
      });

      input.onBeforePublish?.(prTitle);

      const prUrl = input.openPr
        ? publisher.publish({
            repoRoot: config.repoRoot,
            branchName: input.branchName,
            title: prTitle,
            body: prBody,
          })
        : undefined;

      const finalStatus: LoopFinalStatus = prUrl ? "PR_OPENED" : "PR_READY";
      const entry: RunLedgerEntry = {
        ...baseEntry(input.triage),
        attempts: input.attempts,
        estimatedCostUsd: input.estimatedCostUsd,
        judgePassed: true,
        finalStatus,
        branchName: input.branchName,
        prUrl,
        summary: prUrl
          ? `Opened reviewable PR: ${prUrl}`
          : `Patch verified across v1 + v2 + unseen hold-out + Judge ($${input.estimatedCostUsd.toFixed(2)}); PR bundle ready.`,
      };
      appendLedgerEntry(config.ledgerPath, entry);
      return { entry, prTitle, prBody };
    },
  };
}
