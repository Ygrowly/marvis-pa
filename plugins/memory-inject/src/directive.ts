import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

/**
 * Plugin half of the per-turn injection handoff.
 *
 * The gateway writes one directive per session before `run()`; this module
 * validates it as untrusted input. A missing, malformed, foreign, or expired
 * file yields null, which means "no injection" — never a thrown error that
 * would fail a turn.
 */

export const MEMORY_INJECT_DIRECTIVE_VERSION = 1;
export const MAX_INJECT_BLOCK_CHARS = 20_000;
export const MAX_INJECT_MEMORIES = 100;
export const MAX_INJECT_REPLACEMENTS = 20;

export const INJECT_RESULTS = [
  'injected',
  'no_hit',
  'budget_drop',
  'diversity_drop',
  'store_timeout',
  'prepare_failed',
] as const;
export type InjectResultStatus = (typeof INJECT_RESULTS)[number];

export interface MemoryInjectProfile {
  readonly maxItems: number;
  readonly maxTokens: number;
}

/** One old block the gateway wants rewritten on the model-visible surface. */
export interface MemoryInjectReplacement {
  readonly messageId: string;
  readonly seq: number;
  readonly block: string;
  readonly memoryIds: readonly string[];
  readonly staleIds: readonly string[];
}

export interface MemoryInjectDirective {
  readonly version: typeof MEMORY_INJECT_DIRECTIVE_VERSION;
  readonly sessionId: string;
  readonly turnId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly scenario: string;
  readonly profile: MemoryInjectProfile;
  readonly block: string;
  readonly memoryIds: readonly string[];
  readonly scores: readonly number[];
  readonly tokens: number;
  readonly result: InjectResultStatus;
  readonly replacements: readonly MemoryInjectReplacement[];
}

/** Validate one directive read from disk; null means the caller must not inject. */
export function parseMemoryInjectDirective(
  value: unknown,
  sessionId: string,
  now: number,
): MemoryInjectDirective | null {
  if (!isRecord(value)) {
    return null;
  }
  if (value.version !== MEMORY_INJECT_DIRECTIVE_VERSION || value.sessionId !== sessionId) {
    return null;
  }
  if (typeof value.turnId !== 'string' || !isSafeName(value.turnId)) {
    return null;
  }
  const { issuedAt, expiresAt, scenario, block, tokens } = value;
  if (
    !isNonNegativeInteger(issuedAt) ||
    !isNonNegativeInteger(expiresAt) ||
    now >= expiresAt ||
    expiresAt <= issuedAt
  ) {
    return null;
  }
  if (typeof scenario !== 'string' || scenario.length === 0 || scenario.length > 64) {
    return null;
  }
  if (typeof block !== 'string' || block.length > MAX_INJECT_BLOCK_CHARS) {
    return null;
  }
  if (!isNonNegativeInteger(tokens)) {
    return null;
  }

  const profile = value.profile;
  if (
    !isRecord(profile) ||
    !isBoundedInteger(profile.maxItems, 1, MAX_INJECT_MEMORIES) ||
    !isBoundedInteger(profile.maxTokens, 1, 100_000)
  ) {
    return null;
  }
  if (!isInjectResult(value.result)) {
    return null;
  }

  const memoryIds = value.memoryIds;
  if (
    !Array.isArray(memoryIds) ||
    memoryIds.length > MAX_INJECT_MEMORIES ||
    !memoryIds.every((id) => typeof id === 'string' && isSafeName(id))
  ) {
    return null;
  }
  const scores = value.scores;
  if (
    !Array.isArray(scores) ||
    scores.length !== memoryIds.length ||
    !scores.every((score) => typeof score === 'number' && Number.isFinite(score))
  ) {
    return null;
  }

  // Older directives have no replacements field; treat it as empty.
  const replacements = parseReplacements(value.replacements);
  if (replacements === null) {
    return null;
  }

  return {
    version: MEMORY_INJECT_DIRECTIVE_VERSION,
    sessionId,
    turnId: value.turnId,
    issuedAt,
    expiresAt,
    scenario,
    profile: { maxItems: profile.maxItems, maxTokens: profile.maxTokens },
    block,
    memoryIds: [...memoryIds],
    scores: [...scores],
    tokens,
    result: value.result,
    replacements,
  };
}

function parseReplacements(value: unknown): MemoryInjectReplacement[] | null {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_INJECT_REPLACEMENTS) {
    return null;
  }
  const replacements: MemoryInjectReplacement[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) {
      return null;
    }
    const { messageId, seq, block, memoryIds, staleIds } = raw;
    if (typeof messageId !== 'string' || !isSafeName(messageId)) {
      return null;
    }
    if (!isNonNegativeInteger(seq)) {
      return null;
    }
    if (typeof block !== 'string' || block.length === 0 || block.length > MAX_INJECT_BLOCK_CHARS) {
      return null;
    }
    if (!isSafeNameArray(memoryIds) || !isSafeNameArray(staleIds)) {
      return null;
    }
    replacements.push({
      messageId,
      seq,
      block,
      memoryIds: [...memoryIds],
      staleIds: [...staleIds],
    });
  }
  return replacements;
}

/**
 * Read and delete one session's directive. The file is consumed even when it
 * fails validation so a bad writer cannot retry the same payload every turn.
 */
export function takeMemoryInjectDirective(
  directivesDir: string | undefined,
  sessionId: string,
  now: number,
): MemoryInjectDirective | null {
  if (directivesDir === undefined || directivesDir.length === 0 || !isSafeName(sessionId)) {
    return null;
  }

  const file = path.join(directivesDir, `${sessionId}.json`);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    rmSync(file, { force: true });
  } catch {
    // A leftover file is overwritten before the next turn; injection goes on.
  }

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  return parseMemoryInjectDirective(value, sessionId, now);
}

function isInjectResult(value: unknown): value is InjectResultStatus {
  return typeof value === 'string' && (INJECT_RESULTS as readonly string[]).includes(value);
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

function isSafeNameArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_INJECT_MEMORIES &&
    value.every((item) => typeof item === 'string' && isSafeName(item))
  );
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedInteger(value: unknown, min: number, max: number): value is number {
  return isNonNegativeInteger(value) && value >= min && value <= max;
}
