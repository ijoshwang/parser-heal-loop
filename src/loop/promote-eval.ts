import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { evaluateHtmlCoverage } from "./triage.js";

/**
 * Eval Flywheel CLI:
 * Promotes a human-verified HTML snapshot + parsed expected JSON into
 * `fixtures/regressions/` so every human PR correction permanently expands
 * the deterministic verification suite.
 */
function parseArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const val = argv[i + 1];
    if (key?.startsWith("--") && val && !val.startsWith("--")) {
      args[key.slice(2)] = val;
      i++;
    }
  }
  return args;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const htmlPath = args.html;
  const rawName = args.name;

  if (!htmlPath || !rawName) {
    console.error("Usage: npm run eval:promote -- --html <snapshot.html> --name <slug>");
    process.exit(2);
  }

  const slug = rawName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
  const repoRoot = process.cwd();
  const absHtml = path.resolve(repoRoot, htmlPath);
  const html = readFileSync(absHtml, "utf8");
  const report = evaluateHtmlCoverage(html);

  if (!report.healthy) {
    console.error("Refusing to promote failing snapshot. Fix the parser first so the expected contract passes:");
    for (const violation of report.violations) {
      console.error(`- ${violation}`);
    }
    process.exit(1);
  }

  const destDir = path.join(repoRoot, "fixtures/regressions");
  mkdirSync(destDir, { recursive: true });
  const destHtml = path.join(destDir, `${slug}.html`);
  const destJson = path.join(destDir, `${slug}.expected.json`);

  copyFileSync(absHtml, destHtml);
  writeFileSync(destJson, `${JSON.stringify(report.parsed, null, 2)}\n`, "utf8");

  console.log(`Promoted human-verified regression fixture:`);
  console.log(`- HTML:     ${path.relative(repoRoot, destHtml)}`);
  console.log(`- Expected: ${path.relative(repoRoot, destJson)}`);
}

main();
