import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { FailureClass } from "./classifier.js";

export type LoopFinalStatus =
  | "HEALTHY_NOOP"
  | "HALTED_ANTI_BOT"
  | "HALTED_ENCRYPTED_REDIRECT"
  | "SKIPPED_DUPLICATE_PR"
  | "PR_READY"
  | "PR_OPENED"
  | "ESCALATED_FAIL_CLOSED";

export interface RunLedgerEntry {
  runId: string;
  timestamp: string;
  fixture: string;
  mode: "replay" | "codex" | "claude";
  classification: FailureClass;
  driftSignature: string;
  rawHtmlTokens: number;
  prunedHtmlTokens: number;
  tokenReductionPct: number;
  attempts: number;
  estimatedCostUsd: number;
  judgePassed: boolean | null;
  finalStatus: LoopFinalStatus;
  branchName?: string;
  prUrl?: string;
  summary: string;
}

export function appendLedgerEntry(ledgerPath: string, entry: RunLedgerEntry): void {
  mkdirSync(path.dirname(ledgerPath), { recursive: true });
  appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, "utf8");
}

export function readLedgerEntries(ledgerPath: string): RunLedgerEntry[] {
  if (!existsSync(ledgerPath)) {
    return [];
  }
  return readFileSync(ledgerPath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as RunLedgerEntry);
}

export function hasActiveDriftSignature(ledgerPath: string, driftSignature: string): boolean {
  const entries = readLedgerEntries(ledgerPath);
  return entries.some(
    (entry) =>
      entry.driftSignature === driftSignature &&
      (entry.finalStatus === "PR_OPENED" || entry.finalStatus === "PR_READY"),
  );
}
