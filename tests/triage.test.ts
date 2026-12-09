import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { triageSerpHtml } from "../src/loop/triage.js";

const FIXTURES_DIR = path.resolve(process.cwd(), "fixtures");

describe("SERP Triage module (zero-LLM intake & conditional DOM pruning)", () => {
  it("exits healthy on baseline v1 SERP without pruning HTML", () => {
    const html = readFileSync(path.join(FIXTURES_DIR, "google-v1-healthy.html"), "utf8");
    const result = triageSerpHtml(html);

    expect(result.classification).toBe("HEALTHY");
    expect(result.action).toBe("exit-healthy");
    expect(result.routeTo).toBe("none");
    expect(result.coverage.healthy).toBe(true);
    expect(result.pruned).toBeNull();
  });

  it("halts CAPTCHA / anti-bot interstitials and routes to proxy-ops without pruning", () => {
    const html = readFileSync(path.join(FIXTURES_DIR, "google-v3-captcha-block.html"), "utf8");
    const result = triageSerpHtml(html);

    expect(result.classification).toBe("ANTI_BOT_BLOCK");
    expect(result.action).toBe("escalate-ops");
    expect(result.routeTo).toBe("proxy-ops");
    expect(result.pruned).toBeNull();
  });

  it("halts encrypted /goto?url= redirects and routes to resolver-team without pruning", () => {
    const html = readFileSync(path.join(FIXTURES_DIR, "google-v4-goto-redirect.html"), "utf8");
    const result = triageSerpHtml(html);

    expect(result.classification).toBe("ENCRYPTED_REDIRECT");
    expect(result.action).toBe("escalate-ops");
    expect(result.routeTo).toBe("resolver-team");
    expect(result.pruned).toBeNull();
  });

  it("classifies genuine DOM drift as healable and strips noise before model handoff", () => {
    const syntheticDriftedHtml = `<!doctype html>
      <html>
        <head><style>.noise { display: none; }</style><script>window.__noise = "${"x".repeat(4000)}";</script></head>
        <body>
          <input name="q" value="synthetic layout v99" />
          <section data-unknown-v99-card="true">
            <h3 data-v99-title>Unmatched Result Heading</h3>
            <p>Enough body text so this is clearly a real SERP document rather than an empty JS challenge shell or anti-bot wall.</p>
          </section>
        </body>
      </html>`;
    const result = triageSerpHtml(syntheticDriftedHtml);

    expect(result.classification).toBe("DOM_DRIFT");
    expect(result.action).toBe("heal");
    expect(result.routeTo).toBe("heal-loop");
    expect(result.pruned).not.toBeNull();
    expect(result.pruned!.reductionPct).toBeGreaterThan(40);
    expect(result.pruned!.prunedHtml).not.toContain("<script");
    expect(result.pruned!.prunedHtml).not.toContain("<style");
  });
});
