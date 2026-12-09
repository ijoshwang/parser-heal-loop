import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { PatchAuditVerdict } from "./judge";
import type { SandboxChangeInspection, SandboxVerificationResult } from "./sandbox";

export interface AttemptRecord {
  attempt: number;
  startedAt: string;
  completedAt: string;
  outcome:
    | "agent-error"
    | "scope-rejected"
    | "verification-failed"
    | "static-rejected"
    | "judge-rejected"
    | "passed";
  feedbackReceived: string[];
  failures: string[];
  inspection: SandboxChangeInspection;
  verification: SandboxVerificationResult | null;
  audit: PatchAuditVerdict | null;
}

/** Called before the next reset, publication, or workspace cleanup. */
export function writeAttemptRecord(artifactDir: string, record: AttemptRecord): void {
  const dir = path.join(artifactDir, "attempts", String(record.attempt).padStart(2, "0"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "candidate.patch"), record.inspection.diff, "utf8");
  if (record.inspection.changesFromPrevious !== null) {
    writeFileSync(
      path.join(dir, "changes-from-previous.patch"),
      record.inspection.changesFromPrevious,
      "utf8",
    );
  }
  writeFileSync(path.join(dir, "result.json"), `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

export function fencedCode(content: string, language: string): string {
  const longest = Math.max(2, ...(content.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${content.trimEnd()}\n${fence}`;
}

function judgeStatus(audit: PatchAuditVerdict | null): string {
  if (!audit) return "NOT RUN";
  if (audit.llmJudge.status === "skipped") return `SKIPPED (${audit.llmJudge.reason})`;
  return audit.llmJudge.passed ? "PASS" : "FAIL";
}

export function renderAttemptHistory(history: AttemptRecord[], attempts: number): string {
  if (history.length === 0) {
    return attempts > 1
      ? "**Attempt history:** earlier retry reasons are unavailable; only final outcomes were recorded."
      : "";
  }
  const lines = [
    "### Repair attempts",
    "",
    "Each attempt starts from the same baseline. The next Repair Agent receives the preceding failure reasons; the revision diff compares the two resulting candidates.",
    "",
  ];
  for (const [index, record] of history.entries()) {
    const previous = history[index - 1];
    lines.push(`**Attempt ${record.attempt} — ${record.outcome.toUpperCase()}**`, "");
    if (record.failures.length > 0) {
      lines.push(...record.failures.map((reason) => `- **Why it failed:** ${reason}`));
    }
    lines.push(
      `- **Checks:** Write scope ${record.inspection.allowed ? "PASS" : "FAIL"}; deterministic verification ${record.verification ? (record.verification.passed ? "PASS" : "FAIL") : "NOT RUN"}; static review ${record.audit ? (record.audit.staticDiffCheck.passed ? "PASS" : "FAIL") : "NOT RUN"}; LLM Judge ${judgeStatus(record.audit)}.`,
    );
    if (previous) {
      lines.push(
        `- **Changes since attempt ${previous.attempt}:** ${record.inspection.changesFromPrevious ? "See the revision diff below." : "No file changes between candidates."}`,
      );
      const oldJudge = previous.audit?.llmJudge;
      const newJudge = record.audit?.llmJudge;
      if (oldJudge?.status === "evaluated" && newJudge?.status === "evaluated") {
        for (const rejected of oldJudge.criteria.filter((criterion) => !criterion.passed)) {
          const reassessed = newJudge.criteria.find(
            (criterion) => criterion.criterion === rejected.criterion,
          );
          if (reassessed) {
            lines.push(
              `- **Judge reassessment — ${reassessed.criterion}:** FAIL → ${reassessed.passed ? "PASS" : "FAIL"}. ${reassessed.reason}`,
            );
          }
        }
      }
      lines.push(
        "",
        "<details>",
        `<summary>Attempt ${record.attempt}: changes from attempt ${previous.attempt}</summary>`,
        "",
        fencedCode(record.inspection.changesFromPrevious || "(no changes)", "diff"),
        "",
        "</details>",
      );
    }
    lines.push(
      "",
      "<details>",
      `<summary>Attempt ${record.attempt}: full patch, verification and Judge reasons</summary>`,
      "",
      `Recorded ${record.startedAt} → ${record.completedAt}.`,
      "",
      "**Feedback supplied to this attempt:**",
      "",
      fencedCode(
        record.feedbackReceived.join("\n") || "(first attempt; no prior feedback)",
        "text",
      ),
      "",
      "**Candidate patch against the baseline:**",
      "",
      fencedCode(record.inspection.diff || "(no file changes)", "diff"),
      "",
      "**Deterministic verification:**",
      "",
    );
    if (record.verification) {
      lines.push(
        ...record.verification.checks.map(
          (check) => `- ${check.name}: **${check.status.toUpperCase()}**`,
        ),
      );
      if (record.verification.error) lines.push("", fencedCode(record.verification.error, "text"));
      lines.push("", "| Snapshot | Role | Coverage | Exact JSON |", "| --- | --- | --- | --- |");
      for (const result of record.verification.verifications) {
        lines.push(
          `| ${result.name} | ${result.role} | ${result.healthy ? "PASS" : "FAIL"} | ${result.exactMatch === null ? "NOT AVAILABLE" : result.exactMatch ? "PASS" : "FAIL"} |`,
        );
      }
      for (const result of record.verification.verifications) {
        if (result.violations.length)
          lines.push(`\n${result.name}: ${result.violations.join("; ")}\n`);
      }
    } else {
      lines.push("Not run: the attempt stopped before verification.");
    }
    lines.push("", "**Static review:**", "");
    if (record.audit) {
      lines.push(
        ...record.audit.staticDiffCheck.criteria.map(
          (criterion) =>
            `- **${criterion.passed ? "PASS" : "FAIL"} — ${criterion.criterion}:** ${criterion.reason}`,
        ),
      );
    } else lines.push("Not run.");
    lines.push("", `**LLM Patch Judge: ${judgeStatus(record.audit)}**`, "");
    if (record.audit?.llmJudge.status === "evaluated") {
      lines.push(
        ...record.audit.llmJudge.criteria.map(
          (criterion) =>
            `- **${criterion.passed ? "PASS" : "FAIL"} — ${criterion.criterion}:** ${criterion.reason}`,
        ),
      );
    }
    lines.push("", "</details>", "");
  }
  lines.push(
    "Judge reassessments are recorded opinions; inspect the revision diff alongside the deterministic checks. Full command output is retained in each local `attempts/NN/result.json`.",
  );
  return lines.join("\n");
}
