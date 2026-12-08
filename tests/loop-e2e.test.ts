import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateHtmlCoverage } from "../src/loop/detect.js";
import { runSelfHealingLoop } from "../src/loop/orchestrator.js";

const REPO_ROOT = process.cwd();

describe("End-to-end self-healing loop (isolated worktree replay)", () => {
  it("short-circuits CAPTCHA and encrypted /goto fixtures at $0 LLM cost", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "serp-heal-ledger-"));
    const ledgerPath = path.join(tmpDir, "ledger.jsonl");

    try {
      const captchaOutcome = runSelfHealingLoop({
        repoRoot: REPO_ROOT,
        fixturePath: path.join(REPO_ROOT, "fixtures/google-v3-captcha-block.html"),
        mode: "replay",
        ledgerPath,
      });
      expect(captchaOutcome.entry.finalStatus).toBe("HALTED_ANTI_BOT");
      expect(captchaOutcome.entry.attempts).toBe(0);
      expect(captchaOutcome.entry.estimatedCostUsd).toBe(0);

      const gotoOutcome = runSelfHealingLoop({
        repoRoot: REPO_ROOT,
        fixturePath: path.join(REPO_ROOT, "fixtures/google-v4-goto-redirect.html"),
        mode: "replay",
        ledgerPath,
      });
      expect(gotoOutcome.entry.finalStatus).toBe("HALTED_ENCRYPTED_REDIRECT");
      expect(gotoOutcome.entry.attempts).toBe(0);
      expect(gotoOutcome.entry.estimatedCostUsd).toBe(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("heals 3am DOM drift in isolated worktree (or confirms healed v2 + holdout at $0)", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "serp-heal-e2e-"));
    const ledgerPath = path.join(tmpDir, "ledger.jsonl");
    const v2FixturePath = path.join(REPO_ROOT, "fixtures/google-v2-dom-drift.html");
    const v2HoldoutPath = path.join(REPO_ROOT, "fixtures/google-v2-holdout.html");
    const alreadyHealed = evaluateHtmlCoverage(readFileSync(v2FixturePath, "utf8")).healthy;

    try {
      const first = runSelfHealingLoop({
        repoRoot: REPO_ROOT,
        fixturePath: v2FixturePath,
        mode: "replay",
        ledgerPath,
      });

      if (alreadyHealed) {
        // On the healed PR branch, both drifted v2 and unseen hold-out v2 pass at $0.
        expect(first.entry.finalStatus).toBe("HEALTHY_NOOP");
        expect(first.entry.attempts).toBe(0);
        expect(first.entry.estimatedCostUsd).toBe(0);
        expect(evaluateHtmlCoverage(readFileSync(v2HoldoutPath, "utf8")).healthy).toBe(true);
        return;
      }

      expect(first.entry.finalStatus).toBe("PR_READY");
      expect(first.entry.judgePassed).toBe(true);
      expect(first.entry.attempts).toBe(1);
      expect(first.verifications?.every((v) => v.healthy)).toBe(true);
      expect(first.verifications?.some((v) => v.role === "legacy-v1")).toBe(true);
      expect(first.verifications?.some((v) => v.role === "unseen-holdout")).toBe(true);
      expect(first.prTitle).toContain("fix(parser): heal Google SERP DOM drift");
      expect(first.prBody).toContain("Regression & Unseen Hold-Out Matrix");

      // Second trigger on the identical drift signature deduplicates at $0 cost.
      const duplicate = runSelfHealingLoop({
        repoRoot: REPO_ROOT,
        fixturePath: v2FixturePath,
        mode: "replay",
        ledgerPath,
      });
      expect(duplicate.entry.finalStatus).toBe("SKIPPED_DUPLICATE_PR");
      expect(duplicate.entry.attempts).toBe(0);
      expect(duplicate.entry.estimatedCostUsd).toBe(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
