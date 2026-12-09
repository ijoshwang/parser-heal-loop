import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { GoogleSerpOutput } from "../schema/google-serp";
import type { FixtureRole, FixtureVerification } from "./sandbox";
import { evaluateHtmlCoverage } from "./triage";

export interface VerificationCase {
  file: string;
  expectedPath: string | null;
  role: FixtureRole;
}

function describeExpectedMismatch(actual: GoogleSerpOutput, expected: GoogleSerpOutput): string[] {
  const diffs: string[] = [];

  if (actual.query !== expected.query) {
    diffs.push(
      `query mismatch (got ${JSON.stringify(actual.query)}, expected ${JSON.stringify(expected.query)})`,
    );
  }

  if (actual.organic_results.length !== expected.organic_results.length) {
    diffs.push(
      `organic_results length mismatch (got ${actual.organic_results.length}, expected ${expected.organic_results.length})`,
    );
  } else {
    for (let i = 0; i < expected.organic_results.length; i++) {
      const a = actual.organic_results[i];
      const e = expected.organic_results[i];
      if (!isDeepStrictEqual(a, e)) {
        const fields: Array<keyof NonNullable<typeof e>> = [
          "position",
          "title",
          "link",
          "domain",
          "snippet",
        ];
        const badFields = fields.filter((f) => a?.[f] !== e?.[f]);
        diffs.push(`organic_results[${i}] mismatch on fields [${badFields.join(", ")}]`);
      }
    }
  }

  if (!isDeepStrictEqual(actual.ai_overview, expected.ai_overview)) {
    diffs.push("ai_overview does not match expected output");
  }

  if (!isDeepStrictEqual(actual.pagination, expected.pagination)) {
    diffs.push("pagination does not match expected output");
  }

  if (diffs.length === 0) {
    diffs.push("parsed output does not deeply equal expected JSON");
  }
  return diffs;
}

export function collectVerificationCases(
  targetFixture: string | null,
  trustedRoot: string,
): VerificationCase[] {
  const cases: VerificationCase[] = [];

  // 1. Baseline legacy & optional-field snapshots (fixtures/baseline/)
  const baselineDir = path.join(trustedRoot, "fixtures/baseline");
  if (existsSync(baselineDir)) {
    for (const entry of readdirSync(baselineDir).sort()) {
      if (!entry.endsWith(".html")) {
        continue;
      }
      const htmlPath = path.join(baselineDir, entry);
      const expectedCandidate = path.join(baselineDir, entry.replace(/\.html$/, ".expected.json"));
      cases.push({
        file: htmlPath,
        expectedPath: existsSync(expectedCandidate) ? expectedCandidate : null,
        role: "baseline",
      });
    }
  }

  if (targetFixture) {
    // 2. Target drifted snapshot
    const resolvedTarget = path.resolve(targetFixture);
    const targetExpectedName = path.basename(resolvedTarget).replace(/\.html$/, ".expected.json");
    const hiddenTargetExpected = path.join(trustedRoot, "evals/verification", targetExpectedName);
    const siblingTargetExpected = resolvedTarget.replace(/\.html$/, ".expected.json");
    const targetExpected = existsSync(hiddenTargetExpected)
      ? hiddenTargetExpected
      : existsSync(siblingTargetExpected)
        ? siblingTargetExpected
        : null;

    cases.push({
      file: resolvedTarget,
      expectedPath: targetExpected,
      role: "drifted-target",
    });

    // 3. Hidden unseen holdout snapshot (evals/verification/)
    const holdoutHtml = path.join(trustedRoot, "evals/verification/google-v2-holdout.html");
    const holdoutExpected = path.join(
      trustedRoot,
      "evals/verification/google-v2-holdout.expected.json",
    );
    if (existsSync(holdoutHtml)) {
      cases.push({
        file: holdoutHtml,
        expectedPath: existsSync(holdoutExpected) ? holdoutExpected : null,
        role: "unseen-holdout",
      });
    }
  }

  // 4. Human-reviewed promoted Eval Cases (evals/promoted/; ignores *.draft.expected.json)
  const promotedDir = path.join(trustedRoot, "evals/promoted");
  if (existsSync(promotedDir)) {
    for (const entry of readdirSync(promotedDir).sort()) {
      if (!entry.endsWith(".html")) {
        continue;
      }
      const expectedCandidate = path.join(promotedDir, entry.replace(/\.html$/, ".expected.json"));
      if (!existsSync(expectedCandidate)) {
        continue;
      }
      cases.push({
        file: path.join(promotedDir, entry),
        expectedPath: expectedCandidate,
        role: "promoted-eval",
      });
    }
  }

  return cases;
}

export function evaluateVerificationCase({
  file,
  expectedPath,
  role,
}: VerificationCase): FixtureVerification {
  const html = readFileSync(file, "utf8");
  const report = evaluateHtmlCoverage(html);
  const violations = [...report.violations];
  let exactMatch: boolean | null = null;

  if (expectedPath) {
    const expected = JSON.parse(readFileSync(expectedPath, "utf8")) as GoogleSerpOutput;
    exactMatch = isDeepStrictEqual(report.parsed, expected);
    if (!exactMatch) {
      violations.push(...describeExpectedMismatch(report.parsed, expected));
    }
  }

  return {
    name: path.basename(file),
    role,
    healthy: violations.length === 0,
    exactMatch,
    organicCount: report.organicCount,
    cleanLinkRate: report.cleanLinkRate,
    aiOverviewExtracted: report.aiOverviewExtracted,
    paginationNextPresent: report.paginationNextPresent,
    violations,
  };
}

/**
 * Internal child-process entrypoint invoked by PatchSandbox.verify().
 * Runs inside the isolated git worktree as a fresh Node/tsx process so patched
 * `src/parser/**` modules are imported cleanly without ESM cache staleness, while
 * reading trusted verification fixtures and expected outputs from `trustedRoot`.
 */
function main(): void {
  const targetFixture = process.argv[2];
  const trustedRoot = process.argv[3] ? path.resolve(process.argv[3]) : process.cwd();

  if (!targetFixture) {
    console.error("Usage: tsx src/loop/verify-worktree.ts <target-fixture-path> [trusted-root]");
    process.exit(2);
  }

  const cases = collectVerificationCases(targetFixture, trustedRoot);
  const results: FixtureVerification[] = cases.map(evaluateVerificationCase);

  const allPassed = results.every((r) => r.healthy);
  console.log(JSON.stringify({ allPassed, results }, null, 2));
  process.exit(allPassed ? 0 : 1);
}

const isEntrypoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
