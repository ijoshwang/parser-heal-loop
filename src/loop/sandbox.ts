import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";

export type FixtureRole =
  | "legacy-v1"
  | "drifted-target"
  | "unseen-holdout"
  | "promoted-regression";

export interface FixtureVerification {
  name: string;
  role: FixtureRole;
  healthy: boolean;
  organicCount: number;
  cleanLinkRate: number;
  aiOverviewExtracted: boolean;
  paginationNextPresent: boolean;
  violations: string[];
}

export interface SandboxChangeInspection {
  allowed: boolean;
  changedFiles: string[];
  violations: string[];
  diff: string;
}

export interface SandboxVerificationResult {
  passed: boolean;
  verifications: FixtureVerification[];
  error?: string;
}

export interface PatchSandboxOptions {
  baseRef?: string;
  allowedPrefixes?: string[];
  unitTestFiles?: string[];
}

export interface PatchSandbox {
  readonly worktreePath: string;
  readonly branchName: string;
  reset(): void;
  inspectChanges(): SandboxChangeInspection;
  verify(targetFixturePath: string): SandboxVerificationResult;
  commit(files: string[], message: string): string;
  cleanup(deleteBranch?: boolean): void;
}

const DEFAULT_ALLOWED_PREFIXES = ["src/parser/"];
const DEFAULT_UNIT_TEST_FILES = ["tests/parser.test.ts", "tests/triage.test.ts"];

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function listChangedFiles(worktreePath: string): { tracked: string[]; untracked: string[]; all: string[] } {
  const trackedRaw = runGit(worktreePath, ["diff", "--name-only", "HEAD"]);
  const untrackedRaw = runGit(worktreePath, ["ls-files", "--others", "--exclude-standard"]);

  const normalize = (raw: string): string[] =>
    raw
      .split("\n")
      .map((line) => line.trim().replace(/\\/g, "/").replace(/^\.\//, ""))
      .filter((line) => line.length > 0 && line !== "node_modules");

  const tracked = normalize(trackedRaw);
  const untracked = normalize(untrackedRaw);
  const all = Array.from(new Set([...tracked, ...untracked]));
  return { tracked, untracked, all };
}

function captureFullUnifiedDiff(worktreePath: string, untracked: string[]): string {
  if (untracked.length === 0) {
    return runGit(worktreePath, ["diff", "HEAD"]);
  }

  // Mark untracked files intent-to-add briefly so `git diff HEAD` includes them
  // in standard unified diff format, then restore the index cleanly.
  runGit(worktreePath, ["add", "-N", "--", ...untracked]);
  try {
    return runGit(worktreePath, ["diff", "HEAD"]);
  } finally {
    runGit(worktreePath, ["reset", "--", ...untracked]);
  }
}

/**
 * Deep Patch Sandbox module.
 *
 * Owns isolated git worktree creation, clean retry resets (preserving the shared
 * node_modules symlink), parser-only write-scope enforcement, full unified diffing
 * (including untracked files), and deterministic verification (tsc + Vitest + fixture matrix).
 */
export function createPatchSandbox(
  repoRoot: string,
  branchName: string,
  options: PatchSandboxOptions = {},
): PatchSandbox {
  const baseRef = options.baseRef ?? "HEAD";
  const allowedPrefixes = options.allowedPrefixes ?? DEFAULT_ALLOWED_PREFIXES;
  const unitTestFiles = options.unitTestFiles ?? DEFAULT_UNIT_TEST_FILES;

  const worktreesRoot = path.join(repoRoot, ".serp-heal-worktrees");
  mkdirSync(worktreesRoot, { recursive: true });
  const slug = branchName.replace(/[^a-zA-Z0-9._-]+/g, "-");
  const worktreePath = path.join(worktreesRoot, `${slug}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);

  runGit(repoRoot, ["worktree", "add", "-B", branchName, worktreePath, baseRef]);

  const rootNodeModules = path.join(repoRoot, "node_modules");
  const wtNodeModules = path.join(worktreePath, "node_modules");
  if (existsSync(rootNodeModules) && !existsSync(wtNodeModules)) {
    symlinkSync(rootNodeModules, wtNodeModules, "dir");
  }

  return {
    worktreePath,
    branchName,

    reset(): void {
      runGit(worktreePath, ["checkout", "--", "."]);
      runGit(worktreePath, ["clean", "-fd", "--exclude=node_modules"]);
    },

    inspectChanges(): SandboxChangeInspection {
      const { untracked, all } = listChangedFiles(worktreePath);

      if (all.length === 0) {
        return {
          allowed: false,
          changedFiles: [],
          violations: ["Actor produced zero file modifications"],
          diff: "",
        };
      }

      const violations: string[] = [];
      for (const file of all) {
        const isAllowed = allowedPrefixes.some((prefix) => file.startsWith(prefix));
        if (!isAllowed) {
          violations.push(
            `Write-scope violation: '${file}' is outside allowed paths (${allowedPrefixes.join(", ")})`,
          );
        }
      }

      if (violations.length > 0) {
        return {
          allowed: false,
          changedFiles: all,
          violations,
          diff: "",
        };
      }

      const diff = captureFullUnifiedDiff(worktreePath, untracked);
      return {
        allowed: true,
        changedFiles: all,
        violations: [],
        diff,
      };
    },

    verify(targetFixturePath: string): SandboxVerificationResult {
      const tscBin = path.join(worktreePath, "node_modules/.bin/tsc");
      const vitestBin = path.join(worktreePath, "node_modules/.bin/vitest");
      const tsxBin = path.join(worktreePath, "node_modules/.bin/tsx");

      try {
        execFileSync(tscBin, ["--noEmit"], {
          cwd: worktreePath,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 60_000,
        });

        const existingTests = unitTestFiles.filter((file) => existsSync(path.join(worktreePath, file)));
        if (existingTests.length > 0) {
          execFileSync(vitestBin, ["run", ...existingTests], {
            cwd: worktreePath,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 60_000,
          });
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return { passed: false, verifications: [], error: `Typecheck or Vitest suite failed: ${detail}` };
      }

      try {
        const raw = execFileSync(tsxBin, ["src/loop/verify-worktree.ts", targetFixturePath], {
          cwd: worktreePath,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 60_000,
        });
        const parsed = JSON.parse(raw) as {
          allPassed: boolean;
          results: FixtureVerification[];
        };
        return { passed: parsed.allPassed, verifications: parsed.results };
      } catch (err) {
        const stdout =
          typeof err === "object" && err !== null && "stdout" in err
            ? String((err as { stdout?: unknown }).stdout ?? "")
            : "";
        try {
          const parsed = JSON.parse(stdout) as { results: FixtureVerification[] };
          const failedSummary = parsed.results
            .filter((r) => !r.healthy)
            .map((r) => `${r.name} (${r.role}): ${r.violations.join("; ")}`)
            .join(" | ");
          return { passed: false, verifications: parsed.results, error: failedSummary };
        } catch {
          return {
            passed: false,
            verifications: [],
            error: `Worktree fixture verifier crashed: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
    },

    commit(files: string[], message: string): string {
      runGit(worktreePath, ["add", "--", ...files]);
      runGit(worktreePath, ["commit", "-m", message]);
      return runGit(worktreePath, ["rev-parse", "--short", "HEAD"]);
    },

    cleanup(deleteBranch = false): void {
      try {
        if (existsSync(wtNodeModules)) {
          rmSync(wtNodeModules, { recursive: true, force: true });
        }
        runGit(repoRoot, ["worktree", "remove", "--force", worktreePath]);
      } catch {
        rmSync(worktreePath, { recursive: true, force: true });
        try {
          runGit(repoRoot, ["worktree", "prune"]);
        } catch {
          // Ignore prune cleanup error.
        }
      }
      if (deleteBranch) {
        try {
          runGit(repoRoot, ["branch", "-D", branchName]);
        } catch {
          // Branch may already be absent.
        }
      }
    },
  };
}
