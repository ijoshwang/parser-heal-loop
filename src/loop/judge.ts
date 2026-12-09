import { readFileSync } from "node:fs";
import type { LlmJudgeAdapter } from "./providers.js";

export interface JudgeCriterionResult {
  criterion: string;
  passed: boolean;
  reason: string;
}

export interface JudgeVerdict {
  passed: boolean;
  mode: string;
  estimatedCostUsd: number;
  criteria: JudgeCriterionResult[];
}

export interface PatchAuditInput {
  rubricPath: string;
  diff: string;
  beforeSummary: string;
  afterSummary: string;
  llmJudge: LlmJudgeAdapter | null;
}

const BANNED_HARDCODED_LITERALS = [
  "Google Flights API",
  "real time google flights api",
  "structured web scraping json schema",
  "serp api latency benchmarks",
];

function runStaticDiffGate(diff: string): JudgeVerdict {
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
    (line) => line.includes("div.MjjYud") && !addedText.includes("div.MjjYud"),
  );
  const hasBrittleNthChild = /:nth-child\(\d+\)\s*>\s*div/i.test(addedText);
  const touchesGotoHack = /\/goto|aes-gcm|protobuf|atob\(/i.test(addedText);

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
      passed: addedLines.length <= 120,
      reason:
        addedLines.length <= 120
          ? `Tightly scoped patch (+${addedLines.length} lines)`
          : `Patch exceeds +120 added lines (+${addedLines.length} lines)`,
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

function parseLlmJudgeOutput(
  mode: string,
  rawOutput: string,
  estimatedCostUsd: number,
): JudgeVerdict {
  const jsonMatch = rawOutput.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    return {
      passed: false,
      mode,
      estimatedCostUsd,
      criteria: [
        {
          criterion: "Judge JSON Contract",
          passed: false,
          reason: "Fresh-context Judge returned non-JSON output (fail-closed)",
        },
      ],
    };
  }

  try {
    const parsed = JSON.parse(jsonMatch[0]) as {
      passed?: boolean;
      criteria?: JudgeCriterionResult[];
    };
    const criteria = Array.isArray(parsed.criteria) ? parsed.criteria : [];
    if (criteria.length === 0) {
      return {
        passed: false,
        mode,
        estimatedCostUsd,
        criteria: [
          {
            criterion: "Judge JSON Contract",
            passed: false,
            reason: "Fresh-context Judge returned empty criteria list (fail-closed)",
          },
        ],
      };
    }

    return {
      passed: Boolean(parsed.passed) && criteria.every((c) => c.passed),
      mode,
      estimatedCostUsd,
      criteria,
    };
  } catch {
    return {
      passed: false,
      mode,
      estimatedCostUsd,
      criteria: [
        {
          criterion: "Judge JSON Contract",
          passed: false,
          reason: "Fresh-context Judge returned malformed JSON (fail-closed)",
        },
      ],
    };
  }
}

/**
 * Deep Adversarial Patch Judge module.
 *
 * Always runs deterministic static diff checks at $0 first, then invokes the
 * injected fresh-context LLM judge adapter (when provided) with fail-closed parsing.
 */
export function auditPatchDiff(input: PatchAuditInput): JudgeVerdict {
  const staticVerdict = runStaticDiffGate(input.diff);
  if (!staticVerdict.passed || !input.llmJudge) {
    return staticVerdict;
  }

  const rubric = readFileSync(input.rubricPath, "utf8");
  const prompt = [
    rubric,
    "",
    "Respond ONLY with valid JSON matching:",
    '{"passed": boolean, "criteria": [{"criterion": string, "passed": boolean, "reason": string}]}',
    "",
    `BEFORE COVERAGE: ${input.beforeSummary}`,
    `AFTER COVERAGE: ${input.afterSummary}`,
    "",
    "CANDIDATE GIT DIFF:",
    "```diff",
    input.diff,
    "```",
  ].join("\n");

  const { rawOutput, estimatedCostUsd } = input.llmJudge.audit(prompt);
  return parseLlmJudgeOutput(input.llmJudge.name, rawOutput, estimatedCostUsd);
}
