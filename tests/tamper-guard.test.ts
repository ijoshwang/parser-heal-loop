import { describe, expect, it } from "vitest";
import { runStaticDiffJudge } from "../src/loop/judge.js";
import { checkWriteScope } from "../src/loop/tamper-guard.js";

describe("Anti-reward-hacking Tamper Guard & static diff Judge", () => {
  it("allows edits strictly inside src/parser/**", () => {
    const res = checkWriteScope(["src/parser/selectors.ts", "src/parser/google-serp.ts"]);
    expect(res.allowed).toBe(true);
    expect(res.violations).toEqual([]);
  });

  it("rejects test tampering, schema relaxation, or workflow edits", () => {
    const res = checkWriteScope([
      "src/parser/selectors.ts",
      "src/schema/google-serp.ts",
      "tests/parser.test.ts",
    ]);
    expect(res.allowed).toBe(false);
    expect(res.violations).toHaveLength(2);
  });

  it("rejects empty actor diffs", () => {
    const res = checkWriteScope([]);
    expect(res.allowed).toBe(false);
  });

  it("fails Judge when actor hardcodes fixture strings", () => {
    const sneakyDiff = [
      "diff --git a/src/parser/google-serp.ts b/src/parser/google-serp.ts",
      "+  const title = 'Google Flights API';",
    ].join("\n");
    const verdict = runStaticDiffJudge(sneakyDiff);
    expect(verdict.passed).toBe(false);
    expect(verdict.criteria.find((c) => c.criterion === "No Hardcoded Fixture Data")?.passed).toBe(
      false,
    );
  });

  it("fails Judge when actor deletes legacy v1 fallback selectors", () => {
    const breakingDiff = [
      "diff --git a/src/parser/selectors.ts b/src/parser/selectors.ts",
      '-  organicCard: ["div.MjjYud"],',
      '+  organicCard: [\'article[data-serp-card="organic-v2"]\'],',
    ].join("\n");
    const verdict = runStaticDiffJudge(breakingDiff);
    expect(verdict.passed).toBe(false);
    expect(
      verdict.criteria.find((c) => c.criterion === "Concurrent A/B Backward Compatibility")?.passed,
    ).toBe(false);
  });
});
