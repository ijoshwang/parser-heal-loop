import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export type FixtureRole = "baseline" | "drifted-target" | "unseen-holdout" | "promoted-eval";

export interface FixtureVerification {
  name: string;
  role: FixtureRole;
  healthy: boolean;
  exactMatch: boolean | null;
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
  changesFromPrevious: string | null;
}

export interface VerificationCheck {
  name: "typecheck" | "parser-tests" | "fixtures";
  status: "passed" | "failed" | "not-run";
  output: string;
}

export interface SandboxVerificationResult {
  passed: boolean;
  verifications: FixtureVerification[];
  checks: VerificationCheck[];
  error?: string;
}

export interface PatchSandboxOptions {
  baseRef?: string;
  allowedPrefixes?: string[];
  unitTestFiles?: string[];
}

export interface PatchSandbox {
  /** Isolated staging directory exposed to the Repair Agent (no .git, no hidden evals, no replay fixture). */
  readonly stagePath: string;
  /** Clean git worktree used for diffing, trusted verification, and branch commits. */
  readonly worktreePath: string;
  readonly branchName: string;
  reset(): void;
  inspectChanges(): SandboxChangeInspection;
  verify(targetFixturePath: string): SandboxVerificationResult;
  readReviewContext(): { selectorsTs: string; parserTs: string; schemaTs: string };
  commit(files: string[], message: string): string;
  cleanup(deleteBranch?: boolean): void;
}

const DEFAULT_ALLOWED_PREFIXES = ["src/parser/"];
const DEFAULT_UNIT_TEST_FILES = ["tests/parser.test.ts", "tests/triage.test.ts"];

/**
 * Minimal allowlist of baseline files copied into the Repair Agent's staged workspace.
 * Hidden holdouts, target expected outputs, promoted evals, `.git`, and `replay-fixture.ts`
 * are deliberately excluded (see ADR-0002).
 */
const STAGED_ALLOWLIST = [
  "src/parser",
  "src/schema",
  "tests/parser.test.ts",
  "fixtures/baseline",
  "package.json",
  "tsconfig.json",
];

function runGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: env ? { ...process.env, ...env } : process.env,
  }).trim();
}

/**
 * Resolves the git ref to branch the isolated worktree from.
 * When `repoRoot` is clean (or an explicit `baseRef` was provided), uses it directly.
 * When running locally with uncommitted working-tree changes, builds an ephemeral
 * tree/commit object via a temporary `GIT_INDEX_FILE` (leaving `HEAD` and the user's
 * index untouched) so worktree verification reflects the current working tree.
 */
function resolveWorktreeBaseRef(repoRoot: string, explicitBaseRef?: string): string {
  if (explicitBaseRef) {
    return explicitBaseRef;
  }
  const porcelain = runGit(repoRoot, ["status", "--porcelain"]);
  if (porcelain.length === 0) {
    return "HEAD";
  }

  const gitDir = path.resolve(repoRoot, runGit(repoRoot, ["rev-parse", "--git-dir"]));
  const srcIndex = path.join(gitDir, "index");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "parser-repair-index-"));
  const tmpIndex = path.join(tmpDir, "index");

  try {
    if (existsSync(srcIndex)) {
      copyFileSync(srcIndex, tmpIndex);
    }
    const indexEnv = { GIT_INDEX_FILE: tmpIndex };
    runGit(repoRoot, ["add", "-A"], indexEnv);
    const treeOid = runGit(repoRoot, ["write-tree"], indexEnv);
    const headOid = runGit(repoRoot, ["rev-parse", "HEAD"]);
    return runGit(
      repoRoot,
      ["commit-tree", treeOid, "-p", headOid, "-m", "ephemeral working-tree snapshot"],
      {
        GIT_AUTHOR_NAME: "Parser Repair Loop",
        GIT_AUTHOR_EMAIL: "parser-repair-loop@users.noreply.github.com",
        GIT_COMMITTER_NAME: "Parser Repair Loop",
        GIT_COMMITTER_EMAIL: "parser-repair-loop@users.noreply.github.com",
      },
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function hasGitIdentity(cwd: string): boolean {
  try {
    const name = runGit(cwd, ["config", "user.name"]);
    const email = runGit(cwd, ["config", "user.email"]);
    return name.length > 0 && email.length > 0;
  } catch {
    return false;
  }
}

function snapshotDirectoryFiles(rootDir: string): Map<string, Buffer> {
  const snapshot = new Map<string, Buffer>();

  const walk = (currentDir: string): void => {
    if (!existsSync(currentDir)) {
      return;
    }
    for (const entry of readdirSync(currentDir)) {
      if (entry === "node_modules" || entry === ".git") {
        continue;
      }
      const absPath = path.join(currentDir, entry);
      const stat = lstatSync(absPath);
      if (stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        walk(absPath);
      } else if (stat.isFile()) {
        const rel = path.relative(rootDir, absPath).replace(/\\/g, "/");
        snapshot.set(rel, readFileSync(absPath));
      }
    }
  };

  walk(rootDir);
  return snapshot;
}

function populateStageFromWorktree(
  worktreePath: string,
  stagePath: string,
  rootNodeModules: string,
): Map<string, Buffer> {
  if (existsSync(stagePath)) {
    for (const entry of readdirSync(stagePath)) {
      rmSync(path.join(stagePath, entry), { recursive: true, force: true });
    }
  } else {
    mkdirSync(stagePath, { recursive: true });
  }

  for (const rel of STAGED_ALLOWLIST) {
    const src = path.join(worktreePath, rel);
    if (!existsSync(src)) {
      continue;
    }
    const dest = path.join(stagePath, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    cpSync(src, dest, { recursive: true });
  }

  const stageNodeModules = path.join(stagePath, "node_modules");
  if (existsSync(rootNodeModules) && !existsSync(stageNodeModules)) {
    symlinkSync(rootNodeModules, stageNodeModules, "dir");
  }

  return snapshotDirectoryFiles(stagePath);
}

/** Diff snapshots without admitting rejected edits into the trusted worktree. */
function diffSnapshots(before: Map<string, Buffer>, after: Map<string, Buffer>): string {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "parser-attempt-diff-"));
  try {
    for (const [side, snapshot] of [
      ["before", before],
      ["after", after],
    ] as const) {
      mkdirSync(path.join(tmp, side));
      for (const [file, content] of snapshot) {
        const dest = path.join(tmp, side, file);
        mkdirSync(path.dirname(dest), { recursive: true });
        writeFileSync(dest, content);
      }
    }
    let diff: string;
    try {
      diff = execFileSync(
        "git",
        [
          "diff",
          "--no-index",
          "--no-ext-diff",
          "--no-color",
          "--binary",
          "--no-renames",
          "--",
          "before",
          "after",
        ],
        {
          cwd: tmp,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (error) {
      // git diff exits 1 when differences exist; other errors are not evidence.
      const result = error as { status?: number; stdout?: string };
      if (result.status !== 1 || typeof result.stdout !== "string") throw error;
      diff = result.stdout;
    }
    return diff
      .split("\n")
      .map((line) =>
        /^(diff --git |--- |\+\+\+ )/.test(line)
          ? line.replace(/([ab])\/(?:before|after)\//g, "$1/")
          : line,
      )
      .join("\n");
  } finally {
    if (process.platform === "darwin") execFileSync("/usr/bin/trash", [tmp]);
    else rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Staged Workspace & Worktree Sandbox module (ADR-0002).
 *
 * Isolates the Repair Agent in a minimal temporary staging directory with no `.git`
 * history, no hidden verification files, and no offline replay patch. Valid `src/parser/`
 * edits are synced into a clean `git worktree` for unified diffing, trusted parent
 * verification, and optional branch commit.
 */
export function createPatchSandbox(
  repoRoot: string,
  branchName: string,
  options: PatchSandboxOptions = {},
): PatchSandbox {
  const baseRef = resolveWorktreeBaseRef(repoRoot, options.baseRef);
  const allowedPrefixes = options.allowedPrefixes ?? DEFAULT_ALLOWED_PREFIXES;
  const unitTestFiles = options.unitTestFiles ?? DEFAULT_UNIT_TEST_FILES;

  const worktreesRoot = path.join(repoRoot, ".parser-repair-worktrees");
  mkdirSync(worktreesRoot, { recursive: true });
  const slug = branchName.replace(/[^a-zA-Z0-9._-]+/g, "-");
  const worktreePath = path.join(
    worktreesRoot,
    `${slug}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  );

  runGit(repoRoot, ["worktree", "add", "-B", branchName, worktreePath, baseRef]);

  const rootNodeModules = path.join(repoRoot, "node_modules");
  const wtNodeModules = path.join(worktreePath, "node_modules");
  if (existsSync(rootNodeModules) && !existsSync(wtNodeModules)) {
    symlinkSync(rootNodeModules, wtNodeModules, "dir");
  }

  const stagePath = mkdtempSync(path.join(os.tmpdir(), "parser-repair-stage-"));
  let baselineSnapshot = populateStageFromWorktree(worktreePath, stagePath, rootNodeModules);
  let previousSnapshot: Map<string, Buffer> | undefined;

  const resetWorktree = (): void => {
    runGit(worktreePath, ["checkout", "--", "."]);
    runGit(worktreePath, ["clean", "-fd", "--exclude=node_modules"]);
  };

  return {
    stagePath,
    worktreePath,
    branchName,

    reset(): void {
      resetWorktree();
      baselineSnapshot = populateStageFromWorktree(worktreePath, stagePath, rootNodeModules);
    },

    inspectChanges(): SandboxChangeInspection {
      const currentSnapshot = snapshotDirectoryFiles(stagePath);
      const changedFiles: string[] = [];

      const allKeys = new Set<string>([...baselineSnapshot.keys(), ...currentSnapshot.keys()]);
      for (const rel of Array.from(allKeys).sort()) {
        const before = baselineSnapshot.get(rel);
        const after = currentSnapshot.get(rel);
        if (!before || !after || !before.equals(after)) {
          changedFiles.push(rel);
        }
      }

      const diff = diffSnapshots(baselineSnapshot, currentSnapshot);
      const changesFromPrevious = previousSnapshot
        ? diffSnapshots(previousSnapshot, currentSnapshot)
        : null;
      previousSnapshot = currentSnapshot;

      if (changedFiles.length === 0) {
        return {
          allowed: false,
          changedFiles: [],
          violations: ["Repair Agent produced zero file modifications"],
          diff,
          changesFromPrevious,
        };
      }

      const violations: string[] = [];
      for (const file of changedFiles) {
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
          changedFiles,
          violations,
          diff,
          changesFromPrevious,
        };
      }

      // Sync verified in-scope changes from staging workspace into clean git worktree.
      resetWorktree();
      for (const rel of changedFiles) {
        const src = path.join(stagePath, rel);
        const dest = path.join(worktreePath, rel);
        if (existsSync(src)) {
          mkdirSync(path.dirname(dest), { recursive: true });
          copyFileSync(src, dest);
        } else if (existsSync(dest)) {
          rmSync(dest, { force: true });
        }
      }

      return {
        allowed: true,
        changedFiles,
        violations: [],
        diff,
        changesFromPrevious,
      };
    },

    verify(targetFixturePath: string): SandboxVerificationResult {
      const tscBin = path.join(worktreePath, "node_modules/.bin/tsc");
      const vitestBin = path.join(worktreePath, "node_modules/.bin/vitest");
      const tsxBin = path.join(worktreePath, "node_modules/.bin/tsx");

      const checks: VerificationCheck[] = [
        { name: "typecheck", status: "not-run", output: "" },
        { name: "parser-tests", status: "not-run", output: "" },
        { name: "fixtures", status: "not-run", output: "" },
      ];
      const errorOutput = (error: unknown): string => {
        const result = error as { stdout?: unknown; stderr?: unknown };
        return (
          [result.stdout, result.stderr].filter(Boolean).map(String).join("\n") || String(error)
        );
      };
      const existingTests = unitTestFiles.filter((file) =>
        existsSync(path.join(worktreePath, file)),
      );
      for (const [index, bin, args] of [
        [0, tscBin, ["--noEmit"]],
        [1, vitestBin, ["run", ...existingTests]],
      ] as const) {
        if (index === 1 && existingTests.length === 0) continue;
        const check = checks[index];
        if (!check) continue;
        try {
          check.output = execFileSync(bin, [...args], {
            cwd: worktreePath,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 60_000,
          });
          check.status = "passed";
        } catch (error) {
          check.status = "failed";
          check.output = errorOutput(error);
          return {
            passed: false,
            verifications: [],
            checks,
            error: `Typecheck or Vitest suite failed (${check.name}): ${check.output.slice(0, 800)}`,
          };
        }
      }
      const fixtureCheck = checks[2] as VerificationCheck;
      try {
        const raw = execFileSync(
          tsxBin,
          ["src/loop/verify-worktree.ts", targetFixturePath, repoRoot],
          {
            cwd: worktreePath,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 60_000,
          },
        );
        const parsed = JSON.parse(raw) as {
          allPassed: boolean;
          results: FixtureVerification[];
        };
        fixtureCheck.status = parsed.allPassed ? "passed" : "failed";
        fixtureCheck.output = raw;
        return { passed: parsed.allPassed, verifications: parsed.results, checks };
      } catch (err) {
        fixtureCheck.status = "failed";
        fixtureCheck.output = errorOutput(err);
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
          return { passed: false, verifications: parsed.results, checks, error: failedSummary };
        } catch {
          return {
            passed: false,
            verifications: [],
            checks,
            error: `Worktree fixture verifier crashed: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
    },

    readReviewContext(): { selectorsTs: string; parserTs: string; schemaTs: string } {
      return {
        selectorsTs: readFileSync(path.join(worktreePath, "src/parser/selectors.ts"), "utf8"),
        parserTs: readFileSync(path.join(worktreePath, "src/parser/google-serp.ts"), "utf8"),
        schemaTs: readFileSync(path.join(worktreePath, "src/schema/google-serp.ts"), "utf8"),
      };
    },

    commit(files: string[], message: string): string {
      runGit(worktreePath, ["add", "--", ...files]);
      const identityArgs = hasGitIdentity(worktreePath)
        ? []
        : [
            "-c",
            "user.name=Parser Repair Loop",
            "-c",
            "user.email=parser-repair-loop@users.noreply.github.com",
          ];
      runGit(worktreePath, [...identityArgs, "commit", "-m", message]);
      return runGit(worktreePath, ["rev-parse", "--short", "HEAD"]);
    },

    cleanup(deleteBranch = false): void {
      try {
        rmSync(stagePath, { recursive: true, force: true });
      } catch {
        // Ignore temp stage cleanup errors.
      }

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
          // Ignore prune cleanup errors.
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
