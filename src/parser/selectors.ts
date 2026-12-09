/**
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
  organicLink: ["div.yuRUbf > a[href]", "a.zReHs[href]", 'a[data-outbound-link="true"][href]'],
  organicTitle: ["h3.LC20lb", '[data-role="result-title"]'],
  organicSnippet: ["div.VwiC3b", '[data-role="result-snippet"]'],
  aiOverviewRoot: ["section.ai-overview-v1", '[data-module="ai-overview-v2"]'],
  aiOverviewSummary: ["div.ai-overview-summary", '[data-role="ai-summary"]'],
  aiOverviewCitation: ["a.ai-citation-link[href]", 'a[data-role="ai-source-link"][href]'],
  paginationNext: ["a#pnnext[href]", 'a[data-nav="next-page"][href]'],
};
