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

export function evaluateHtmlCoverage(
  html: string,
  thresholds: CoverageThresholds = SERP_COVERAGE_THRESHOLDS,
): CoverageReport {
  const parsed = parseGoogleSerp(html);
  const schemaResult = GoogleSerpSchema.safeParse(parsed);
  const schemaErrors = schemaResult.success
    ? []
    : schemaResult.error.issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`);

  const $ = cheerio.load(html);
  const aiOverviewExpected = $('[data-ai-overview="true"], [data-module*="ai-overview"], .ai-overview-v1').length > 0;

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
    violations.push(`Snippet fill rate ${(snippetFillRate * 100).toFixed(0)}% < ${(thresholds.minSnippetFillRate * 100).toFixed(0)}%`);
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
