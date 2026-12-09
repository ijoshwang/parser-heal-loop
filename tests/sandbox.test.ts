import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createPatchSandbox } from "../src/loop/sandbox.js";

const REPO_ROOT = process.cwd();

describe("Patch Sandbox module (real isolated git worktree)", () => {
  it("rejects zero edits, rejects edits outside src/parser/, captures untracked files in diff, and resets cleanly", () => {
    const branch = `test/sandbox-${Date.now()}`;
    const sandbox = createPatchSandbox(REPO_ROOT, branch);

    try {
      // 1. Zero modifications must fail inspection.
      const empty = sandbox.inspectChanges();
      expect(empty.allowed).toBe(false);
      expect(empty.violations[0]).toContain("zero file modifications");

      // 2. Edits outside src/parser/ are rejected immediately.
      writeFileSync(path.join(sandbox.worktreePath, "tests/parser.test.ts"), "// tampered\n", "utf8");
      const tampered = sandbox.inspectChanges();
      expect(tampered.allowed).toBe(false);
      expect(tampered.violations.some((v) => v.includes("tests/parser.test.ts"))).toBe(true);

      // 3. Reset clears tracked and untracked edits while preserving node_modules symlink.
      sandbox.reset();
      expect(existsSync(path.join(sandbox.worktreePath, "node_modules"))).toBe(true);
      expect(sandbox.inspectChanges().changedFiles).toEqual([]);

      // 4. Newly created untracked file inside src/parser/ is allowed AND included in unified diff.
      const newParserHelper = path.join(sandbox.worktreePath, "src/parser/temp-helper.ts");
      writeFileSync(newParserHelper, "export const TEMP_HELPER = 1;\n", "utf8");
      const allowed = sandbox.inspectChanges();
      expect(allowed.allowed).toBe(true);
      expect(allowed.changedFiles).toEqual(["src/parser/temp-helper.ts"]);
      expect(allowed.diff).toContain("src/parser/temp-helper.ts");
      expect(allowed.diff).toContain("export const TEMP_HELPER = 1;");

      // 5. Reset removes the untracked file cleanly.
      sandbox.reset();
      expect(existsSync(newParserHelper)).toBe(false);
    } finally {
      sandbox.cleanup(true);
    }
  });
});
