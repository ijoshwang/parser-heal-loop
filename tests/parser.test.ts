import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseGoogleSerp } from "../src/parser/google-serp";
import { GoogleSerpSchema } from "../src/schema/google-serp";

const REPO_ROOT = process.cwd();

describe("Google SERP baseline parser contract", () => {
  it("matches every baseline expected output without depending on hidden verification code", () => {
    const baselineDir = path.join(REPO_ROOT, "fixtures/baseline");
    const fixtures = readdirSync(baselineDir).filter((file) => file.endsWith(".html"));
    expect(fixtures.length).toBeGreaterThanOrEqual(2);

    for (const fixture of fixtures) {
      const parsed = parseGoogleSerp(readFileSync(path.join(baselineDir, fixture), "utf8"));
      const expected = JSON.parse(
        readFileSync(path.join(baselineDir, fixture.replace(/\.html$/, ".expected.json")), "utf8"),
      );
      expect(parsed, `${fixture} expected exact JSON match`).toEqual(expected);
      expect(GoogleSerpSchema.safeParse(parsed).success, `${fixture} schema`).toBe(true);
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
