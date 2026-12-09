import { execFileSync } from "node:child_process";
import type { CoverageReport } from "./detect.js";
import type { JudgeVerdict } from "./judge.js";
import type { PrunedHtmlResult } from "./prune-html.js";

export interface FixtureVerificationRow {
  name: string;
  role: string;
  healthy: boolean;
  organicCount: number;
  cleanLinkRate: number;
  aiOverviewExtracted: boolean;
  paginationNextPresent: boolean;
  violations: string[];
}

export interface PrBundleInput {
  fixtureName: string;
  driftSignature: string;
  mode: string;
  attempts: number;
  estimatedCostUsd: number;
  pruned: PrunedHtmlResult;
  before: CoverageReport;
  verifications: FixtureVerificationRow[];
  changedFiles: string[];
  judge: JudgeVerdict;
}

export function buildHealPrTitle(fixtureName: string, driftSignature: string): string {
  return `fix(parser): heal Google SERP DOM drift [${driftSignature}] (${fixtureName})`;
}

export function buildHealPrBody(input: PrBundleInput): string {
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

- **Actor mode:** \`${input.mode}\` (${input.attempts} attempt${input.attempts === 1 ? "" : "s"}, max 2)
- **Write-scope Tamper Guard:** PASS (\`${input.changedFiles.join("`, `")}\` only; schemas, tests, fixtures, and workflows untouched)
- **DOM Context Pruning:** ${input.pruned.estimatedRawTokens} -> ${input.pruned.estimatedPrunedTokens} est. tokens (**${input.pruned.reductionPct}% reduction**)
- **Estimated run cost:** \`$${input.estimatedCostUsd.toFixed(2)}\` (cap \`$0.25\`)

## Fresh-Context Judge Verdict (\`${input.judge.mode}\`: ${input.judge.passed ? "PASS" : "FAIL"})

${judgeRows}
`;
}

export function buildEscalationReport(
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

export function openGitHubPr(
  repoRoot: string,
  branchName: string,
  title: string,
  body: string,
): string {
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
}
