import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateHtmlCoverage } from "../src/loop/detect.js";
import { parseGoogleSerp } from "../src/parser/google-serp.js";
import { GoogleSerpSchema } from "../src/schema/google-serp.js";

const REPO_ROOT = process.cwd();

describe("Google SERP baseline parser & regression contract", () => {
  it("parses the v1 healthy golden fixture into exact expected JSON", () => {
    const html = readFileSync(path.join(REPO_ROOT, "fixtures/google-v1-healthy.html"), "utf8");
    const expected = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "fixtures/google-v1-healthy.expected.json"), "utf8"),
    );

    const parsed = parseGoogleSerp(html);
    expect(GoogleSerpSchema.safeParse(parsed).success).toBe(true);
    expect(parsed).toEqual(expected);

    const coverage = evaluateHtmlCoverage(html);
    expect(coverage.healthy).toBe(true);
    expect(coverage.organicCount).toBe(4);
    expect(coverage.cleanLinkRate).toBe(1);
    expect(coverage.aiOverviewExtracted).toBe(true);
    expect(coverage.paginationNextPresent).toBe(true);
  });

  it("passes all human-promoted regression fixtures in fixtures/regressions/", () => {
    const dir = path.join(REPO_ROOT, "fixtures/regressions");
    if (!existsSync(dir)) {
      return;
    }
    const htmlFiles = readdirSync(dir).filter((f) => f.endsWith(".html"));
    for (const file of htmlFiles) {
      const html = readFileSync(path.join(dir, file), "utf8");
      const coverage = evaluateHtmlCoverage(html);
      expect(coverage.healthy, `Promoted regression ${file} failed: ${coverage.violations.join("; ")}`).toBe(
        true,
      );
      const expectedPath = path.join(dir, file.replace(/\.html$/, ".expected.json"));
      if (existsSync(expectedPath)) {
        const expected = JSON.parse(readFileSync(expectedPath, "utf8"));
        expect(coverage.parsed).toEqual(expected);
      }
    }
  });
});
