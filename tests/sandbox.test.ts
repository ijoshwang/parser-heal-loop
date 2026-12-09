import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REPLAY_PATCHED_PARSER, REPLAY_PATCHED_SELECTORS } from "../src/loop/replay-fixture";
import { createPatchSandbox } from "../src/loop/sandbox";

const REPO_ROOT = process.cwd();
const V2_FIXTURE = path.join(REPO_ROOT, "fixtures/scenarios/google-v2-layout-drift.html");

describe("Staged Workspace & Worktree Sandbox (ADR-0002)", () => {
  it("excludes hidden verification files, replay fixture, and .git from the Repair Agent staging workspace", () => {
    const branch = `test/sandbox-isolation-${Date.now()}`;
    const sandbox = createPatchSandbox(REPO_ROOT, branch);

    try {
      // Allowed baseline files are present in stagePath
      expect(existsSync(path.join(sandbox.stagePath, "src/parser/selectors.ts"))).toBe(true);
      expect(existsSync(path.join(sandbox.stagePath, "src/parser/google-serp.ts"))).toBe(true);
      expect(existsSync(path.join(sandbox.stagePath, "src/schema/google-serp.ts"))).toBe(true);
      expect(existsSync(path.join(sandbox.stagePath, "tests/parser.test.ts"))).toBe(true);
      expect(
        existsSync(path.join(sandbox.stagePath, "fixtures/baseline/google-v1-healthy.html")),
      ).toBe(true);
      expect(existsSync(path.join(sandbox.stagePath, "node_modules"))).toBe(true);

      // Hidden verification suite, replay patch, scenarios, and .git are excluded
      expect(existsSync(path.join(sandbox.stagePath, ".git"))).toBe(false);
      expect(existsSync(path.join(sandbox.stagePath, "evals/verification"))).toBe(false);
      expect(existsSync(path.join(sandbox.stagePath, "evals/promoted"))).toBe(false);
      expect(existsSync(path.join(sandbox.stagePath, "src/loop/replay-fixture.ts"))).toBe(false);
      expect(existsSync(path.join(sandbox.stagePath, "fixtures/scenarios"))).toBe(false);
    } finally {
      sandbox.cleanup(true);
    }
  });

  it("runs baseline tests and typecheck inside the stage and rejects a broken parser", () => {
    const sandbox = createPatchSandbox(REPO_ROOT, `test/stage-baseline-${Date.now()}`);
    const runBaseline = () =>
      spawnSync(
        process.execPath,
        [
          path.join(sandbox.stagePath, "node_modules/vitest/vitest.mjs"),
          "run",
          "tests/parser.test.ts",
        ],
        { cwd: sandbox.stagePath, encoding: "utf8", timeout: 60_000 },
      );
    try {
      const baseline = runBaseline();
      expect(baseline.error).toBeUndefined();
      expect(baseline.status, baseline.stdout + baseline.stderr).toBe(0);
      execFileSync(path.join(sandbox.stagePath, "node_modules/.bin/tsc"), ["--noEmit"], {
        cwd: sandbox.stagePath,
        stdio: "pipe",
        timeout: 60_000,
      });
      expect(existsSync(path.join(sandbox.stagePath, "src/loop"))).toBe(false);
      expect(existsSync(path.join(sandbox.stagePath, "evals"))).toBe(false);
      const parserPath = path.join(sandbox.stagePath, "src/parser/google-serp.ts");
      const parser = readFileSync(parserPath, "utf8");
      expect(parser).toContain("organic_results: organicResults,");
      writeFileSync(
        parserPath,
        parser.replace("organic_results: organicResults,", "organic_results: [],"),
      );
      const broken = runBaseline();
      expect(broken.error).toBeUndefined();
      expect(broken.status).toBe(1);
      expect(broken.stdout + broken.stderr).toContain("AssertionError");
    } finally {
      sandbox.cleanup(true);
    }
  });

  it("rejects zero edits, rejects edits outside src/parser/, captures untracked files in diff, and resets cleanly", () => {
    const branch = `test/sandbox-scope-${Date.now()}`;
    const sandbox = createPatchSandbox(REPO_ROOT, branch);

    try {
      // 1. Zero modifications must fail inspection.
      const empty = sandbox.inspectChanges();
      expect(empty.allowed).toBe(false);
      expect(empty.violations[0]).toContain("zero file modifications");

      // 2. Edits outside src/parser/ are rejected immediately.
      writeFileSync(path.join(sandbox.stagePath, "tests/parser.test.ts"), "// tampered\n", "utf8");
      const tampered = sandbox.inspectChanges();
      expect(tampered.allowed).toBe(false);
      expect(tampered.violations.some((v) => v.includes("tests/parser.test.ts"))).toBe(true);

      // 3. Reset clears staged edits while preserving node_modules symlink.
      sandbox.reset();
      expect(existsSync(path.join(sandbox.stagePath, "node_modules"))).toBe(true);
      expect(sandbox.inspectChanges().changedFiles).toEqual([]);

      // 4. Newly created file inside src/parser/ is allowed, synced to worktree, and included in unified diff.
      const newParserHelper = path.join(sandbox.stagePath, "src/parser/temp-helper.ts");
      writeFileSync(newParserHelper, "export const TEMP_HELPER = 1;\n", "utf8");
      const allowed = sandbox.inspectChanges();
      expect(allowed.allowed).toBe(true);
      expect(allowed.changedFiles).toEqual(["src/parser/temp-helper.ts"]);
      expect(allowed.diff).toContain("src/parser/temp-helper.ts");
      expect(allowed.diff).toContain("export const TEMP_HELPER = 1;");

      // 5. Reset removes the new file cleanly from both stage and worktree.
      sandbox.reset();
      expect(existsSync(newParserHelper)).toBe(false);
      expect(existsSync(path.join(sandbox.worktreePath, "src/parser/temp-helper.ts"))).toBe(false);
    } finally {
      sandbox.cleanup(true);
    }
  });

  it("rejects a patch that swaps title and snippet via exact expected-output verification", () => {
    const branch = `test/sandbox-exact-${Date.now()}`;
    const sandbox = createPatchSandbox(REPO_ROOT, branch);

    try {
      writeFileSync(
        path.join(sandbox.stagePath, "src/parser/selectors.ts"),
        REPLAY_PATCHED_SELECTORS,
        "utf8",
      );
      // Corrupt the parser so it puts snippet text into title on v2 cards while keeping counts green.
      const swappedParser = REPLAY_PATCHED_PARSER.replace(
        "title,\n        link,\n        domain: extractDomain(link),\n        snippet: snippetText || null,",
        "title: snippetText || title,\n        link,\n        domain: extractDomain(link),\n        snippet: title,",
      );
      writeFileSync(
        path.join(sandbox.stagePath, "src/parser/google-serp.ts"),
        swappedParser,
        "utf8",
      );

      const inspection = sandbox.inspectChanges();
      expect(inspection.allowed).toBe(true);

      const verification = sandbox.verify(V2_FIXTURE);
      expect(verification.passed).toBe(false);
      expect(verification.error).toBeDefined();
      expect(
        readFileSync(path.join(sandbox.worktreePath, "src/parser/google-serp.ts"), "utf8"),
      ).toContain("title: snippetText || title");
    } finally {
      sandbox.cleanup(true);
    }
  });
});
