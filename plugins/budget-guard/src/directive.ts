import { readFileSync } from 'node:fs';
import path from 'node:path';
import { type BudgetLimits, DEFAULT_LIMITS, HARD_CAPS } from './policy.js';

export const DIRECTIVE_VERSION = 1;
export const CANCEL_VERSION = 1;

/**
 * One turn's budget handoff, written by the gateway before `run()` and read by
 * the plugin once at `turn/start`. It carries the daily ledger snapshot; the
 * plugin adds this turn's own usage on top instead of writing the ledger.
 */
export interface BudgetDirective {
  readonly version: typeof DIRECTIVE_VERSION;
  readonly sessionId: string;
  /** Gateway turn id; absent on M0 compatibility routes. */
  readonly turnId?: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly maxSteps: number;
  readonly maxTurnMs: number;
  readonly dailyUsedTokens: number;
  readonly dailyLimitTokens: number;
  readonly dailyResetAt: number;
}

/** One user-cancel request; `turnId` keeps a stale file from stopping a later turn. */
export interface CancelDirective {
  readonly version: typeof CANCEL_VERSION;
  readonly sessionId: string;
  readonly turnId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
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
    turnId,
    issuedAt,
    expiresAt,
    maxSteps,
    maxTurnMs,
    dailyUsedTokens,
    dailyLimitTokens,
    dailyResetAt,
  } = value;

  if (turnId !== undefined && (typeof turnId !== 'string' || !isSafeName(turnId))) {
    return null;
  }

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
    ...(turnId === undefined ? {} : { turnId }),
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
 * Validate a user-cancel file. A missing, expired, malformed, or foreign
 * directive returns null; the caller must never cancel on an unverified file.
 */
export function parseCancelDirective(
  value: unknown,
  sessionId: string,
  now: number,
): CancelDirective | null {
  if (!isRecord(value)) {
    return null;
  }
  if (value.version !== CANCEL_VERSION || value.sessionId !== sessionId) {
    return null;
  }
  const { turnId, issuedAt, expiresAt } = value;
  if (typeof turnId !== 'string' || !isSafeName(turnId)) {
    return null;
  }
  if (
    !isNonNegativeInteger(issuedAt) ||
    !isNonNegativeInteger(expiresAt) ||
    now >= expiresAt ||
    expiresAt <= issuedAt
  ) {
    return null;
  }
  return { version: CANCEL_VERSION, sessionId, turnId, issuedAt, expiresAt };
}

/**
 * Read the raw directive JSON for one session, or undefined when the file is
 * absent, unreadable, or the session id is not a safe file name.
 */
export function readBudgetDirective(directivesDir: string | undefined, sessionId: string): unknown {
  return readDirectiveFile(directivesDir, sessionId);
}

/** Read the raw cancel JSON for one session, or undefined when absent / unreadable. */
export function readCancelDirective(cancelDir: string | undefined, sessionId: string): unknown {
  return readDirectiveFile(cancelDir, sessionId);
}

function readDirectiveFile(dir: string | undefined, sessionId: string): unknown {
  if (dir === undefined || dir.length === 0 || !isSafeName(sessionId)) {
    return undefined;
  }

  try {
    const file = path.join(dir, `${sessionId}.json`);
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

function isSafeName(value: string): boolean {
  return (
    /^[A-Za-z0-9._:-]{1,200}$/.test(value) &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\')
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
