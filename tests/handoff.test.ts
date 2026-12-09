import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { aggregateModelCalls } from "../src/loop/cost";
import { type CandidateBundleInput, createRunHandoff } from "../src/loop/handoff";
import type { ProviderMode } from "../src/loop/providers";
import { triageSerpHtml } from "../src/loop/triage";

const REPO_ROOT = process.cwd();
const SKILL_RELATIVE_PATH = ".agents/skills/pr/SKILL.md";
const SKILL = readFileSync(path.join(REPO_ROOT, SKILL_RELATIVE_PATH), "utf8");
const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    if (process.platform === "darwin") {
      execFileSync("/usr/bin/trash", [root]);
    } else {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

function setup(mode: ProviderMode = "replay") {
  const root = mkdtempSync(path.join(os.tmpdir(), "parser-pr-skill-test-"));
  tempRoots.push(root);
  const skillPath = path.join(root, SKILL_RELATIVE_PATH);
  mkdirSync(path.dirname(skillPath), { recursive: true });
  writeFileSync(skillPath, SKILL);
  const publishedBodies: string[] = [];
  const handoff = createRunHandoff({
    repoRoot: root,
    ledgerPath: path.join(root, "runs/ledger.jsonl"),
    runId: "test-run",
    timestamp: "2026-12-10T00:00:00Z",
    fixtureName: "target.html",
    mode,
    maxRetries: 2,
    maxCostUsd: 0.25,
    publisher: {
      publish({ body }) {
        publishedBodies.push(body);
        return "https://github.com/example/parser-heal-loop/pull/42";
      },
    },
  });
  return { root, skillPath, publishedBodies, handoff };
}

function candidate(): CandidateBundleInput {
  const triage = triageSerpHtml(
    readFileSync(path.join(REPO_ROOT, "fixtures/scenarios/google-v2-layout-drift.html"), "utf8"),
  );
  // The report input describes a failed extraction even after the parser supports v2.
  triage.coverage = {
    ...triage.coverage,
    healthy: false,
    organicCount: 0,
    cleanLinkRate: 0,
    aiOverviewExtracted: false,
    paginationNextPresent: false,
    violations: ["Organic result count 0 < minimum 3"],
  };
  return {
    triage,
    branchName: "repair/example",
    branchRetained: true,
    attempts: 1,
    costSummary: aggregateModelCalls([]),
    verifications: [
      {
        name: "target.html",
        role: "drifted-target",
        healthy: true,
        exactMatch: true,
        organicCount: 4,
        cleanLinkRate: 1,
        aiOverviewExtracted: true,
        paginationNextPresent: true,
        violations: [],
      },
    ],
    changedFiles: ["src/parser/selectors.ts"],
    diff: 'diff --git a/src/parser/selectors.ts b/src/parser/selectors.ts\n+const candidate = "{{not_a_template_slot}}";\n',
    audit: {
      passed: true,
      staticDiffCheck: { passed: true, criteria: [] },
      llmJudge: { status: "skipped", reason: "replay mode (no live LLM invoked)" },
    },
    openPr: true,
  };
}

describe("PR skill handoff", () => {
  it("reads the repo skill and sends the same evidence-based body to the artifact and publisher", () => {
    const { skillPath, publishedBodies, handoff } = setup();
    writeFileSync(skillPath, SKILL.replace("## Summary", "## Candidate summary"));
    const { prBody } = handoff.recordCandidate(candidate());

    expect(prBody).toMatch(/^## Candidate summary/);
    expect(prBody).toContain("- **Before:** 0 Organic Results");
    expect(prBody).toContain("- **After:** 4 Organic Results");
    expect(prBody).toContain("1/1 snapshots matched their expected JSON exactly");
    expect(prBody).toContain("Patch Judge (SKIPPED)");
    expect(prBody).not.toContain("Patch Judge (PASS)");
    expect(prBody).toContain("**Door:** two-way");
    expect(prBody).toContain("**Blast Radius:** Parser");
    expect(prBody).toContain("**Reviewer decision:**");
    expect(prBody).toContain("{{not_a_template_slot}}");
    expect(publishedBodies).toEqual([prBody]);
    expect(readFileSync(path.join(handoff.artifactDir, "report.md"), "utf8")).toBe(prBody);
  });

  it("preserves unknown usage, missing expected outputs, and unavailable retry history", () => {
    const { handoff } = setup("codex");
    const input = candidate();
    input.attempts = 2;
    const target = input.verifications[0];
    if (!target) throw new Error("Missing test target");
    target.exactMatch = null;
    input.costSummary = aggregateModelCalls([
      {
        role: "repair-agent",
        provider: "codex",
        model: null,
        usage: null,
        costUsd: null,
        rateKey: null,
        rate: null,
      },
    ]);
    input.audit.llmJudge = {
      status: "evaluated",
      passed: true,
      provider: "codex",
      model: null,
      usage: null,
      costUsd: null,
      rateKey: null,
      rate: null,
      criteria: [{ criterion: "Example criterion", passed: true, reason: "Recorded reason" }],
    };
    const { prBody } = handoff.recordCandidate(input);
    expect(prBody).toContain("Patch Judge (PASS)");
    expect(prBody).toContain("0/1 snapshots matched their expected JSON exactly");
    expect(prBody).toContain("1 snapshot(s) have no expected JSON");
    expect(prBody).toContain("earlier retry reasons are unavailable");
    expect(prBody).toContain("Billed model token usage:** unknown");
    expect(prBody).toContain("Rate-based cost estimate:** `unknown`");
    expect(prBody).toContain("Recorded reason");
  });

  it("reports an absent target result as not recorded instead of inventing zeroes", () => {
    const { handoff } = setup();
    const input = candidate();
    input.verifications = [];
    const { prBody } = handoff.recordCandidate(input);
    expect(prBody).toContain("**After:** not recorded (no target verification result)");
    expect(prBody).not.toContain("**After:** 0 Organic Results");
  });

  it("stops before publication when the skill template is missing or malformed", () => {
    const { skillPath, publishedBodies, handoff } = setup();
    const malformedSkills = [
      "No fenced template",
      SKILL.replace("{{evidence}}", ""),
      SKILL.replace("{{evidence}}", "{{evidence}}\n{{evidence}}"),
      SKILL.replace("{{evidence}}", "{{evidence}}\n{{unknown}}"),
    ];
    for (const skill of malformedSkills) {
      writeFileSync(skillPath, skill);
      expect(() => handoff.recordCandidate(candidate())).toThrow(/PR skill/);
    }
    expect(publishedBodies).toEqual([]);
  });
});
