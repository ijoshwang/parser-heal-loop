export interface TamperCheckResult {
  allowed: boolean;
  changedFiles: string[];
  violations: string[];
}

const DEFAULT_ALLOWED_PREFIXES = ["src/parser/"];

/**
 * Deterministic Anti-Reward-Hacking Guard.
 *
 * Ensures the autonomous actor ONLY modifies files inside `src/parser/**`.
 * Any modification to schemas, tests, golden fixtures, eval rubrics, loop code,
 * or CI workflows is rejected immediately before tests are trusted.
 */
export function checkWriteScope(
  changedFiles: string[],
  allowedPrefixes: string[] = DEFAULT_ALLOWED_PREFIXES,
): TamperCheckResult {
  const normalized = changedFiles
    .map((file) => file.trim().replace(/\\/g, "/").replace(/^\.\//, ""))
    .filter((file) => file.length > 0);

  if (normalized.length === 0) {
    return {
      allowed: false,
      changedFiles: [],
      violations: ["Actor produced zero file modifications"],
    };
  }

  const violations: string[] = [];
  for (const file of normalized) {
    const isAllowed = allowedPrefixes.some((prefix) => file.startsWith(prefix));
    if (!isAllowed) {
      violations.push(`Write-scope violation: '${file}' is outside allowed paths (${allowedPrefixes.join(", ")})`);
    }
  }

  return {
    allowed: violations.length === 0,
    changedFiles: normalized,
    violations,
  };
}
