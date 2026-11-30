import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { redactSecrets, redactText } from "./diagnostics.js";
import type { ReasonCode } from "./policy.js";

export interface ConflictHistoryEntry {
  timestamp: string;
  port: number;
  state: string;
  reasonCode?: ReasonCode;
  ownerName?: string;
  cwd?: string;
}

export interface ConflictHistorySummary {
  totalEntries: number;
  byPort: Record<number, number>;
  byReasonCode: Record<string, number>;
}

const DEFAULT_HISTORY_FILE = ".port-reclaim-history.json";
const MAX_HISTORY_ENTRIES = 200;

export function historyFilePath(cwd: string, customPath?: string): string {
  return path.resolve(cwd, customPath ?? DEFAULT_HISTORY_FILE);
}

export async function readConflictHistory(cwd: string, customPath?: string): Promise<ConflictHistoryEntry[]> {
  const file = historyFilePath(cwd, customPath);
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as ConflictHistoryEntry[]) : [];
  } catch {
    return [];
  }
}

export async function appendConflictHistory(
  cwd: string,
  entries: ConflictHistoryEntry[],
  customPath?: string,
): Promise<string> {
  const file = historyFilePath(cwd, customPath);
  const existing = await readConflictHistory(cwd, customPath);
  const redacted = entries.map((e) => ({
    ...e,
    ...(e.cwd ? { cwd: redactText(e.cwd, cwd) } : {}),
    ...(e.ownerName ? { ownerName: redactSecrets(e.ownerName) } : {}),
  }));
  const combined = [...existing, ...redacted].slice(-MAX_HISTORY_ENTRIES);
  await writeFile(file, `${JSON.stringify(combined, null, 2)}\n`, "utf8");
  return file;
}

export async function clearConflictHistory(cwd: string, customPath?: string): Promise<void> {
  const file = historyFilePath(cwd, customPath);
  await rm(file, { force: true });
}

export function summarizeConflictHistory(entries: ConflictHistoryEntry[]): ConflictHistorySummary {
  const byPort: Record<number, number> = {};
  const byReasonCode: Record<string, number> = {};
  for (const e of entries) {
    byPort[e.port] = (byPort[e.port] ?? 0) + 1;
    if (e.reasonCode) byReasonCode[e.reasonCode] = (byReasonCode[e.reasonCode] ?? 0) + 1;
  }
  return { totalEntries: entries.length, byPort, byReasonCode };
}
