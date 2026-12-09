import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { type GoogleSerpOutput, GoogleSerpSchema } from "../schema/google-serp";
import { evaluateHtmlCoverage } from "./triage";

export interface PromoteEvalOptions {
  repoRoot: string;
  htmlPath: string;
  name: string;
  confirmReviewed: boolean;
}

export interface PromoteEvalResult {
  status: "draft-created" | "promoted";
  slug: string;
  htmlDest: string;
  jsonDest: string;
}

export function promoteEvalCase(options: PromoteEvalOptions): PromoteEvalResult {
  const slug = options.name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-|-$/g, "");
  if (!slug) {
    throw new Error("Invalid --name slug: must contain at least one alphanumeric character.");
  }

  const absHtml = path.resolve(options.repoRoot, options.htmlPath);
  const html = readFileSync(absHtml, "utf8");
  const report = evaluateHtmlCoverage(html);

  if (!report.healthy) {
    throw new Error(
      `Refusing to promote failing snapshot. Fix the parser first:\n${report.violations.map((v) => `- ${v}`).join("\n")}`,
    );
  }

  const destDir = path.join(options.repoRoot, "evals/promoted");
  const destHtml = path.join(destDir, `${slug}.html`);
  const draftJson = path.join(destDir, `${slug}.draft.expected.json`);
  const finalJson = path.join(destDir, `${slug}.expected.json`);

  if (options.confirmReviewed && !existsSync(draftJson)) {
    throw new Error(
      `Cannot promote '${slug}' with --confirm-reviewed before a reviewed draft exists (${path.relative(options.repoRoot, draftJson)}). Run \`npm run eval:promote -- --html ${options.htmlPath} --name ${slug}\` first to generate and inspect the draft JSON.`,
    );
  }

  mkdirSync(destDir, { recursive: true });
  if (path.resolve(absHtml) !== path.resolve(destHtml)) {
    copyFileSync(absHtml, destHtml);
  }

  if (!options.confirmReviewed) {
    writeFileSync(draftJson, `${JSON.stringify(report.parsed, null, 2)}\n`, "utf8");
    return {
      status: "draft-created",
      slug,
      htmlDest: destHtml,
      jsonDest: draftJson,
    };
  }

  const rawDraft = JSON.parse(readFileSync(draftJson, "utf8")) as unknown;
  const validated = GoogleSerpSchema.safeParse(rawDraft);
  if (!validated.success) {
    const detail = validated.error.issues
      .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
      .join("; ");
    throw new Error(`Reviewed draft JSON failed Extraction Contract validation: ${detail}`);
  }
  const reviewedExpected: GoogleSerpOutput = validated.data;
  if (!isDeepStrictEqual(report.parsed, reviewedExpected)) {
    throw new Error(
      `Current parser output does not match reviewed draft ${path.relative(options.repoRoot, draftJson)}. Update the parser or draft JSON before promoting.`,
    );
  }

  writeFileSync(finalJson, `${JSON.stringify(reviewedExpected, null, 2)}\n`, "utf8");
  rmSync(draftJson, { force: true });

  return {
    status: "promoted",
    slug,
    htmlDest: destHtml,
    jsonDest: finalJson,
  };
}

function parseArgs(argv: string[]): { html?: string; name?: string; confirmReviewed: boolean } {
  let html: string | undefined;
  let name: string | undefined;
  let confirmReviewed = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--html") {
      const val = argv[i + 1];
      if (!val || val.startsWith("--")) {
        throw new Error("Missing value for --html");
      }
      html = val;
      i++;
    } else if (token === "--name") {
      const val = argv[i + 1];
      if (!val || val.startsWith("--")) {
        throw new Error("Missing value for --name");
      }
      name = val;
      i++;
    } else if (token === "--confirm-reviewed") {
      confirmReviewed = true;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }

  return { html, name, confirmReviewed };
}

function main(): void {
  const usage =
    "Usage: npm run eval:promote -- --html <snapshot.html> --name <slug> [--confirm-reviewed]";
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(usage);
    process.exit(2);
  }

  if (!parsed.html || !parsed.name) {
    console.error(usage);
    process.exit(2);
  }

  const repoRoot = process.cwd();
  try {
    const result = promoteEvalCase({
      repoRoot,
      htmlPath: parsed.html,
      name: parsed.name,
      confirmReviewed: parsed.confirmReviewed,
    });

    if (result.status === "draft-created") {
      console.log("Draft Eval Case created (not yet active in Deterministic Verification):");
      console.log(`- HTML:  ${path.relative(repoRoot, result.htmlDest)}`);
      console.log(`- Draft: ${path.relative(repoRoot, result.jsonDest)}`);
      console.log("");
      console.log("Inspect and edit the draft JSON if needed, then activate it with:");
      console.log(
        `  npm run eval:promote -- --html ${parsed.html} --name ${result.slug} --confirm-reviewed`,
      );
    } else {
      console.log("Promoted human-reviewed Eval Case:");
      console.log(`- HTML:     ${path.relative(repoRoot, result.htmlDest)}`);
      console.log(`- Expected: ${path.relative(repoRoot, result.jsonDest)}`);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
