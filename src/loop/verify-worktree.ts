import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { evaluateHtmlCoverage } from "./detect.js";

/**
 * Executed INSIDE the isolated git worktree as a fresh Node/tsx process so the
 * newly patched `src/parser/**` modules are imported cleanly without cache staleness.
 */
interface FixtureVerification {
  name: string;
  role: "legacy-v1" | "drifted-target" | "unseen-holdout" | "promoted-regression";
  healthy: boolean;
  organicCount: number;
  cleanLinkRate: number;
  aiOverviewExtracted: boolean;
  paginationNextPresent: boolean;
  violations: string[];
}

function main(): void {
  const targetFixture = process.argv[2];
  if (!targetFixture) {
    console.error("Usage: tsx src/loop/verify-worktree.ts <target-fixture-path>");
    process.exit(2);
  }

  const repoRoot = process.cwd();
  const checks: Array<{ file: string; role: FixtureVerification["role"] }> = [
    { file: path.join(repoRoot, "fixtures/google-v1-healthy.html"), role: "legacy-v1" },
    { file: path.resolve(targetFixture), role: "drifted-target" },
    { file: path.join(repoRoot, "fixtures/google-v2-holdout.html"), role: "unseen-holdout" },
  ];

  const regressionsDir = path.join(repoRoot, "fixtures/regressions");
  if (existsSync(regressionsDir)) {
    for (const entry of readdirSync(regressionsDir)) {
      if (entry.endsWith(".html")) {
        checks.push({
          file: path.join(regressionsDir, entry),
          role: "promoted-regression",
        });
      }
    }
  }

  const results: FixtureVerification[] = checks.map(({ file, role }) => {
    const html = readFileSync(file, "utf8");
    const report = evaluateHtmlCoverage(html);
    return {
      name: path.basename(file),
      role,
      healthy: report.healthy,
      organicCount: report.organicCount,
      cleanLinkRate: report.cleanLinkRate,
      aiOverviewExtracted: report.aiOverviewExtracted,
      paginationNextPresent: report.paginationNextPresent,
      violations: report.violations,
    };
  });

  const allPassed = results.every((r) => r.healthy);
  console.log(JSON.stringify({ allPassed, results }, null, 2));
  process.exit(allPassed ? 0 : 1);
}

main();
