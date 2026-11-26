import { readFileSync } from 'node:fs';
import path from 'node:path';
import { type BudgetLimits, DEFAULT_LIMITS, HARD_CAPS } from './policy.js';

export const DIRECTIVE_VERSION = 1;

/**
 * One turn's budget handoff, written by the gateway before `run()` and read by
 * the plugin once at `turn/start`. It carries the daily ledger snapshot; the
 * plugin adds this turn's own usage on top instead of writing the ledger.
 */
export interface BudgetDirective {
  readonly version: typeof DIRECTIVE_VERSION;
  readonly sessionId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly maxSteps: number;
  readonly maxTurnMs: number;
  readonly dailyUsedTokens: number;
  readonly dailyLimitTokens: number;
  readonly dailyResetAt: number;
}

/**
 * Validate a directive read from disk.
 *
 * A missing, expired, malformed, or over-hard-cap directive returns null so the
 * caller falls back to defaults. Hard caps are checked here as well as at the
 * gateway: the plugin reads a file, and a corrupt or tampered file must not be
 * able to grant an unlimited budget.
 */
export function parseBudgetDirective(
  value: unknown,
  sessionId: string,
  now: number,
): BudgetDirective | null {
  if (!isRecord(value)) {
    return null;
  }
  if (value.version !== DIRECTIVE_VERSION || value.sessionId !== sessionId) {
    return null;
  }

  const {
    issuedAt,
    expiresAt,
    maxSteps,
    maxTurnMs,
    dailyUsedTokens,
    dailyLimitTokens,
    dailyResetAt,
  } = value;

  if (
    !isNonNegativeInteger(issuedAt) ||
    !isNonNegativeInteger(expiresAt) ||
    !isNonNegativeInteger(maxSteps) ||
    !isNonNegativeInteger(maxTurnMs) ||
    !isNonNegativeInteger(dailyUsedTokens) ||
    !isNonNegativeInteger(dailyLimitTokens) ||
    !isNonNegativeInteger(dailyResetAt)
  ) {
    return null;
  }

  if (now >= expiresAt || expiresAt <= issuedAt) {
    return null;
  }

  if (
    maxSteps < 1 ||
    maxSteps > HARD_CAPS.maxSteps ||
    maxTurnMs < 1 ||
    maxTurnMs > HARD_CAPS.maxTurnMs ||
    dailyLimitTokens < 1 ||
    dailyLimitTokens > HARD_CAPS.dailyLimitTokens
  ) {
    return null;
  }

  return {
    version: DIRECTIVE_VERSION,
    sessionId,
    issuedAt,
    expiresAt,
    maxSteps,
    maxTurnMs,
    dailyUsedTokens,
    dailyLimitTokens,
    dailyResetAt,
  };
}

/**
 * Read the raw directive JSON for one session, or undefined when the file is
 * absent, unreadable, or the session id is not a safe file name.
 */
export function readBudgetDirective(directivesDir: string | undefined, sessionId: string): unknown {
  if (directivesDir === undefined || directivesDir.length === 0) {
    return undefined;
  }
  if (
    sessionId.length === 0 ||
    sessionId === '.' ||
    sessionId === '..' ||
    sessionId.includes('/') ||
    sessionId.includes('\\')
  ) {
    return undefined;
  }

  try {
    const file = path.join(directivesDir, `${sessionId}.json`);
    return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

/** Local-midnight timestamp for the day after `now`; `setHours(24)` handles DST. */
export function nextMidnight(now: number): number {
  const date = new Date(now);
  date.setHours(24, 0, 0, 0);
  return date.getTime();
}

/** Resolve the limits a directive grants, or the plugin defaults when it is absent. */
export function limitsFromDirective(directive: BudgetDirective | null): BudgetLimits {
  if (directive === null) {
    return DEFAULT_LIMITS;
  }
  return {
    maxSteps: directive.maxSteps,
    maxTurnMs: directive.maxTurnMs,
    dailyLimitTokens: directive.dailyLimitTokens,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
