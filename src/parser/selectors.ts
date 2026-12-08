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
  organicCard: ["div.MjjYud"],
  organicLink: ["div.yuRUbf > a[href]", "a.zReHs[href]"],
  organicTitle: ["h3.LC20lb"],
  organicSnippet: ["div.VwiC3b"],
  aiOverviewRoot: ["section.ai-overview-v1"],
  aiOverviewSummary: ["div.ai-overview-summary"],
  aiOverviewCitation: ["a.ai-citation-link[href]"],
  paginationNext: ["a#pnnext[href]"],
};
