import path from "node:path";
import { runSelfHealingLoop } from "./orchestrator.js";
import type { ProviderMode } from "./providers.js";

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token || !token.startsWith("--")) {
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      i++;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function printScenarioResult(label: string, outcome: ReturnType<typeof runSelfHealingLoop>): void {
  const { entry } = outcome;
  const prunedLine =
    entry.prunedHtmlTokens > 0
      ? `${entry.rawHtmlTokens} -> ${entry.prunedHtmlTokens} est. tokens (-${entry.tokenReductionPct}%)`
      : `skipped (${entry.rawHtmlTokens} raw est. tokens; zero-LLM short-circuit)`;

  console.log(`\n=== ${label} ===`);
  console.log(`Fixture:        ${entry.fixture}`);
  console.log(`Classification: ${entry.classification} (signature: ${entry.driftSignature})`);
  console.log(`HTML Pruned:    ${prunedLine}`);
  console.log(
    `Execution:      mode=${entry.mode} attempts=${entry.attempts} cost=$${entry.estimatedCostUsd.toFixed(2)} judge=${entry.judgePassed === null ? "skipped" : entry.judgePassed ? "PASS" : "FAIL"}`,
  );
  console.log(`Final Status:   ${entry.finalStatus}`);
  console.log(`Summary:        ${entry.summary}`);
  if (outcome.prTitle) {
    console.log(`PR Title:       ${outcome.prTitle}`);
  }
  if (outcome.escalationReport) {
    console.log(outcome.escalationReport);
  }
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = process.cwd();

  if (args.suite === "replay") {
    const scenarios = [
      { label: "Scenario 1: Baseline Healthy SERP (v1)", file: "fixtures/google-v1-healthy.html" },
      { label: "Scenario 2: CAPTCHA / Anti-Bot Block (Circuit Breaker)", file: "fixtures/google-v3-captcha-block.html" },
      { label: "Scenario 3: Encrypted /goto Redirect (Circuit Breaker)", file: "fixtures/google-v4-goto-redirect.html" },
      { label: "Scenario 4: 3am Google DOM Drift (Full Self-Heal + Hold-Out + Judge)", file: "fixtures/google-v2-dom-drift.html" },
    ];

    for (const scenario of scenarios) {
      const outcome = runSelfHealingLoop({
        repoRoot,
        fixturePath: path.join(repoRoot, scenario.file),
        mode: "replay",
        ignoreDedup: true,
      });
      printScenarioResult(scenario.label, outcome);
    }
    return;
  }

  const fixture = typeof args.fixture === "string" ? args.fixture : "fixtures/google-v2-dom-drift.html";
  const mode = (typeof args.mode === "string" ? args.mode : "replay") as ProviderMode;
  const openPr = Boolean(args["open-pr"]);
  const keepBranch = Boolean(args["keep-branch"]);
  const ignoreDedup = Boolean(args["ignore-dedup"]);

  const outcome = runSelfHealingLoop({
    repoRoot,
    fixturePath: path.resolve(repoRoot, fixture),
    mode,
    openPr,
    keepBranch,
    ignoreDedup,
  });

  printScenarioResult(`Single Run (${fixture})`, outcome);
  if (outcome.prBody && Boolean(args["print-pr"])) {
    console.log("\n--- PR BODY ---\n");
    console.log(outcome.prBody);
  }
  if (outcome.entry.finalStatus === "ESCALATED_FAIL_CLOSED") {
    process.exit(1);
  }
}

main();
