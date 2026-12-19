import * as cheerio from "cheerio";
import {
  type AiOverview,
  CleanExternalUrlSchema,
  type GoogleSerpOutput,
  type OrganicResult,
} from "../schema/google-serp";
import { GOOGLE_SERP_SELECTORS } from "./selectors";

type CheerioSelection = ReturnType<cheerio.CheerioAPI>;
const GOOGLE_ORIGIN = "https://www.google.com";

function firstMatchingElements($: cheerio.CheerioAPI, selectors: string[]): CheerioSelection {
  for (const selector of selectors) {
    const matched = $(selector);
    if (matched.length > 0) {
      return matched;
    }
  }
  return $([]);
}

function firstText($root: CheerioSelection, selectors: string[]): string {
  for (const selector of selectors) {
    const text = $root.find(selector).first().text().trim();
    if (text.length > 0) {
      return text;
    }
  }
  return "";
}

function firstOutboundUrl($root: CheerioSelection, selectors: string[]): string {
  for (const selector of selectors) {
    for (const anchor of $root.find(selector).toArray()) {
      const href = unwrapOutboundUrl(anchor.attribs.href ?? "");
      if (href) {
        return href;
      }
    }
  }
  return "";
}

export function unwrapOutboundUrl(rawHref: string): string {
  const href = rawHref.trim();
  try {
    const absoluteHref = href.startsWith("/") ? new URL(href, GOOGLE_ORIGIN).href : href;
    const parsed = new URL(absoluteHref);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "";
    }

    const target =
      parsed.pathname === "/url" && /(^|\.)google\.com$/i.test(parsed.hostname)
        ? (parsed.searchParams.get("q")?.trim() ?? "")
        : absoluteHref;
    return CleanExternalUrlSchema.safeParse(target).success ? target : "";
  } catch {
    return "";
  }
}

function extractDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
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
    const link = firstOutboundUrl($card, GOOGLE_SERP_SELECTORS.organicLink);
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
      $aiRoot.find(selector).each((_i, linkEl) => {
        const $link = $(linkEl);
        const title = $link.text().trim();
        const href = unwrapOutboundUrl($link.attr("href") ?? "");
        if (title && href) {
          citations.push({ title, link: href });
        }
      });
      if (citations.length > 0) {
        break;
      }
    }
    if (summary && citations.length > 0) {
      aiOverview = { summary, citations };
    }
  }

  return {
    engine: "google",
    query,
    organic_results: organicResults,
    ai_overview: aiOverview,
    pagination: {
      current_page: 1,
      next_url: firstOutboundUrl($.root(), GOOGLE_SERP_SELECTORS.paginationNext) || null,
    },
  };
}
