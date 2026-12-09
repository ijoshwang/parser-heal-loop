import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { collectVerificationCases, evaluateVerificationCase } from "../src/loop/verify-worktree";
import { parseGoogleSerp } from "../src/parser/google-serp";

const REPO_ROOT = process.cwd();

describe("Google SERP baseline and promoted parser contract", () => {
  it("passes all baseline and promoted Eval Cases via shared worktree verifier", () => {
    const cases = collectVerificationCases(null, REPO_ROOT);
    const baselineCases = cases.filter((c) => c.role === "baseline");
    expect(baselineCases.length).toBeGreaterThanOrEqual(2);

    for (const testCase of cases) {
      const result = evaluateVerificationCase(testCase);
      expect(
        result.healthy,
        `${result.name} (${result.role}) failed: ${result.violations.join("; ")}`,
      ).toBe(true);
      expect(result.exactMatch, `${result.name} expected exact JSON match`).toBe(true);
      expect(result.violations).toEqual([]);
    }
  });

  it("preserves nullable optional fields (missing snippet, no AI Overview, final page)", () => {
    const html = readFileSync(
      path.join(REPO_ROOT, "fixtures/baseline/google-v1-optional-fields.html"),
      "utf8",
    );
    const parsed = parseGoogleSerp(html);
    expect(parsed.organic_results[1]?.snippet).toBeNull();
    expect(parsed.ai_overview).toBeNull();
    expect(parsed.pagination.next_url).toBeNull();
  });
});
