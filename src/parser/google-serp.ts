import * as cheerio from "cheerio";
import type { AiOverview, GoogleSerpOutput, OrganicResult } from "../schema/google-serp";
import { GOOGLE_SERP_SELECTORS } from "./selectors";

type CheerioSelection = ReturnType<cheerio.CheerioAPI>;

const GOOGLE_DOMAIN = "google.com";
const GOOGLE_SEARCH_BASE = `https://www.${GOOGLE_DOMAIN}`;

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

function firstValidLink($root: CheerioSelection, selectors: string[]): string {
  for (const selector of selectors) {
    const link = unwrapOutboundUrl($root.find(selector).first().attr("href") ?? "");
    if (link) {
      return link;
    }
  }
  return "";
}

function parseWebUrl(href: string, base?: string): URL | null {
  try {
    const url = new URL(href, base);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function googleRedirectPath(url: URL): "/url" | "/goto" | null {
  const hostname = url.hostname.replace(/\.$/, "");
  if (hostname === GOOGLE_DOMAIN || hostname.endsWith(`.${GOOGLE_DOMAIN}`)) {
    if (url.pathname === "/url" || url.pathname === "/goto") {
      return url.pathname;
    }
  }
  return null;
}

export function unwrapOutboundUrl(rawHref: string): string {
  const trimmed = rawHref.trim();
  if (!trimmed) {
    return "";
  }

  const isRelative = trimmed.startsWith("/");
  const url = parseWebUrl(trimmed, isRelative ? GOOGLE_SEARCH_BASE : undefined);
  if (!url) {
    return "";
  }

  const redirectPath = googleRedirectPath(url);
  if (redirectPath === "/goto") {
    return "";
  }
  if (redirectPath === "/url") {
    const destination = url.searchParams.get("q")?.trim() ?? "";
    const destinationUrl = parseWebUrl(destination);
    return destinationUrl && !googleRedirectPath(destinationUrl) ? destination : "";
  }
  return isRelative ? url.href : trimmed;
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
    const link = firstValidLink($card, GOOGLE_SERP_SELECTORS.organicLink);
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
      $links.each((_i, linkEl) => {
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

  const nextUrl = firstValidLink($.root(), GOOGLE_SERP_SELECTORS.paginationNext) || null;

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
