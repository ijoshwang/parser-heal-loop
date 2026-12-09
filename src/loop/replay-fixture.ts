/**
 * Deterministic replay patch payload used exclusively by the offline `replay`
 * mode so the full orchestration, isolation, and verification pipeline can be
 * exercised without invoking live models.
 */
export const REPLAY_PATCHED_SELECTORS = `/**
 * Ordered fallback selector chains for the Google SERP parser.
 *
 * CRITICAL INVARIANT (Concurrent A/B Rollouts):
 * Always APPEND new layout selectors rather than deleting legacy v1 selectors,
 * because Google serves multiple DOM variants concurrently during rollouts.
 */
export interface GoogleSerpSelectors {
  queryInput: string[];
  organicCard: string[];
  organicLink: string[];
  organicTitle: string[];
  organicSnippet: string[];
  aiOverviewRoot: string[];
  aiOverviewSummary: string[];
  aiOverviewCitation: string[];
  paginationNext: string[];
}

export const GOOGLE_SERP_SELECTORS: GoogleSerpSelectors = {
  queryInput: ['input[name="q"]', 'textarea[name="q"]'],
  organicCard: ["div.MjjYud", 'article[data-serp-card="organic-v2"]'],
  organicLink: ["div.yuRUbf > a[href]", "a.zReHs[href]", "a[data-outbound-link][href]"],
  organicTitle: ["h3.LC20lb", 'h3[data-role="result-title"]'],
  organicSnippet: ["div.VwiC3b", 'p[data-role="result-snippet"]'],
  aiOverviewRoot: ["section.ai-overview-v1", 'div[data-module="ai-overview-v2"]'],
  aiOverviewSummary: ["div.ai-overview-summary", 'p[data-role="ai-summary"]'],
  aiOverviewCitation: ["a.ai-citation-link[href]", 'a[data-role="ai-source-link"][href]'],
  paginationNext: ["a#pnnext[href]", 'a[data-nav="next-page"][href]'],
};
`;

export const REPLAY_PATCHED_PARSER = `import * as cheerio from "cheerio";
import { GOOGLE_SERP_SELECTORS } from "./selectors";
import type { AiOverview, GoogleSerpOutput, OrganicResult } from "../schema/google-serp";

type CheerioSelection = ReturnType<cheerio.CheerioAPI>;

function firstMatchingElements($: cheerio.CheerioAPI, selectors: string[]): CheerioSelection {
  for (const selector of selectors) {
    const matched = $(selector);
    if (matched.length > 0) {
      return matched;
    }
  }
  return $([]);
}

function firstText(
  $root: CheerioSelection,
  selectors: string[],
): string {
  for (const selector of selectors) {
    const text = $root.find(selector).first().text().trim();
    if (text.length > 0) {
      return text;
    }
  }
  return "";
}

function firstHref(
  $root: CheerioSelection,
  selectors: string[],
): string {
  for (const selector of selectors) {
    const href = $root.find(selector).first().attr("href")?.trim() ?? "";
    if (href.length > 0) {
      return href;
    }
  }
  return "";
}

export function unwrapOutboundUrl(rawHref: string): string {
  const trimmed = rawHref.trim();
  if (!trimmed) {
    return "";
  }

  const normalized = trimmed.startsWith("/") ? \`https://www.google.com\${trimmed}\` : trimmed;
  try {
    const parsed = new URL(normalized);
    if (/(^|\\.)google\\.com$/i.test(parsed.hostname) && parsed.pathname === "/url") {
      const target = parsed.searchParams.get("q") ?? parsed.searchParams.get("url");
      if (target) {
        const targetUrl = new URL(target);
        if (targetUrl.protocol === "http:" || targetUrl.protocol === "https:") {
          return targetUrl.toString();
        }
      }
    }
    return parsed.toString();
  } catch {
    return normalized;
  }
}

function extractDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\\./i, "");
  } catch {
    return "";
  }
}

export function parseGoogleSerp(html: string): GoogleSerpOutput {
  const $ = cheerio.load(html);

  let query = "";
  for (const selector of GOOGLE_SERP_SELECTORS.queryInput) {
    const val = $(selector).first().attr("value")?.trim() || $(selector).first().text().trim();
    if (val) {
      query = val;
      break;
    }
  }

  const organicResults: OrganicResult[] = [];
  const cards = firstMatchingElements($, GOOGLE_SERP_SELECTORS.organicCard);
  cards.each((_idx, el) => {
    const $card = $(el);
    const title = firstText($card, GOOGLE_SERP_SELECTORS.organicTitle);
    const rawHref = firstHref($card, GOOGLE_SERP_SELECTORS.organicLink);
    const link = unwrapOutboundUrl(rawHref);
    const snippetText = firstText($card, GOOGLE_SERP_SELECTORS.organicSnippet);

    if (title && link) {
      organicResults.push({
        position: organicResults.length + 1,
        title,
        link,
        domain: extractDomain(link),
        snippet: snippetText || null,
      });
    }
  });

  let aiOverview: AiOverview | null = null;
  const $aiRoot = firstMatchingElements($, GOOGLE_SERP_SELECTORS.aiOverviewRoot).first();
  if ($aiRoot.length > 0) {
    const summary = firstText($aiRoot, GOOGLE_SERP_SELECTORS.aiOverviewSummary);
    const citations: AiOverview["citations"] = [];
    for (const selector of GOOGLE_SERP_SELECTORS.aiOverviewCitation) {
      const $links = $aiRoot.find(selector);
      if ($links.length > 0) {
        $links.each((_i, linkEl) => {
          const $link = $(linkEl);
          const title = $link.text().trim();
          const href = unwrapOutboundUrl($link.attr("href") ?? "");
          if (title && href) {
            citations.push({ title, link: href });
          }
        });
        break;
      }
    }
    if (summary && citations.length > 0) {
      aiOverview = { summary, citations };
    }
  }

  let nextUrl: string | null = null;
  for (const selector of GOOGLE_SERP_SELECTORS.paginationNext) {
    const href = $(selector).first().attr("href")?.trim();
    if (href) {
      nextUrl = href.startsWith("/") ? \`https://www.google.com\${href}\` : href;
      break;
    }
  }

  return {
    engine: "google",
    query,
    organic_results: organicResults,
    ai_overview: aiOverview,
    pagination: {
      current_page: 1,
      next_url: nextUrl,
    },
  };
}
`;
