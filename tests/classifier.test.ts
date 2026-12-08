import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyFailure } from "../src/loop/classifier.js";
import { evaluateHtmlCoverage } from "../src/loop/detect.js";
import { pruneSerpHtml } from "../src/loop/prune-html.js";

const REPO_ROOT = process.cwd();

function loadFixture(name: string): string {
  return readFileSync(path.join(REPO_ROOT, "fixtures", name), "utf8");
}

describe("Zero-LLM failure classifier & HTML context pruner", () => {
  it("marks healthy v1 fixture as HEALTHY with zero LLM healing", () => {
    const html = loadFixture("google-v1-healthy.html");
    const coverage = evaluateHtmlCoverage(html);
    const result = classifyFailure(html, coverage);

    expect(result.classification).toBe("HEALTHY");
    expect(result.allowSelfHeal).toBe(false);
    expect(result.routeTo).toBe("none");
  });

  it("halts on CAPTCHA / anti-bot challenge pages and routes to proxy-ops", () => {
    const html = loadFixture("google-v3-captcha-block.html");
    const coverage = evaluateHtmlCoverage(html);
    const result = classifyFailure(html, coverage);

    expect(coverage.healthy).toBe(false);
    expect(result.classification).toBe("ANTI_BOT_BLOCK");
    expect(result.allowSelfHeal).toBe(false);
    expect(result.routeTo).toBe("proxy-ops");
  });

  it("halts on encrypted google.com/goto redirect tokens and routes to resolver-team", () => {
    const html = loadFixture("google-v4-goto-redirect.html");
    const coverage = evaluateHtmlCoverage(html);
    const result = classifyFailure(html, coverage);

    expect(coverage.healthy).toBe(false);
    expect(result.classification).toBe("ENCRYPTED_REDIRECT");
    expect(result.allowSelfHeal).toBe(false);
    expect(result.routeTo).toBe("resolver-team");
  });

  it("identifies genuine DOM drift as safe to enter the self-healing loop", () => {
    const unknownFutureDriftHtml = `
      <!doctype html>
      <html><body>
        <form><input name="q" value="serp drift test" /></form>
        <main id="results-v99">
          <section data-future-card="v99"><h4>Result One</h4><p>Valid SERP text without block signals.</p></section>
          <section data-future-card="v99"><h4>Result Two</h4><p>Another organic result in a refactored layout.</p></section>
        </main>
      </body></html>
    `;
    const coverage = evaluateHtmlCoverage(unknownFutureDriftHtml);
    const result = classifyFailure(unknownFutureDriftHtml, coverage);

    expect(coverage.healthy).toBe(false);
    expect(result.classification).toBe("DOM_DRIFT");
    expect(result.allowSelfHeal).toBe(true);
    expect(result.routeTo).toBe("heal-loop");
  });

  it("prunes script/style/svg noise while preserving structural landmarks", () => {
    const html = loadFixture("google-v2-dom-drift.html");
    const pruned = pruneSerpHtml(html);

    expect(pruned.prunedHtml).not.toContain("<script");
    expect(pruned.prunedHtml).not.toContain("<style");
    expect(pruned.prunedHtml).not.toContain("<svg");
    expect(pruned.prunedHtml).toContain('data-serp-card="organic-v2"');
    expect(pruned.reductionPct).toBeGreaterThan(20);
  });
});
