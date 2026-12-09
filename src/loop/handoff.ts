import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  type AttemptRecord,
  fencedCode,
  renderAttemptHistory,
  writeAttemptRecord,
} from "./attempts";
import { type CostSummary, formatCostUsd, type ModelRate } from "./cost";
import type { PatchAuditVerdict } from "./judge";
import type { ProviderMode } from "./providers";
import type { FixtureVerification } from "./sandbox";
import type { CoverageReport, PrunedHtmlResult, SerpTriageResult, TriageVerdict } from "./triage";

export type LoopFinalStatus =
  | "HEALTHY_NOOP"
  | "HALTED_BLOCKED"
  | "HALTED_UNSUPPORTED"
  | "HALTED_UNKNOWN"
  | "SKIPPED_DUPLICATE"
  | "CANDIDATE_READY"
  | "PR_OPENED"
  | "ESCALATED_FAIL_CLOSED";

export type JudgeSummaryStatus = "pass" | "fail" | "skipped" | null;

export interface RunLedgerEntry {
  runId: string;
  timestamp: string;
  fixture: string;
  mode: ProviderMode;
  verdict: TriageVerdict;
  driftSignature: string;
  rawChars: number;
  prunedChars: number;
  approxContextTokensBefore: number;
  approxContextTokensAfter: number;
  contextReductionPct: number;
  attempts: number;
  modelsUsed: string[];
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number | null;
  staticCheckPassed: boolean | null;
  llmJudgeStatus: JudgeSummaryStatus;
  finalStatus: LoopFinalStatus;
  branchName?: string;
  branchRetained?: boolean;
  prUrl?: string;
  artifactDir: string;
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

export type PrStatusChecker = (repoRoot: string, prUrl: string) => boolean;

export const githubCliPrPublisher: PrPublisher = {
  publish({ repoRoot, branchName, title, body }: PrPublishInput): string {
    execFileSync("git", ["push", "-u", "origin", branchName], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

    return execFileSync(
      "gh",
      [
        "pr",
        "create",
        "--draft",
        "--head",
        branchName,
        "--base",
        "main",
        "--title",
        title,
        "--body",
        body,
      ],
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
  runsDir?: string;
  runId: string;
  timestamp: string;
  fixtureName: string;
  mode: ProviderMode;
  maxRetries: number;
  maxCostUsd: number;
  publisher?: PrPublisher;
  isPrOpen?: PrStatusChecker;
}

export interface CandidateBundleInput {
  triage: SerpTriageResult;
  branchName: string;
  branchRetained: boolean;
  attempts: number;
  costSummary: CostSummary;
  verifications: FixtureVerification[];
  changedFiles: string[];
  diff: string;
  audit: PatchAuditVerdict;
  openPr: boolean;
}

export interface EscalationInput {
  triage: SerpTriageResult;
  attempts: number;
  costSummary: CostSummary;
  failures: string[];
  verifications?: FixtureVerification[];
  changedFiles?: string[];
  diff?: string;
  audit?: PatchAuditVerdict;
}

function appendLedgerEntry(ledgerPath: string, entry: RunLedgerEntry): void {
  mkdirSync(path.dirname(ledgerPath), { recursive: true });
  appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, "utf8");
}

function writeRunArtifacts(
  artifactDir: string,
  payload: {
    entry: RunLedgerEntry;
    reportMarkdown: string;
    diff?: string;
    verifications?: FixtureVerification[];
    audit?: PatchAuditVerdict;
    costSummary?: CostSummary;
    failures?: string[];
    attemptHistory?: AttemptRecord[];
  },
): void {
  mkdirSync(artifactDir, { recursive: true });
  writeFileSync(
    path.join(artifactDir, "result.json"),
    `${JSON.stringify(
      {
        entry: payload.entry,
        verifications: payload.verifications ?? [],
        audit: payload.audit ?? null,
        costSummary: payload.costSummary ?? null,
        failures: payload.failures ?? [],
        attemptHistory: payload.attemptHistory ?? [],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  writeFileSync(
    path.join(artifactDir, "report.md"),
    `${payload.reportMarkdown.trimEnd()}\n`,
    "utf8",
  );
  if (payload.diff && payload.diff.trim().length > 0) {
    writeFileSync(path.join(artifactDir, "candidate.patch"), `${payload.diff.trimEnd()}\n`, "utf8");
  }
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

function localBranchExists(repoRoot: string, branchName: string): boolean {
  try {
    execFileSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], {
      cwd: repoRoot,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function isPullRequestOpen(repoRoot: string, prUrl: string): boolean {
  try {
    const raw = execFileSync("gh", ["pr", "view", prUrl, "--json", "state"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    }).trim();
    const parsed = JSON.parse(raw) as { state?: unknown };
    if (typeof parsed.state === "string") {
      return parsed.state.toUpperCase() === "OPEN";
    }
    return true;
  } catch {
    // Offline, unauthenticated, or `gh` unavailable: fall back conservatively to active.
    return true;
  }
}

/**
 * Deduplicates only when a prior ledger record represents an active, surviving
 * candidate (an open PR or a retained local branch that still exists).
 * Discarded dry runs and closed/merged PRs never block future repairs.
 */
export function hasActiveDriftSignature(
  repoRoot: string,
  ledgerPath: string,
  driftSignature: string,
  isPrOpen: PrStatusChecker = isPullRequestOpen,
): boolean {
  return readLedgerEntries(ledgerPath).some((entry) => {
    if (entry.driftSignature !== driftSignature) {
      return false;
    }
    if (entry.finalStatus === "PR_OPENED") {
      if (typeof entry.prUrl === "string" && entry.prUrl.length > 0) {
        return isPrOpen(repoRoot, entry.prUrl);
      }
      return true;
    }
    if (
      entry.finalStatus === "CANDIDATE_READY" &&
      entry.branchRetained === true &&
      typeof entry.branchName === "string" &&
      entry.branchName.length > 0
    ) {
      return localBranchExists(repoRoot, entry.branchName);
    }
    return false;
  });
}

function summarizeLlmJudgeStatus(audit?: PatchAuditVerdict): JudgeSummaryStatus {
  if (!audit) {
    return null;
  }
  if (audit.llmJudge.status === "skipped") {
    return "skipped";
  }
  return audit.llmJudge.passed ? "pass" : "fail";
}

function buildRepairPrTitle(fixtureName: string, driftSignature: string): string {
  return `fix(parser): repair Google SERP layout drift [${driftSignature}] (${fixtureName})`;
}

export function formatTokenUsageLine(costSummary: CostSummary): string {
  if (costSummary.calls.length === 0) {
    return "none (0 model calls)";
  }
  const unavailableCount = costSummary.calls.filter((c) => c.usage === null).length;
  if (unavailableCount === costSummary.calls.length) {
    return "unknown (usage unavailable)";
  }
  const { uncachedInputTokens, cachedInputTokens, outputTokens } = costSummary.totalUsage;
  const base = `uncached_input=${uncachedInputTokens}, cached_input=${cachedInputTokens}, output=${outputTokens}`;
  if (unavailableCount > 0) {
    return `${base} (partial; usage unavailable for ${unavailableCount} call${unavailableCount === 1 ? "" : "s"})`;
  }
  return base;
}

export function formatAppliedRatesLine(costSummary: CostSummary): string {
  if (costSummary.calls.length === 0) {
    return "none (zero model calls)";
  }
  const applied = new Map<string, ModelRate>();
  let unlistedCount = 0;
  for (const call of costSummary.calls) {
    if (call.rate && call.rateKey) {
      applied.set(call.rateKey, call.rate);
    } else {
      unlistedCount++;
    }
  }

  if (applied.size === 0) {
    return "unknown (unlisted model rate)";
  }

  const formatted = Array.from(applied.entries()).map(
    ([key, rate]) =>
      `\`${key}\` ($${rate.inputPerMillionUsd} in / $${rate.cachedInputPerMillionUsd} cached / $${rate.outputPerMillionUsd} out per 1M)`,
  );
  if (unlistedCount > 0) {
    formatted.push(
      `unknown (unlisted model rate for ${unlistedCount} call${unlistedCount === 1 ? "" : "s"})`,
    );
  }
  return formatted.join("; ");
}

/** Render the repo-local PR skill's template without another model invocation. */
function renderPrSkill(repoRoot: string, sections: Record<string, string>): string {
  const skillPath = path.join(repoRoot, ".agents/skills/pr/SKILL.md");
  const skill = readFileSync(skillPath, "utf8");
  const template = skill.match(/^```markdown\r?\n([\s\S]*?)^```[ \t]*$/m)?.[1];
  if (!template) {
    throw new Error("PR skill must contain a fenced markdown body template");
  }
  for (const name of Object.keys(sections)) {
    if (template.split(`{{${name}}}`).length !== 2) {
      throw new Error(`PR skill template must include {{${name}}} exactly once`);
    }
  }
  const rendered = template.replace(/\{\{([^{}]+)\}\}/g, (_slot, name: string) => {
    if (!Object.hasOwn(sections, name)) {
      throw new Error(`Unknown PR skill template slot: ${name}`);
    }
    return sections[name] ?? "";
  });
  return `${rendered.trim()}\n`;
}

function buildCandidateReportMarkdown(input: {
  repoRoot: string;
  diff: string;
  runId: string;
  fixtureName: string;
  driftSignature: string;
  mode: ProviderMode;
  attempts: number;
  maxRetries: number;
  maxCostUsd: number;
  attemptHistory: AttemptRecord[];
  costSummary: CostSummary;
  pruned: PrunedHtmlResult | null;
  before: CoverageReport;
  verifications: FixtureVerification[];
  changedFiles: string[];
  audit: PatchAuditVerdict;
}): string {
  const targetAfter = input.verifications.find((v) => v.role === "drifted-target");
  const pct = (rate: number): string => `${Math.round(rate * 100)}%`;

  const matrixRows = input.verifications
    .map((v) => {
      const exactCol = v.exactMatch === null ? "n/a" : v.exactMatch ? "exact" : "MISMATCH";
      return `| \`${v.name}\` | ${v.role} | ${v.healthy ? "PASS" : "FAIL"} | ${exactCol} | ${v.organicCount} | ${pct(v.cleanLinkRate)} | ${v.aiOverviewExtracted ? "yes" : "no"} | ${v.paginationNextPresent ? "yes" : "no"} |`;
    })
    .join("\n");

  const staticRows = input.audit.staticDiffCheck.criteria
    .map((c) => `- **${c.passed ? "PASS" : "FAIL"} — ${c.criterion}:** ${c.reason}`)
    .join("\n");

  const llmJudgeSection =
    input.audit.llmJudge.status === "skipped"
      ? `### LLM Patch Judge: \`skipped\`\n\n- Reason: ${input.audit.llmJudge.reason}`
      : [
          `### LLM Patch Judge (\`${input.audit.llmJudge.provider}\`${input.audit.llmJudge.model ? ` / \`${input.audit.llmJudge.model}\`` : ""}): **${input.audit.llmJudge.passed ? "PASS" : "FAIL"}**`,
          "",
          ...input.audit.llmJudge.criteria.map(
            (c) => `- **${c.passed ? "PASS" : "FAIL"} — ${c.criterion}:** ${c.reason}`,
          ),
        ].join("\n");

  const pruningLine = input.pruned
    ? `${input.pruned.rawChars} -> ${input.pruned.prunedChars} chars (~${input.pruned.approxContextTokensBefore} -> ~${input.pruned.approxContextTokensAfter} approx. context tokens, **${input.pruned.reductionPct}% reduction**)`
    : "skipped";

  const modelsLine =
    input.costSummary.modelsUsed.length > 0
      ? input.costSummary.modelsUsed.map((m) => `\`${m}\``).join(", ")
      : input.costSummary.calls.length > 0
        ? "CLI default (model ID not emitted by CLI)"
        : "none";

  const modeNotice =
    input.mode === "replay"
      ? "> **Mode notice (`replay`):** Executed offline with the deterministic replay patch. No live **Repair Agent** or LLM **Patch Judge** was invoked (`$0.00`)."
      : `> **Mode notice (\`${input.mode}\`):** Executed live (${modelsLine}). Human review and merge remain mandatory.`;

  const exactCount = input.verifications.filter((v) => v.exactMatch === true).length;
  const missingExpected = input.verifications.filter((v) => v.exactMatch === null).length;
  const llmStatus = summarizeLlmJudgeStatus(input.audit) ?? "not recorded";
  const extractionLine = (result: FixtureVerification | CoverageReport | undefined): string =>
    result
      ? `${result.organicCount} Organic Results; ${pct(result.cleanLinkRate)} clean URLs; AI Overview ${result.aiOverviewExtracted ? "present" : "absent"}; next_url ${result.paginationNextPresent ? "present" : "absent"}.`
      : "not recorded (no target verification result)";
  const flow = [
    "SERP Snapshot -> Layout Drift",
    `  -> ${input.mode === "replay" ? "Predefined replay patch" : "Repair Agent"} (${input.attempts} attempt${input.attempts === 1 ? "" : "s"})`,
    `  -> Deterministic Verification (${exactCount}/${input.verifications.length} exact JSON matches)`,
    `  -> Static Diff Pre-Check (${input.audit.staticDiffCheck.passed ? "PASS" : "FAIL"})`,
    `  -> Patch Judge (${llmStatus.toUpperCase()})`,
    "  -> Candidate Patch for human review (optional Draft PR)",
  ].join("\n");
  const summary = [
    `Repair extraction for SERP Snapshot \`${input.fixtureName}\`.`,
    "",
    `**Trigger:** ${input.before.violations.join("; ") || "Layout Drift reported by triage"}.`,
    "",
    fencedCode(flow, "text"),
    "",
    modeNotice,
    "",
    `**Changed files:** \`${input.changedFiles.join("`, `")}\`.`,
    "",
    "<details>",
    "<summary>Inspect the Candidate Patch</summary>",
    "",
    fencedCode(input.diff, "diff"),
    "",
    "</details>",
  ].join("\n");

  const evidence = `- **Before:** ${extractionLine(input.before)}
- **After:** ${extractionLine(targetAfter)}
- **Deterministic Verification:** Typecheck and parser/triage tests passed; ${exactCount}/${input.verifications.length} snapshots matched their expected JSON exactly.
- **Patch review:** Static Diff Pre-Check ${input.audit.staticDiffCheck.passed ? "PASS" : "FAIL"}; LLM Patch Judge ${llmStatus.toUpperCase()}.
- **Evidence limits:** ${missingExpected > 0 ? `${missingExpected} snapshot(s) have no expected JSON and received coverage checks only. ` : ""}Results cover the supplied Eval Cases; other layouts still need review.

${renderAttemptHistory(input.attemptHistory, input.attempts)}

<details>
<summary>Verification matrix: baseline, target, holdout and promoted Eval Cases</summary>

Baseline cases check Regression; the target checks the reported Layout Drift; the holdout checks different content; promoted cases preserve human-reviewed examples.

| Snapshot | Role | Status | Expected JSON | Organic | Clean Links | AI Overview | Next URL |
| --- | --- | --- | --- | --- | --- | --- | --- |
${matrixRows}

</details>

<details>
<summary>Static checks and Patch Judge reasons</summary>

### Static Diff Pre-Check (\`$0.00\`): **${input.audit.staticDiffCheck.passed ? "PASS" : "FAIL"}**

${staticRows}

${llmJudgeSection}

</details>

<details>
<summary>Run details, isolation and cost accounting</summary>

- **Run:** \`${input.runId}\`; Layout Drift signature \`${input.driftSignature}\`.
- **Run mode:** \`${input.mode}\` (${input.attempts} attempt${input.attempts === 1 ? "" : "s"}, max ${input.maxRetries})
- **Write-scope enforcement:** PASS (\`${input.changedFiles.join("`, `")}\` only)
- **DOM context pruning (char-based):** ${pruningLine}
- **Models invoked:** ${modelsLine}
- **Applied model rates:** ${formatAppliedRatesLine(input.costSummary)}
- **Billed model token usage:** ${formatTokenUsageLine(input.costSummary)}
- **Rate-based cost estimate:** \`${formatCostUsd(input.costSummary.totalCostUsd)}\` (pre-attempt ceiling \`$${input.maxCostUsd.toFixed(2)}\`)

DOM pruning measures input size, not total billed-token savings. The ceiling checks accumulated known cost before an attempt; it is not a guaranteed total-spend limit.

</details>`;

  const mergeDanger = `**Door:** two-way

Revert the parser commit to restore the previous behavior, including the original Layout Drift. This workflow creates reviewable changes; it does not merge or deploy them.

**Blast Radius:** Parser

The changed parser paths can affect Organic Results, AI Overview and Pagination on other layouts. Passing these Eval Cases supports this Candidate Patch within the demonstrated scope.

**Reviewer decision:** Inspect the diff and Before/After evidence. Accept if they cover the intended demo behavior; request a focused correction if a required case is wrong or missing. Human review and merge remain mandatory.

If review reveals a new case, capture it with \`npm run eval:promote -- --html <snapshot.html> --name <slug>\`, inspect the draft expected JSON, then activate it with \`--confirm-reviewed\`.`;

  return renderPrSkill(input.repoRoot, { summary, evidence, mergeDanger });
}

function buildEscalationReport(input: {
  runId: string;
  fixtureName: string;
  driftSignature: string;
  verdict: TriageVerdict;
  attempts: number;
  costSummary: CostSummary;
  failures: string[];
}): string {
  return [
    `# Fail-Closed Escalation (${input.runId})`,
    "",
    `- **Snapshot:** \`${input.fixtureName}\``,
    `- **Triage Verdict:** \`${input.verdict}\` (signature \`${input.driftSignature}\`)`,
    `- **Attempts:** ${input.attempts}`,
    `- **Applied model rates:** ${formatAppliedRatesLine(input.costSummary)}`,
    `- **Billed model token usage:** ${formatTokenUsageLine(input.costSummary)}`,
    `- **Rate-based cost estimate:** \`${formatCostUsd(input.costSummary.totalCostUsd)}\``,
    "- **Action:** No PR opened.",
    "",
    "## Blocking Reasons",
    "",
    ...input.failures.map((f) => `- ${f}`),
  ].join("\n");
}

function buildNoopReport(input: {
  runId: string;
  fixtureName: string;
  triage: SerpTriageResult;
  finalStatus: LoopFinalStatus;
  summary: string;
}): string {
  return [
    `# Triage Outcome (${input.runId})`,
    "",
    `- **Snapshot:** \`${input.fixtureName}\``,
    `- **Triage Verdict:** \`${input.triage.verdict}\` (route: \`${input.triage.routeTo}\`, signature: \`${input.triage.coverage.driftSignature}\`)`,
    `- **Final Status:** \`${input.finalStatus}\``,
    `- **Model Cost:** \`$0.00\` (0 model calls)`,
    `- **Summary:** ${input.summary}`,
    "",
    "## Reasons",
    "",
    ...input.triage.reasons.map((r) => `- ${r}`),
  ].join("\n");
}

/**
 * Run Artifact, Ledger, Deduplication, and Draft PR Handoff module.
 */
export function createRunHandoff(config: RunHandoffConfig) {
  const publisher = config.publisher ?? githubCliPrPublisher;
  const runsDir = config.runsDir ?? path.dirname(config.ledgerPath);
  const artifactDir = path.join(runsDir, config.runId);
  const attemptHistory: AttemptRecord[] = [];

  const baseEntry = (triage: SerpTriageResult) => ({
    runId: config.runId,
    timestamp: config.timestamp,
    fixture: config.fixtureName,
    mode: config.mode,
    verdict: triage.verdict,
    driftSignature: triage.coverage.driftSignature,
    rawChars: triage.rawChars,
    prunedChars: triage.pruned?.prunedChars ?? 0,
    approxContextTokensBefore: triage.approxContextTokensBefore,
    approxContextTokensAfter: triage.pruned?.approxContextTokensAfter ?? 0,
    contextReductionPct: triage.pruned?.reductionPct ?? 0,
    artifactDir,
  });

  return {
    artifactDir,

    recordAttempt(record: AttemptRecord): void {
      writeAttemptRecord(artifactDir, record);
      attemptHistory.push(record);
    },

    hasActiveCandidate(driftSignature: string): boolean {
      return hasActiveDriftSignature(
        config.repoRoot,
        config.ledgerPath,
        driftSignature,
        config.isPrOpen,
      );
    },

    buildCandidateTitle(driftSignature: string): string {
      return buildRepairPrTitle(config.fixtureName, driftSignature);
    },

    recordNoop(
      triage: SerpTriageResult,
      finalStatus: LoopFinalStatus,
      summary: string,
    ): RunLedgerEntry {
      const entry: RunLedgerEntry = {
        ...baseEntry(triage),
        attempts: 0,
        modelsUsed: [],
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: 0,
        staticCheckPassed: null,
        llmJudgeStatus: null,
        finalStatus,
        summary,
      };
      const reportMarkdown = buildNoopReport({
        runId: config.runId,
        fixtureName: config.fixtureName,
        triage,
        finalStatus,
        summary,
      });
      writeRunArtifacts(artifactDir, { entry, reportMarkdown });
      appendLedgerEntry(config.ledgerPath, entry);
      return entry;
    },

    recordEscalation(input: EscalationInput): { entry: RunLedgerEntry; escalationReport: string } {
      const escalationReport = `${buildEscalationReport({
        runId: config.runId,
        fixtureName: config.fixtureName,
        driftSignature: input.triage.coverage.driftSignature,
        verdict: input.triage.verdict,
        attempts: input.attempts,
        costSummary: input.costSummary,
        failures: input.failures,
      })}\n\n${renderAttemptHistory(attemptHistory, input.attempts)}`;
      const entry: RunLedgerEntry = {
        ...baseEntry(input.triage),
        attempts: input.attempts,
        modelsUsed: input.costSummary.modelsUsed,
        uncachedInputTokens: input.costSummary.totalUsage.uncachedInputTokens,
        cachedInputTokens: input.costSummary.totalUsage.cachedInputTokens,
        outputTokens: input.costSummary.totalUsage.outputTokens,
        estimatedCostUsd: input.costSummary.totalCostUsd,
        staticCheckPassed: input.audit ? input.audit.staticDiffCheck.passed : null,
        llmJudgeStatus: summarizeLlmJudgeStatus(input.audit),
        finalStatus: "ESCALATED_FAIL_CLOSED",
        summary: `Fail-closed after ${input.attempts} attempt(s): ${input.failures[0] ?? "unknown failure"}`,
      };
      writeRunArtifacts(artifactDir, {
        entry,
        reportMarkdown: escalationReport,
        diff: input.diff,
        verifications: input.verifications,
        audit: input.audit,
        costSummary: input.costSummary,
        failures: input.failures,
        attemptHistory,
      });
      appendLedgerEntry(config.ledgerPath, entry);
      return { entry, escalationReport };
    },

    recordCandidate(input: CandidateBundleInput): {
      entry: RunLedgerEntry;
      prTitle: string;
      prBody: string;
    } {
      const prTitle = buildRepairPrTitle(config.fixtureName, input.triage.coverage.driftSignature);
      const prBody = buildCandidateReportMarkdown({
        repoRoot: config.repoRoot,
        diff: input.diff,
        runId: config.runId,
        fixtureName: config.fixtureName,
        driftSignature: input.triage.coverage.driftSignature,
        mode: config.mode,
        attempts: input.attempts,
        attemptHistory,
        maxRetries: config.maxRetries,
        maxCostUsd: config.maxCostUsd,
        costSummary: input.costSummary,
        pruned: input.triage.pruned,
        before: input.triage.coverage,
        verifications: input.verifications,
        changedFiles: input.changedFiles,
        audit: input.audit,
      });

      const prUrl = input.openPr
        ? publisher.publish({
            repoRoot: config.repoRoot,
            branchName: input.branchName,
            title: prTitle,
            body: prBody,
          })
        : undefined;

      const finalStatus: LoopFinalStatus = prUrl ? "PR_OPENED" : "CANDIDATE_READY";
      const llmStatus = summarizeLlmJudgeStatus(input.audit);
      const entry: RunLedgerEntry = {
        ...baseEntry(input.triage),
        attempts: input.attempts,
        modelsUsed: input.costSummary.modelsUsed,
        uncachedInputTokens: input.costSummary.totalUsage.uncachedInputTokens,
        cachedInputTokens: input.costSummary.totalUsage.cachedInputTokens,
        outputTokens: input.costSummary.totalUsage.outputTokens,
        estimatedCostUsd: input.costSummary.totalCostUsd,
        staticCheckPassed: input.audit.staticDiffCheck.passed,
        llmJudgeStatus: llmStatus,
        finalStatus,
        branchName: input.branchName,
        branchRetained: input.branchRetained,
        prUrl,
        summary: prUrl
          ? `Opened Draft PR: ${prUrl}`
          : `Candidate Patch verified (static=PASS, llmJudge=${llmStatus ?? "n/a"}, cost=${formatCostUsd(input.costSummary.totalCostUsd)}); Run Artifact saved.`,
      };
      writeRunArtifacts(artifactDir, {
        entry,
        reportMarkdown: prBody,
        diff: input.diff,
        verifications: input.verifications,
        audit: input.audit,
        costSummary: input.costSummary,
        attemptHistory,
      });
      appendLedgerEntry(config.ledgerPath, entry);
      return { entry, prTitle, prBody };
    },
  };
}
