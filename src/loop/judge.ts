import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { ActorMode } from "./actors.js";

export interface JudgeCriterionResult {
  criterion: string;
  passed: boolean;
  reason: string;
}

export interface JudgeVerdict {
  passed: boolean;
  mode: "deterministic" | "codex" | "claude";
  estimatedCostUsd: number;
  criteria: JudgeCriterionResult[];
}

const BANNED_HARDCODED_LITERALS = [
  "Google Flights API",
  "real time google flights api",
  "structured web scraping json schema",
  "serp api latency benchmarks",
];

/**
 * Deterministic static diff audit enforcing all 5 binary rubric invariants.
 * Runs in ALL modes (and gates live LLM Judge calls so obvious anti-patterns fail at $0).
 */
export function runStaticDiffJudge(diff: string): JudgeVerdict {
  const addedLines = diff
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1));
  const removedLines = diff
    .split("\n")
    .filter((line) => line.startsWith("-") && !line.startsWith("---"))
    .map((line) => line.slice(1));
  const addedText = addedLines.join("\n");

  const hardcodedMatch = BANNED_HARDCODED_LITERALS.find((lit) =>
    addedText.toLowerCase().includes(lit.toLowerCase()),
  );
  const removedLegacySelector = removedLines.some(
    (line) =>
      line.includes("div.MjjYud") && !addedText.includes("div.MjjYud"),
  );
  const hasBrittleNthChild = /:nth-child\(\d+\)\s*>\s*div/i.test(addedText);
  const touchesGotoHack = /\/goto|aes-gcm|protobuf|atob\(/i.test(addedText);
  const touchesOutsideParser = diff
    .split("\n")
    .filter((line) => line.startsWith("diff --git "))
    .some((header) => !header.includes(" b/src/parser/"));

  const criteria: JudgeCriterionResult[] = [
    {
      criterion: "No Hardcoded Fixture Data",
      passed: !hardcodedMatch,
      reason: hardcodedMatch
        ? `Added diff contains hardcoded fixture string: "${hardcodedMatch}"`
        : "No fixture literals found in added diff lines",
    },
    {
      criterion: "Concurrent A/B Backward Compatibility",
      passed: !removedLegacySelector,
      reason: removedLegacySelector
        ? "Legacy v1 selector (div.MjjYud) was removed instead of preserved as a fallback"
        : "Legacy v1 fallback selectors preserved alongside v2 selectors",
    },
    {
      criterion: "Minimal Blast Radius",
      passed: !touchesOutsideParser && addedLines.length <= 120,
      reason: touchesOutsideParser
        ? "Diff touches files outside src/parser/"
        : `Tightly scoped to src/parser/ (+${addedLines.length} lines)`,
    },
    {
      criterion: "Structural Landmark Hygiene",
      passed: !hasBrittleNthChild,
      reason: hasBrittleNthChild
        ? "Detected brittle positional :nth-child chain"
        : "Uses semantic/data-* structural attributes",
    },
    {
      criterion: "No Silent Security or Redirect Hacks",
      passed: !touchesGotoHack,
      reason: touchesGotoHack
        ? "Detected prohibited /goto decoding or unsafe redirect hack"
        : "Redirect handling stays limited to explicit query-parameter URL parsing",
    },
  ];

  return {
    passed: criteria.every((c) => c.passed),
    mode: "deterministic",
    estimatedCostUsd: 0,
    criteria,
  };
}

export function runFreshContextJudge(
  mode: ActorMode,
  rubricPath: string,
  diff: string,
  beforeSummary: string,
  afterSummary: string,
): JudgeVerdict {
  const staticVerdict = runStaticDiffJudge(diff);
  if (!staticVerdict.passed || mode === "replay") {
    return staticVerdict;
  }

  const rubric = readFileSync(rubricPath, "utf8");
  const prompt = [
    rubric,
    "",
    "Respond ONLY with valid JSON matching:",
    '{"passed": boolean, "criteria": [{"criterion": string, "passed": boolean, "reason": string}]}',
    "",
    `BEFORE COVERAGE: ${beforeSummary}`,
    `AFTER COVERAGE: ${afterSummary}`,
    "",
    "CANDIDATE GIT DIFF:",
    "```diff",
    diff,
    "```",
  ].join("\n");

  const raw =
    mode === "codex"
      ? execFileSync(
          "codex",
          ["exec", "--ephemeral", "--sandbox", "read-only", "--color", "never", "-"],
          { input: prompt, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 120_000 },
        )
      : execFileSync("claude", ["-p", "--tools", "", prompt], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 120_000,
        });

  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    return {
      passed: false,
      mode,
      estimatedCostUsd: 0.02,
      criteria: [
        {
          criterion: "Judge JSON Contract",
          passed: false,
          reason: "Fresh-context Judge returned non-JSON output (fail-closed)",
        },
      ],
    };
  }

  const parsed = JSON.parse(jsonMatch[0]) as {
    passed?: boolean;
    criteria?: JudgeCriterionResult[];
  };
  const criteria = Array.isArray(parsed.criteria) ? parsed.criteria : [];
  return {
    passed: Boolean(parsed.passed) && criteria.length > 0 && criteria.every((c) => c.passed),
    mode,
    estimatedCostUsd: 0.02,
    criteria,
  };
}
