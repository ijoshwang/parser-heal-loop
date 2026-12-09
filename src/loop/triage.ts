import { createHash } from "node:crypto";
import * as cheerio from "cheerio";
import { parseGoogleSerp } from "../parser/google-serp";
import {
  CleanExternalUrlSchema,
  type CoverageThresholds,
  type GoogleSerpOutput,
  GoogleSerpSchema,
  SERP_COVERAGE_THRESHOLDS,
} from "../schema/google-serp";

export type TriageVerdict = "healthy" | "blocked" | "unsupported" | "drift" | "unknown";

export type TriageAction = "exit-healthy" | "escalate" | "repair";

export type TriageRoute =
  | "none"
  | "collection-ops"
  | "resolver-ops"
  | "human-triage"
  | "repair-loop";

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

/**
 * Character-based context-size reduction metrics for DOM pruning.
 * Distinct from billed model token usage reported by provider CLIs.
 */
export interface PrunedHtmlResult {
  prunedHtml: string;
  rawChars: number;
  prunedChars: number;
  approxContextTokensBefore: number;
  approxContextTokensAfter: number;
  reductionPct: number;
}

export interface SerpTriageResult {
  verdict: TriageVerdict;
  action: TriageAction;
  routeTo: TriageRoute;
  reasons: string[];
  landmarks: string[];
  coverage: CoverageReport;
  rawChars: number;
  approxContextTokensBefore: number;
  pruned: PrunedHtmlResult | null;
}

const ANTI_BOT_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  {
    pattern: /unusual traffic from your computer network/i,
    label: "Google unusual-traffic interstitial",
  },
  { pattern: /\/sorry\/index/i, label: "Google /sorry/index challenge URL" },
  { pattern: /g-recaptcha|h-captcha|cf-turnstile/i, label: "CAPTCHA widget present in DOM" },
  {
    pattern: /verify you are human|checking your browser before accessing/i,
    label: "Anti-bot human verification prompt",
  },
];

function detectSerpLandmarks($: cheerio.CheerioAPI): string[] {
  const landmarks: string[] = [];

  if ($('form[action*="/search"]').length > 0) {
    landmarks.push("search-form");
  }
  if ($('input[name="q"], textarea[name="q"]').length > 0) {
    landmarks.push("query-input");
  }
  if ($('#search, [id^="search-results"]').length > 0) {
    landmarks.push("search-container");
  }
  if ($("div.MjjYud, [data-serp-card]").length > 0) {
    landmarks.push("result-cards");
  }
  if ($('main h3, article h3, h3.LC20lb, h3[data-role*="title"], section h3').length > 0) {
    landmarks.push("result-headings");
  }

  return landmarks;
}

function buildDomLandmarkFingerprint($: cheerio.CheerioAPI): string {
  const tokens = new Set<string>();

  $("main[id], section[id]").each((_idx, el) => {
    const id = $(el).attr("id")?.trim();
    if (id) {
      tokens.add(`id:${id}`);
    }
  });

  for (const attr of [
    "data-serp-card",
    "data-module",
    "data-role",
    "data-nav",
    "data-outbound-link",
  ]) {
    $(`[${attr}]`).each((_idx, el) => {
      const val = $(el).attr(attr)?.trim();
      if (val) {
        tokens.add(`${attr}=${val}`);
      }
    });
  }

  $("main > div[class], main > article[class], main > section[class]").each((_idx, el) => {
    const firstClass = $(el).attr("class")?.trim().split(/\s+/)[0];
    if (firstClass) {
      tokens.add(`class:${firstClass}`);
    }
  });

  if ($('input[name="q"]').length > 0) {
    tokens.add("query:input");
  }
  if ($('textarea[name="q"]').length > 0) {
    tokens.add("query:textarea");
  }

  return Array.from(tokens).sort().join(",");
}

function evaluateCoverageWithDom(
  html: string,
  $: cheerio.CheerioAPI,
  thresholds: CoverageThresholds,
): CoverageReport {
  const parsed = parseGoogleSerp(html);
  const schemaResult = GoogleSerpSchema.safeParse(parsed);
  const schemaErrors = schemaResult.success
    ? []
    : schemaResult.error.issues.map(
        (issue) => `${issue.path.join(".") || "root"}: ${issue.message}`,
      );

  const aiOverviewExpected =
    $('[data-ai-overview="true"], [data-module*="ai-overview"], .ai-overview-v1').length > 0;

  const organicCount = parsed.organic_results.length;
  const snippetFillRate =
    organicCount === 0
      ? 0
      : parsed.organic_results.filter(
          (r) => typeof r.snippet === "string" && r.snippet.trim().length > 0,
        ).length / organicCount;
  const cleanLinkRate =
    organicCount === 0
      ? 0
      : parsed.organic_results.filter((r) => CleanExternalUrlSchema.safeParse(r.link).success)
          .length / organicCount;
  const aiOverviewExtracted = parsed.ai_overview !== null;
  const paginationNextPresent = parsed.pagination.next_url !== null;

  const violations: string[] = [];
  if (!schemaResult.success) {
    violations.push(`Schema validation failed (${schemaErrors.slice(0, 3).join("; ")})`);
  }
  if (organicCount < thresholds.minOrganicResults) {
    violations.push(
      `Organic result count ${organicCount} < minimum ${thresholds.minOrganicResults}`,
    );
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

  const domFingerprint = buildDomLandmarkFingerprint($);
  const signatureSeed = [
    "google",
    `schema:${schemaResult.success ? "ok" : "fail"}`,
    `organic:${organicCount >= thresholds.minOrganicResults ? "ok" : "drop"}`,
    `snippets:${organicCount === 0 || snippetFillRate >= thresholds.minSnippetFillRate ? "ok" : "drop"}`,
    `links:${organicCount > 0 && cleanLinkRate >= thresholds.minCleanLinkRate ? "ok" : "wrapped"}`,
    `ai:${thresholds.requireAiOverviewWhenPresent && aiOverviewExpected && !aiOverviewExtracted ? "drop" : "ok"}`,
    `next:${thresholds.requirePaginationNext && !paginationNextPresent ? "drop" : "ok"}`,
    `dom:${domFingerprint || "none"}`,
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
    if (src?.startsWith("data:")) {
      $el.attr("src", "[base64-stripped]");
    }
    if ("attribs" in el && el.attribs) {
      for (const attrName of Object.keys(el.attribs)) {
        const lower = attrName.toLowerCase();
        if (
          lower.startsWith("on") ||
          lower === "style" ||
          lower === "jsaction" ||
          lower === "jscontroller"
        ) {
          $el.removeAttr(attrName);
        }
      }
    }
  });

  const prunedHtml =
    $.root()
      .html()
      ?.replace(/<!--[\s\S]*?-->/g, "")
      .replace(/[ \t]+/g, " ")
      .replace(/\n\s*\n+/g, "\n")
      .trim() ?? "";

  const prunedChars = prunedHtml.length;
  const reductionPct =
    rawChars === 0 ? 0 : Math.max(0, ((rawChars - prunedChars) / rawChars) * 100);

  return {
    prunedHtml,
    rawChars,
    prunedChars,
    approxContextTokensBefore: Math.ceil(rawChars / 4),
    approxContextTokensAfter: Math.ceil(prunedChars / 4),
    reductionPct: Number(reductionPct.toFixed(1)),
  };
}

/**
 * Evaluates parser extraction coverage against schema and threshold contracts.
 * Used by worktree verification and Eval Case promotion.
 */
export function evaluateHtmlCoverage(
  html: string,
  thresholds: CoverageThresholds = SERP_COVERAGE_THRESHOLDS,
): CoverageReport {
  const $ = cheerio.load(html);
  return evaluateCoverageWithDom(html, $, thresholds);
}

/**
 * Zero-LLM 5-way SERP Triage module.
 *
 * Classifies a SERP Snapshot into `healthy`, `blocked`, `unsupported`, `drift`,
 * or `unknown`, and runs conditional DOM pruning only when entering repair.
 */
export function triageSerpHtml(
  rawHtml: string,
  thresholds: CoverageThresholds = SERP_COVERAGE_THRESHOLDS,
): SerpTriageResult {
  const $ = cheerio.load(rawHtml);
  const rawChars = rawHtml.length;
  const approxContextTokensBefore = Math.ceil(rawChars / 4);
  const coverage = evaluateCoverageWithDom(rawHtml, $, thresholds);
  const landmarks = detectSerpLandmarks($);

  if (coverage.healthy) {
    return {
      verdict: "healthy",
      action: "exit-healthy",
      routeTo: "none",
      reasons: ["All Extraction Contract and coverage checks passed"],
      landmarks,
      coverage,
      rawChars,
      approxContextTokensBefore,
      pruned: null,
    };
  }

  const blockReasons = ANTI_BOT_PATTERNS.filter(({ pattern }) => pattern.test(rawHtml)).map(
    ({ label }) => label,
  );

  const bodyTextLength = $("body").text().replace(/\s+/g, " ").trim().length;
  if (
    blockReasons.length === 0 &&
    bodyTextLength < 120 &&
    landmarks.length === 0 &&
    $("h3, article, main").length === 0
  ) {
    blockReasons.push(`Empty or JS-challenge shell (body text ${bodyTextLength} chars)`);
  }

  if (blockReasons.length > 0) {
    return {
      verdict: "blocked",
      action: "escalate",
      routeTo: "collection-ops",
      reasons: [
        ...blockReasons,
        "Circuit breaker halted: never patch parser code against an Access Block",
      ],
      landmarks,
      coverage,
      rawChars,
      approxContextTokensBefore,
      pruned: null,
    };
  }

  const gotoLinks = $('a[href*="google.com/goto?url="], a[href^="/goto?url="]');
  if (gotoLinks.length >= 2) {
    return {
      verdict: "unsupported",
      action: "escalate",
      routeTo: "resolver-ops",
      reasons: [
        `Detected ${gotoLinks.length} encrypted google.com/goto?url= redirect tokens`,
        "Circuit breaker halted: Unsupported Redirect tokens require network/browser resolution, not HTML parser patching",
      ],
      landmarks,
      coverage,
      rawChars,
      approxContextTokensBefore,
      pruned: null,
    };
  }

  if (landmarks.length === 0) {
    return {
      verdict: "unknown",
      action: "escalate",
      routeTo: "human-triage",
      reasons: [
        "Extraction Contract failed without positive SERP document landmarks (e.g., error page, login wall, or unrelated HTML)",
        ...coverage.violations,
      ],
      landmarks,
      coverage,
      rawChars,
      approxContextTokensBefore,
      pruned: null,
    };
  }

  const pruned = pruneLoadedDom($, rawChars);
  return {
    verdict: "drift",
    action: "repair",
    routeTo: "repair-loop",
    reasons: [
      `SERP document landmarks detected (${landmarks.join(", ")}) without Access Block or Unsupported Redirect signals`,
      ...coverage.violations,
    ],
    landmarks,
    coverage,
    rawChars,
    approxContextTokensBefore,
    pruned,
  };
}
