import type { Dirent } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { billedTokens, nextMidnight, type TokenUsage, tokenUsageOfEvent } from './budget.js';

const SESSION_LOG_FILENAME = 'session.v4.jsonl';

/** One local-day row of the `usage_daily` projection. */
export interface UsageDayRecord {
  readonly day: string;
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** NULL while no trusted price source exists; never guess. */
  readonly costUsd: number | null;
}

interface DayTotals {
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Rebuild the last `days` local days from the dsh session logs.
 *
 * One usage-bearing event is one request. Prompt-side cache tokens are folded
 * into `inputTokens` so `input + output` equals the budget ledger's billed
 * total. Events without usage are skipped, not estimated.
 *
 * Async reads keep large session directories from blocking SSE heartbeats.
 */
export async function scanUsageDays(
  sessionsDir: string,
  days: number,
  now: number,
): Promise<UsageDayRecord[]> {
  const window = usageWindow(days, now);
  const totals = new Map<string, DayTotals>();

  for await (const file of sessionLogFiles(sessionsDir)) {
    let content: string;
    try {
      content = await readFile(file, 'utf8');
    } catch {
      continue;
    }

    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      let value: unknown;
      try {
        value = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isRecord(value) || typeof value.type !== 'string') {
        continue;
      }
      if (!isNonNegativeSafeInteger(value.time)) {
        continue;
      }
      if (value.time < window.start || value.time >= window.end) {
        continue;
      }

      const usage = tokenUsageOfEvent({ type: value.type, data: value.data });
      if (usage === null) {
        continue;
      }

      const day = localDayKey(value.time);
      const entry = totals.get(day) ?? { requests: 0, inputTokens: 0, outputTokens: 0 };
      entry.requests += 1;
      entry.inputTokens += inputTokensOf(usage);
      entry.outputTokens += usage.outputTokens;
      totals.set(day, entry);
    }
  }

  return [...totals.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([day, entry]) => ({
      day,
      requests: entry.requests,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      costUsd: null,
    }));
}

function usageWindow(days: number, now: number): { start: number; end: number } {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  return { start: start.getTime(), end: nextMidnight(now) };
}

/**
 * Input side of the billed total. When the provider reports `totalTokens`,
 * subtract output instead of summing parts so every row agrees with
 * `billedTokens()` even if the parts do not add up.
 */
function inputTokensOf(usage: TokenUsage): number {
  const billed = billedTokens(usage);
  if (usage.totalTokens !== undefined && billed >= usage.outputTokens) {
    return billed - usage.outputTokens;
  }
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
}

/** `YYYY-MM-DD` in the host's local timezone. */
export function localDayKey(time: number): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

async function* sessionLogFiles(root: string): AsyncGenerator<string> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      yield* sessionLogFiles(full);
    } else if (entry.isFile() && entry.name === SESSION_LOG_FILENAME) {
      yield full;
    }
  }
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
