import * as cheerio from "cheerio";
import type { CoverageReport } from "./detect.js";

export type FailureClass =
  | "HEALTHY"
  | "ANTI_BOT_BLOCK"
  | "ENCRYPTED_REDIRECT"
  | "DOM_DRIFT";

export interface ClassificationResult {
  classification: FailureClass;
  allowSelfHeal: boolean;
  routeTo: "none" | "proxy-ops" | "resolver-team" | "heal-loop";
  reasons: string[];
}

const ANTI_BOT_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /unusual traffic from your computer network/i, label: "Google unusual-traffic interstitial" },
  { pattern: /\/sorry\/index/i, label: "Google /sorry/index challenge URL" },
  { pattern: /g-recaptcha|h-captcha|cf-turnstile/i, label: "CAPTCHA widget present in DOM" },
  { pattern: /verify you are human|checking your browser before accessing/i, label: "Anti-bot human verification prompt" },
];

/**
 * Deterministic zero-LLM circuit breaker.
 *
 * Runs BEFORE any model call so proxy/CAPTCHA walls and encrypted `/goto` redirect tokens
 * never trigger parser edits or waste LLM budget.
 */
export function classifyFailure(html: string, coverage: CoverageReport): ClassificationResult {
  if (coverage.healthy) {
    return {
      classification: "HEALTHY",
      allowSelfHeal: false,
      routeTo: "none",
      reasons: ["All schema and field-coverage thresholds passed"],
    };
  }

  const blockReasons = ANTI_BOT_PATTERNS
    .filter(({ pattern }) => pattern.test(html))
    .map(({ label }) => label);

  const $ = cheerio.load(html);
  const bodyTextLength = $("body").text().replace(/\s+/g, " ").trim().length;
  if (blockReasons.length === 0 && bodyTextLength < 120 && $("h3, article, main").length === 0) {
    blockReasons.push(`Empty or JS-challenge shell (body text ${bodyTextLength} chars)`);
  }

  if (blockReasons.length > 0) {
    return {
      classification: "ANTI_BOT_BLOCK",
      allowSelfHeal: false,
      routeTo: "proxy-ops",
      reasons: [
        ...blockReasons,
        "Circuit breaker halted: never patch CSS/parser code against an anti-bot challenge page",
      ],
    };
  }

  const gotoLinks = $('a[href*="google.com/goto?url="], a[href^="/goto?url="]');
  if (gotoLinks.length >= 2) {
    return {
      classification: "ENCRYPTED_REDIRECT",
      allowSelfHeal: false,
      routeTo: "resolver-team",
      reasons: [
        `Detected ${gotoLinks.length} encrypted google.com/goto?url= redirect tokens`,
        "Circuit breaker halted: encrypted redirect tokens require network/browser resolution, not HTML parser patching",
      ],
    };
  }

  return {
    classification: "DOM_DRIFT",
    allowSelfHeal: true,
    routeTo: "heal-loop",
    reasons: [
      "Valid SERP document structure detected without anti-bot or encrypted-redirect signals",
      ...coverage.violations,
    ],
  };
}
