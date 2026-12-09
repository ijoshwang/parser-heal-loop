import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateHtmlCoverage, triageSerpHtml } from "../src/loop/triage";

const REPO_ROOT = process.cwd();
const BASELINE_DIR = path.join(REPO_ROOT, "fixtures/baseline");
const SCENARIOS_DIR = path.join(REPO_ROOT, "fixtures/scenarios");

describe("Zero-LLM 5-Way SERP Triage", () => {
  it("classifies baseline v1 SERP as healthy without pruning HTML", () => {
    const html = readFileSync(path.join(BASELINE_DIR, "google-v1-healthy.html"), "utf8");
    const result = triageSerpHtml(html);

    expect(result.verdict).toBe("healthy");
    expect(result.action).toBe("exit-healthy");
    expect(result.routeTo).toBe("none");
    expect(result.coverage.healthy).toBe(true);
    expect(result.pruned).toBeNull();
  });

  it("classifies optional-fields final-page SERP as healthy (not false-positive drift)", () => {
    const html = readFileSync(path.join(BASELINE_DIR, "google-v1-optional-fields.html"), "utf8");
    const result = triageSerpHtml(html);

    expect(result.verdict).toBe("healthy");
    expect(result.action).toBe("exit-healthy");
    expect(result.coverage.healthy).toBe(true);
    expect(result.coverage.aiOverviewExtracted).toBe(false);
    expect(result.coverage.paginationNextPresent).toBe(false);
    expect(result.pruned).toBeNull();
  });

  it("classifies CAPTCHA / Access Block as blocked and routes to collection-ops at $0", () => {
    const html = readFileSync(path.join(SCENARIOS_DIR, "google-v3-access-block.html"), "utf8");
    const result = triageSerpHtml(html);

    expect(result.verdict).toBe("blocked");
    expect(result.action).toBe("escalate");
    expect(result.routeTo).toBe("collection-ops");
    expect(result.pruned).toBeNull();
  });

  it("classifies encrypted /goto?url= redirect snapshot as unsupported and routes to resolver-ops", () => {
    const html = readFileSync(
      path.join(SCENARIOS_DIR, "google-v4-unsupported-redirect.html"),
      "utf8",
    );
    const result = triageSerpHtml(html);

    expect(result.verdict).toBe("unsupported");
    expect(result.action).toBe("escalate");
    expect(result.routeTo).toBe("resolver-ops");
    expect(result.pruned).toBeNull();
  });

  it("classifies unrecognized HTTP 500 error page without SERP landmarks as unknown (fail-closed)", () => {
    const html = readFileSync(path.join(SCENARIOS_DIR, "google-v5-unknown-error.html"), "utf8");
    const result = triageSerpHtml(html);

    expect(result.verdict).toBe("unknown");
    expect(result.action).toBe("escalate");
    expect(result.routeTo).toBe("human-triage");
    expect(result.landmarks).toEqual([]);
    expect(result.pruned).toBeNull();
  });

  it("classifies genuine Layout Drift with SERP landmarks as drift and prunes DOM noise", () => {
    const syntheticDriftedHtml = `<!doctype html>
      <html>
        <head><style>.noise { display: none; }</style><script>window.__noise = "${"x".repeat(4000)}";</script></head>
        <body>
          <form action="/search"><input name="q" value="synthetic layout v99" /></form>
          <main id="search-results-v99">
            <section data-unknown-v99-card="true">
              <h3 data-v99-title>Unmatched Result Heading</h3>
              <p>Enough body text so this is clearly a real SERP document rather than an empty JS challenge shell.</p>
            </section>
          </main>
        </body>
      </html>`;
    const result = triageSerpHtml(syntheticDriftedHtml);

    expect(result.verdict).toBe("drift");
    expect(result.action).toBe("repair");
    expect(result.routeTo).toBe("repair-loop");
    expect(result.landmarks.length).toBeGreaterThan(0);
    expect(result.pruned).not.toBeNull();
    if (!result.pruned) {
      throw new Error("Expected pruned HTML result");
    }
    expect(result.pruned.prunedChars).toBeLessThan(result.pruned.rawChars);
    expect(result.pruned.approxContextTokensAfter).toBeLessThan(
      result.pruned.approxContextTokensBefore,
    );
    expect(result.pruned.reductionPct).toBeGreaterThan(40);
    expect(result.pruned.prunedHtml).not.toContain("<script");
    expect(result.pruned.prunedHtml).not.toContain("<style");
  });

  it("strips all on* inline event handlers (onclick, onload, onerror, onmouseover) during DOM pruning", () => {
    const htmlWithHandlers = `<!doctype html>
      <html>
        <body onload="init()" onerror="report()">
          <form action="/search"><input name="q" value="event handler test" /></form>
          <main id="search-results-v99" onmouseover="trackHover()">
            <section data-unknown-v99-card="true" onclick="clickCard()" onfocus="focusCard()">
              <h3 data-v99-title>Unmatched Result Heading</h3>
              <img src="https://example.com/a.png" onload="imgLoaded()" onerror="imgError()" />
              <p>Enough body text so this is clearly a real SERP document rather than an empty JS challenge shell.</p>
            </section>
          </main>
        </body>
      </html>`;
    const result = triageSerpHtml(htmlWithHandlers);

    expect(result.verdict).toBe("drift");
    expect(result.pruned).not.toBeNull();
    const prunedHtml = result.pruned?.prunedHtml ?? "";
    expect(prunedHtml).not.toMatch(/\bon(?:click|load|error|mouseover|focus)\s*=/i);
    expect(prunedHtml).toContain('data-unknown-v99-card="true"');
  });

  it("produces distinct driftSignatures for different DOM layouts with identical boolean drops", () => {
    const layoutA = `<!doctype html><html><body>
      <form action="/search"><input name="q" value="test query" /></form>
      <main id="search-results-alpha"><article data-serp-card="alpha-v1"><h3>Result A</h3></article></main>
    </body></html>`;
    const layoutB = `<!doctype html><html><body>
      <form action="/search"><textarea name="q">test query</textarea></form>
      <main id="search-results-beta"><article data-serp-card="beta-v9"><h3>Result B</h3></article></main>
    </body></html>`;

    const resA = triageSerpHtml(layoutA);
    const resB = triageSerpHtml(layoutB);

    expect(resA.verdict).toBe("drift");
    expect(resB.verdict).toBe("drift");
    expect(resA.coverage.driftSignature).not.toBe(resB.coverage.driftSignature);
  });

  it("passes all human-reviewed promoted Eval Cases in evals/promoted/", () => {
    const dir = path.join(REPO_ROOT, "evals/promoted");
    if (!existsSync(dir)) {
      return;
    }
    const htmlFiles = readdirSync(dir).filter((f) => f.endsWith(".html"));
    for (const file of htmlFiles) {
      const expectedPath = path.join(dir, file.replace(/\.html$/, ".expected.json"));
      if (!existsSync(expectedPath)) {
        continue; // Ignore unreviewed drafts
      }
      const html = readFileSync(path.join(dir, file), "utf8");
      const coverage = evaluateHtmlCoverage(html);
      expect(
        coverage.healthy,
        `Promoted Eval Case ${file} failed: ${coverage.violations.join("; ")}`,
      ).toBe(true);
      const expected = JSON.parse(readFileSync(expectedPath, "utf8"));
      expect(coverage.parsed).toEqual(expected);
    }
  });
});
