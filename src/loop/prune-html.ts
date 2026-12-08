import * as cheerio from "cheerio";

export interface PrunedHtmlResult {
  prunedHtml: string;
  rawChars: number;
  prunedChars: number;
  reductionPct: number;
  estimatedRawTokens: number;
  estimatedPrunedTokens: number;
}

/**
 * Deterministically strips non-structural noise (<script>, <style>, <svg>, base64 assets,
 * comments, and redundant whitespace) before passing SERP HTML to a coding agent.
 */
export function pruneSerpHtml(rawHtml: string): PrunedHtmlResult {
  const $ = cheerio.load(rawHtml);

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

  const prunedHtml = $.root()
    .html()
    ?.replace(/<!--[\s\S]*?-->/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim() ?? "";

  const rawChars = rawHtml.length;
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
