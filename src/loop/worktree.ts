import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";

export interface WorktreeHandle {
  worktreePath: string;
  branchName: string;
  cleanup: (deleteBranch?: boolean) => void;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function createIsolatedWorktree(
  repoRoot: string,
  branchName: string,
  baseRef = "HEAD",
): WorktreeHandle {
  const worktreesRoot = path.join(repoRoot, ".serp-heal-worktrees");
  mkdirSync(worktreesRoot, { recursive: true });
  const slug = branchName.replace(/[^a-zA-Z0-9._-]+/g, "-");
  const worktreePath = path.join(worktreesRoot, `${slug}-${Date.now()}`);

  runGit(repoRoot, ["worktree", "add", "-B", branchName, worktreePath, baseRef]);

  // Share read-only node_modules symlink so Vitest/tsx run immediately inside the isolated worktree.
  const rootNodeModules = path.join(repoRoot, "node_modules");
  const wtNodeModules = path.join(worktreePath, "node_modules");
  if (existsSync(rootNodeModules) && !existsSync(wtNodeModules)) {
    symlinkSync(rootNodeModules, wtNodeModules, "dir");
  }

  const cleanup = (deleteBranch = false): void => {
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
  };

  return { worktreePath, branchName, cleanup };
}

export function getWorktreeChangedFiles(worktreePath: string): string[] {
  const tracked = runGit(worktreePath, ["diff", "--name-only", "HEAD"]);
  const untracked = runGit(worktreePath, ["ls-files", "--others", "--exclude-standard"]);
  return [...tracked.split("\n"), ...untracked.split("\n")]
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line !== "node_modules");
}

export function getWorktreeDiff(worktreePath: string): string {
  return runGit(worktreePath, ["diff", "HEAD"]);
}

export function commitWorktreeChanges(
  worktreePath: string,
  files: string[],
  commitMessage: string,
): string {
  runGit(worktreePath, ["add", "--", ...files]);
  runGit(worktreePath, ["commit", "-m", commitMessage]);
  return runGit(worktreePath, ["rev-parse", "--short", "HEAD"]);
}
