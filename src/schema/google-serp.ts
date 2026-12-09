import { z } from "zod";

const isCleanExternalUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const isGoogleRedirectWrapper =
      /(^|\.)google\.com$/i.test(parsed.hostname) &&
      (parsed.pathname === "/url" || parsed.pathname === "/goto");
    return !isGoogleRedirectWrapper;
  } catch {
    return false;
  }
};

export const CleanExternalUrlSchema = z
  .string()
  .url()
  .refine(isCleanExternalUrl, "URL must be unwrapped (not a google.com/url or /goto redirect)");

export const OrganicResultSchema = z.object({
  position: z.number().int().positive(),
  title: z.string().min(1),
  link: CleanExternalUrlSchema,
  domain: z.string().min(1),
  snippet: z.string().min(1).nullable(),
});

export const AiOverviewCitationSchema = z.object({
  title: z.string().min(1),
  link: CleanExternalUrlSchema,
});

export const AiOverviewSchema = z.object({
  summary: z.string().min(1),
  citations: z.array(AiOverviewCitationSchema).min(1),
});

export const PaginationSchema = z.object({
  current_page: z.number().int().positive(),
  next_url: z.string().url().nullable(),
});

export const GoogleSerpSchema = z.object({
  engine: z.literal("google"),
  query: z.string().min(1),
  organic_results: z.array(OrganicResultSchema),
  ai_overview: AiOverviewSchema.nullable(),
  pagination: PaginationSchema,
});

export type OrganicResult = z.infer<typeof OrganicResultSchema>;
export type AiOverview = z.infer<typeof AiOverviewSchema>;
export type GoogleSerpOutput = z.infer<typeof GoogleSerpSchema>;

export interface CoverageThresholds {
  minOrganicResults: number;
  minSnippetFillRate: number;
  minCleanLinkRate: number;
  requireAiOverviewWhenPresent: boolean;
  requirePaginationNext: boolean;
}

export const SERP_COVERAGE_THRESHOLDS: CoverageThresholds = {
  minOrganicResults: 3,
  minSnippetFillRate: 0,
  minCleanLinkRate: 1.0,
  requireAiOverviewWhenPresent: true,
  requirePaginationNext: false,
};
