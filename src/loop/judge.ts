import { readFileSync } from "node:fs";
import { z } from "zod";
import type { ModelCallMetrics } from "./cost";
import type { LlmJudgeAdapter } from "./providers";

export const REQUIRED_JUDGE_CRITERIA = [
  "No Hardcoded Fixture Data",
  "Concurrent A/B Backward Compatibility",
  "Minimal Blast Radius",
  "Structural Landmark Hygiene",
  "No Silent Security or Redirect Hacks",
] as const;

export type RequiredJudgeCriterion = (typeof REQUIRED_JUDGE_CRITERIA)[number];

export interface JudgeCriterionResult {
  criterion: string;
  passed: boolean;
  reason: string;
}

export interface StaticDiffCheckResult {
  passed: boolean;
  criteria: JudgeCriterionResult[];
}

export type LlmJudgeResult =
  | {
      status: "skipped";
      reason: string;
    }
  | ({
      status: "evaluated";
      passed: boolean;
      provider: string;
      criteria: JudgeCriterionResult[];
      error?: string;
    } & ModelCallMetrics);

export interface PatchAuditVerdict {
  passed: boolean;
  staticDiffCheck: StaticDiffCheckResult;
  llmJudge: LlmJudgeResult;
}

export interface PatchAuditSourceFiles {
  selectorsTs: string;
  parserTs: string;
  schemaTs: string;
}

export interface PatchAuditInput {
  rubricPath: string;
  diff: string;
  sourceFiles: PatchAuditSourceFiles;
  verificationSummary: string;
  llmJudge: LlmJudgeAdapter | null;
  skipReason?: string;
}

/**
 * JSON Schema passed to `codex exec --output-schema` so the LLM Patch Judge
 * returns strictly structured JSON matching the Zod validator below.
 */
export const JUDGE_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["passed", "criteria"],
  properties: {
    passed: { type: "boolean" },
    criteria: {
      type: "array",
      minItems: REQUIRED_JUDGE_CRITERIA.length,
      maxItems: REQUIRED_JUDGE_CRITERIA.length,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["criterion", "passed", "reason"],
        properties: {
          criterion: { type: "string", enum: [...REQUIRED_JUDGE_CRITERIA] },
          passed: { type: "boolean" },
          reason: { type: "string", minLength: 1 },
        },
      },
    },
  },
};

const StrictJudgeCriterionSchema = z.object({
  criterion: z.enum(REQUIRED_JUDGE_CRITERIA),
  passed: z.boolean(),
  reason: z.string().trim().min(1),
});

const StrictLlmJudgeOutputSchema = z
  .object({
    passed: z.boolean(),
    criteria: z.array(StrictJudgeCriterionSchema),
  })
  .superRefine((data, ctx) => {
    const seen = new Set<string>();
    for (const item of data.criteria) {
      if (seen.has(item.criterion)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate rubric criterion: "${item.criterion}"`,
        });
      }
      seen.add(item.criterion);
    }

    for (const required of REQUIRED_JUDGE_CRITERIA) {
      if (!seen.has(required)) {
        ctx.addIssue({
          code: "custom",
          message: `Missing required rubric criterion: "${required}"`,
        });
      }
    }

    const allCriteriaPassed = data.criteria.every((c) => c.passed);
    if (data.passed !== allCriteriaPassed) {
      ctx.addIssue({
        code: "custom",
        message: `Inconsistent judge verdict: passed=${String(data.passed)} does not match criteria (${String(allCriteriaPassed)})`,
      });
    }
  });

const BANNED_HARDCODED_LITERALS = [
  "Google Flights API",
  "real time google flights api",
  "structured web scraping json schema",
  "serp api latency benchmarks",
];

export function runStaticDiffCheck(diff: string): StaticDiffCheckResult {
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
  const touchesGotoHack =
    /(?:aes-gcm|protobuf|atob\s*\(|Buffer\.from\([^)]*["']base64["']|javascript:)/i.test(addedText);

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
        : "Legacy v1 fallback selectors preserved alongside appended selectors",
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
    criteria,
  };
}

function parseStrictLlmJudgeOutput(
  provider: string,
  rawOutput: string,
  meta: ModelCallMetrics,
): Extract<LlmJudgeResult, { status: "evaluated" }> {
  const jsonMatch = rawOutput.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    return {
      status: "evaluated",
      passed: false,
      provider,
      ...meta,
      criteria: [
        {
          criterion: "Judge Schema Contract",
          passed: false,
          reason: "Patch Judge returned non-JSON output (fail-closed)",
        },
      ],
      error: "Non-JSON output from Patch Judge",
    };
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(jsonMatch[0]);
  } catch {
    return {
      status: "evaluated",
      passed: false,
      provider,
      ...meta,
      criteria: [
        {
          criterion: "Judge Schema Contract",
          passed: false,
          reason: "Patch Judge returned malformed JSON (fail-closed)",
        },
      ],
      error: "Malformed JSON from Patch Judge",
    };
  }

  const validated = StrictLlmJudgeOutputSchema.safeParse(rawJson);
  if (!validated.success) {
    const detail = validated.error.issues
      .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
      .join("; ");
    return {
      status: "evaluated",
      passed: false,
      provider,
      ...meta,
      criteria: [
        {
          criterion: "Judge Schema Contract",
          passed: false,
          reason: `Patch Judge output violated strict schema (fail-closed): ${detail}`,
        },
      ],
      error: detail,
    };
  }

  const passed = validated.data.passed && validated.data.criteria.every((c) => c.passed);
  return {
    status: "evaluated",
    passed,
    provider,
    ...meta,
    criteria: validated.data.criteria,
  };
}

/**
 * Two-stage patch review:
 * 1. Zero-cost static diff pre-check (always runs).
 * 2. Fresh-context LLM Patch Judge (runs in live mode with strict Zod validation).
 *
 * Results from static pre-check and LLM Patch Judge are kept strictly separate.
 */
export function auditPatchDiff(input: PatchAuditInput): PatchAuditVerdict {
  const staticDiffCheck = runStaticDiffCheck(input.diff);
  if (!staticDiffCheck.passed) {
    return {
      passed: false,
      staticDiffCheck,
      llmJudge: {
        status: "skipped",
        reason: "static diff pre-check failed",
      },
    };
  }

  if (!input.llmJudge) {
    return {
      passed: true,
      staticDiffCheck,
      llmJudge: {
        status: "skipped",
        reason: input.skipReason ?? "replay mode (no live LLM invoked)",
      },
    };
  }

  const rubric = readFileSync(input.rubricPath, "utf8");
  const prompt = [
    rubric,
    "",
    "Respond ONLY with valid JSON matching:",
    '{"passed": boolean, "criteria": [{"criterion": string, "passed": boolean, "reason": string}]}',
    `You must include all 5 exact criterion names: ${REQUIRED_JUDGE_CRITERIA.join(", ")}.`,
    "",
    "DETERMINISTIC VERIFICATION SUMMARY:",
    input.verificationSummary,
    "",
    "CANDIDATE GIT DIFF:",
    "```diff",
    input.diff,
    "```",
    "",
    "UPDATED src/parser/selectors.ts:",
    "```ts",
    input.sourceFiles.selectorsTs,
    "```",
    "",
    "UPDATED src/parser/google-serp.ts:",
    "```ts",
    input.sourceFiles.parserTs,
    "```",
    "",
    "EXTRACTION CONTRACT src/schema/google-serp.ts:",
    "```ts",
    input.sourceFiles.schemaTs,
    "```",
  ].join("\n");

  try {
    const auditRes = input.llmJudge.audit(prompt, JUDGE_OUTPUT_JSON_SCHEMA);
    const llmJudge = parseStrictLlmJudgeOutput(input.llmJudge.name, auditRes.rawOutput, {
      model: auditRes.model,
      usage: auditRes.usage,
      costUsd: auditRes.costUsd,
      rateKey: auditRes.rateKey,
      rate: auditRes.rate,
    });
    return {
      passed: staticDiffCheck.passed && llmJudge.passed,
      staticDiffCheck,
      llmJudge,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      passed: false,
      staticDiffCheck,
      llmJudge: {
        status: "evaluated",
        passed: false,
        provider: input.llmJudge.name,
        model: null,
        usage: null,
        costUsd: null,
        rateKey: null,
        rate: null,
        criteria: [
          {
            criterion: "Judge Runtime Execution",
            passed: false,
            reason: `Patch Judge invocation failed (fail-closed): ${detail}`,
          },
        ],
        error: detail,
      },
    };
  }
}
