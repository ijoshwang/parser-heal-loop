import { createHash } from "node:crypto";
import * as cheerio from "cheerio";
import { parseGoogleSerp } from "../parser/google-serp.js";
import {
  CleanExternalUrlSchema,
  GoogleSerpSchema,
  SERP_COVERAGE_THRESHOLDS,
  type CoverageThresholds,
  type GoogleSerpOutput,
} from "../schema/google-serp.js";

export type FailureClass =
  | "HEALTHY"
  | "ANTI_BOT_BLOCK"
  | "ENCRYPTED_REDIRECT"
  | "DOM_DRIFT";

export type TriageAction = "exit-healthy" | "escalate-ops" | "heal";

export interface CoverageReport {
  healthy: boolean;
  schemaValid: boolean;
  schemaErrors: string[];
  organicCount: number;
  snippetFillRate: number;
  cleanLinkRate: number;
  aiOverviewExpected: boolean;
  aiOverviewExtracted: boolean;
  paginationNextPresent: boolean;
  violations: string[];
  driftSignature: string;
  parsed: GoogleSerpOutput;
}

export interface PrunedHtmlResult {
  prunedHtml: string;
  rawChars: number;
  prunedChars: number;
  reductionPct: number;
  estimatedRawTokens: number;
  estimatedPrunedTokens: number;
}

export interface SerpTriageResult {
  classification: FailureClass;
  action: TriageAction;
  routeTo: "none" | "proxy-ops" | "resolver-team" | "heal-loop";
  reasons: string[];
  coverage: CoverageReport;
  rawHtmlTokens: number;
  pruned: PrunedHtmlResult | null;
}

const ANTI_BOT_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /unusual traffic from your computer network/i, label: "Google unusual-traffic interstitial" },
  { pattern: /\/sorry\/index/i, label: "Google /sorry/index challenge URL" },
  { pattern: /g-recaptcha|h-captcha|cf-turnstile/i, label: "CAPTCHA widget present in DOM" },
  { pattern: /verify you are human|checking your browser before accessing/i, label: "Anti-bot human verification prompt" },
];

function evaluateCoverageWithDom(
  html: string,
  $: cheerio.CheerioAPI,
  thresholds: CoverageThresholds,
): CoverageReport {
  const parsed = parseGoogleSerp(html);
  const schemaResult = GoogleSerpSchema.safeParse(parsed);
  const schemaErrors = schemaResult.success
    ? []
    : schemaResult.error.issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`);

  const aiOverviewExpected =
    $('[data-ai-overview="true"], [data-module*="ai-overview"], .ai-overview-v1').length > 0;

  const organicCount = parsed.organic_results.length;
  const snippetFillRate =
    organicCount === 0
      ? 0
      : parsed.organic_results.filter((r) => r.snippet.trim().length > 0).length / organicCount;
  const cleanLinkRate =
    organicCount === 0
      ? 0
      : parsed.organic_results.filter((r) => CleanExternalUrlSchema.safeParse(r.link).success).length /
        organicCount;
  const aiOverviewExtracted = parsed.ai_overview !== null;
  const paginationNextPresent = parsed.pagination.next_url !== null;

  const violations: string[] = [];
  if (!schemaResult.success) {
    violations.push(`Schema validation failed (${schemaErrors.slice(0, 3).join("; ")})`);
  }
  if (organicCount < thresholds.minOrganicResults) {
    violations.push(`Organic result count ${organicCount} < minimum ${thresholds.minOrganicResults}`);
  }
  if (organicCount > 0 && snippetFillRate < thresholds.minSnippetFillRate) {
    violations.push(
      `Snippet fill rate ${(snippetFillRate * 100).toFixed(0)}% < ${(thresholds.minSnippetFillRate * 100).toFixed(0)}%`,
    );
  }
  if (organicCount > 0 && cleanLinkRate < thresholds.minCleanLinkRate) {
    violations.push(`Clean unwrapped URL rate ${(cleanLinkRate * 100).toFixed(0)}% < 100%`);
  }
  if (thresholds.requireAiOverviewWhenPresent && aiOverviewExpected && !aiOverviewExtracted) {
    violations.push("AI Overview module present in DOM but extracted as null");
  }
  if (thresholds.requirePaginationNext && !paginationNextPresent) {
    violations.push("Pagination next_url missing");
  }

  const signatureSeed = [
    "google",
    `organic:${organicCount >= thresholds.minOrganicResults ? "ok" : "drop"}`,
    `links:${cleanLinkRate >= thresholds.minCleanLinkRate ? "ok" : "wrapped"}`,
    `ai:${aiOverviewExpected && !aiOverviewExtracted ? "drop" : "ok"}`,
    `next:${paginationNextPresent ? "ok" : "drop"}`,
  ].join("|");
  const driftSignature = createHash("sha256").update(signatureSeed).digest("hex").slice(0, 12);

  return {
    healthy: violations.length === 0,
    schemaValid: schemaResult.success,
    schemaErrors,
    organicCount,
    snippetFillRate,
    cleanLinkRate,
    aiOverviewExpected,
    aiOverviewExtracted,
    paginationNextPresent,
    violations,
    driftSignature,
    parsed,
  };
}

function pruneLoadedDom($: cheerio.CheerioAPI, rawChars: number): PrunedHtmlResult {
  $("script, style, noscript, svg, link, meta, iframe, template").remove();

  $("*").each((_idx, el) => {
    const $el = $(el);
    const src = $el.attr("src");
    if (src && src.startsWith("data:")) {
      $el.attr("src", "[base64-stripped]");
    }
    $el.removeAttr("style");
    $el.removeAttr("onclick");
    $el.removeAttr("jsaction");
    $el.removeAttr("jscontroller");
  });

  const prunedHtml =
    $.root()
      .html()
      ?.replace(/<!--[\s\S]*?-->/g, "")
      .replace(/[ \t]+/g, " ")
      .replace(/\n\s*\n+/g, "\n")
      .trim() ?? "";

  const prunedChars = prunedHtml.length;
  const reductionPct = rawChars === 0 ? 0 : Math.max(0, ((rawChars - prunedChars) / rawChars) * 100);

  return {
    prunedHtml,
    rawChars,
    prunedChars,
    reductionPct: Number(reductionPct.toFixed(1)),
    estimatedRawTokens: Math.ceil(rawChars / 4),
    estimatedPrunedTokens: Math.ceil(prunedChars / 4),
  };
}

/**
 * Evaluates parser extraction coverage against schema and threshold contracts.
 * Used by worktree verification and regression fixture promotion.
 */
export function evaluateHtmlCoverage(
  html: string,
  thresholds: CoverageThresholds = SERP_COVERAGE_THRESHOLDS,
): CoverageReport {
  const $ = cheerio.load(html);
  return evaluateCoverageWithDom(html, $, thresholds);
}

/**
 * Zero-LLM SERP Triage module.
 *
 * Performs coverage checks, anti-bot / encrypted-redirect circuit breaking, and
 * conditional DOM pruning in a single shared DOM pass before any model is invoked.
 */
export function triageSerpHtml(
  rawHtml: string,
  thresholds: CoverageThresholds = SERP_COVERAGE_THRESHOLDS,
): SerpTriageResult {
  const $ = cheerio.load(rawHtml);
  const rawHtmlTokens = Math.ceil(rawHtml.length / 4);
  const coverage = evaluateCoverageWithDom(rawHtml, $, thresholds);

  if (coverage.healthy) {
    return {
      classification: "HEALTHY",
      action: "exit-healthy",
      routeTo: "none",
      reasons: ["All schema and field-coverage thresholds passed"],
      coverage,
      rawHtmlTokens,
      pruned: null,
    };
  }

  const blockReasons = ANTI_BOT_PATTERNS.filter(({ pattern }) => pattern.test(rawHtml)).map(
    ({ label }) => label,
  );

  const bodyTextLength = $("body").text().replace(/\s+/g, " ").trim().length;
  if (blockReasons.length === 0 && bodyTextLength < 120 && $("h3, article, main").length === 0) {
    blockReasons.push(`Empty or JS-challenge shell (body text ${bodyTextLength} chars)`);
  }

  if (blockReasons.length > 0) {
    return {
      classification: "ANTI_BOT_BLOCK",
      action: "escalate-ops",
      routeTo: "proxy-ops",
      reasons: [
        ...blockReasons,
        "Circuit breaker halted: never patch CSS/parser code against an anti-bot challenge page",
      ],
      coverage,
      rawHtmlTokens,
      pruned: null,
    };
  }

  const gotoLinks = $('a[href*="google.com/goto?url="], a[href^="/goto?url="]');
  if (gotoLinks.length >= 2) {
    return {
      classification: "ENCRYPTED_REDIRECT",
      action: "escalate-ops",
      routeTo: "resolver-team",
      reasons: [
        `Detected ${gotoLinks.length} encrypted google.com/goto?url= redirect tokens`,
        "Circuit breaker halted: encrypted redirect tokens require network/browser resolution, not HTML parser patching",
      ],
      coverage,
      rawHtmlTokens,
      pruned: null,
    };
  }

  const pruned = pruneLoadedDom($, rawHtml.length);
  return {
    classification: "DOM_DRIFT",
    action: "heal",
    routeTo: "heal-loop",
    reasons: [
      "Valid SERP document structure detected without anti-bot or encrypted-redirect signals",
      ...coverage.violations,
    ],
    coverage,
    rawHtmlTokens,
    pruned,
  };
}
