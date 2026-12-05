import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  type InjectProfile,
  type InjectResultStatus,
  MAX_INJECT_BLOCK_CHARS,
  MAX_INJECT_REPLACEMENTS,
  type MemoryInjectReplacement,
  type MemoryInjectResult,
} from './memory-inject.js';

export { MAX_INJECT_BLOCK_CHARS, MAX_INJECT_REPLACEMENTS };

/**
 * Gateway half of the per-turn injection handoff.
 *
 * One directive per session per turn: written before `run()`, consumed by
 * `@marvis/memory-inject` at the first pre-step, and removed when the turn
 * settles. The plugin validates the same schema independently; it treats the
 * file as untrusted input (same trust boundary as the budget directive).
 */

export const MEMORY_INJECT_DIRECTIVE_VERSION = 1;

/** A directive older than this belongs to no live turn. */
export const INJECT_DIRECTIVE_TTL_MS = 10 * 60_000;

export interface MemoryInjectDirective {
  readonly version: typeof MEMORY_INJECT_DIRECTIVE_VERSION;
  readonly sessionId: string;
  readonly turnId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly scenario: string;
  readonly profile: InjectProfile;
  readonly block: string;
  readonly memoryIds: readonly string[];
  readonly scores: readonly number[];
  readonly tokens: number;
  readonly result: InjectResultStatus;
  /** Old blocks to rewrite on the model-visible surface before the new block. */
  readonly replacements: readonly MemoryInjectReplacement[];
}

export interface BuildMemoryInjectDirectiveInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly now: number;
  readonly result: MemoryInjectResult;
}

export function buildMemoryInjectDirective(
  input: BuildMemoryInjectDirectiveInput,
): MemoryInjectDirective {
  assertSafeSessionId(input.sessionId);
  assertSafeTurnId(input.turnId);
  const { result } = input;
  if (result.block.length > MAX_INJECT_BLOCK_CHARS) {
    throw new Error('memory-inject: block exceeds the maximum length');
  }
  if (!Number.isSafeInteger(result.tokens) || result.tokens < 0) {
    throw new Error('memory-inject: tokens must be a non-negative safe integer');
  }
  if (result.replacements.length > MAX_INJECT_REPLACEMENTS) {
    throw new Error('memory-inject: too many replacements');
  }
  const replacements = result.replacements.map((replacement) => {
    if (!/^[A-Za-z0-9._:-]{1,200}$/.test(replacement.messageId)) {
      throw new Error('memory-inject: unsafe replacement message id');
    }
    if (!Number.isSafeInteger(replacement.seq) || replacement.seq < 0) {
      throw new Error('memory-inject: replacement seq must be a non-negative safe integer');
    }
    if (replacement.block.length === 0) {
      throw new Error('memory-inject: replacement block must not be empty');
    }
    if (replacement.block.length > MAX_INJECT_BLOCK_CHARS) {
      throw new Error('memory-inject: replacement block exceeds the maximum length');
    }
    return {
      messageId: replacement.messageId,
      seq: replacement.seq,
      block: replacement.block,
      memoryIds: [...replacement.memoryIds],
      staleIds: [...replacement.staleIds],
    };
  });

  return {
    version: MEMORY_INJECT_DIRECTIVE_VERSION,
    sessionId: input.sessionId,
    turnId: input.turnId,
    issuedAt: input.now,
    expiresAt: input.now + INJECT_DIRECTIVE_TTL_MS,
    scenario: result.scenario,
    profile: { maxItems: result.profile.maxItems, maxTokens: result.profile.maxTokens },
    block: result.block,
    memoryIds: [...result.memoryIds],
    scores: [...result.scores],
    tokens: result.tokens,
    result: result.result,
    replacements,
  };
}

/** Write via a same-directory temp file so the plugin never reads a partial JSON. */
export function writeMemoryInjectDirective(
  directivesDir: string,
  directive: MemoryInjectDirective,
): string {
  assertSafeSessionId(directive.sessionId);
  mkdirSync(directivesDir, { recursive: true });
  const file = path.join(directivesDir, `${directive.sessionId}.json`);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(directive), 'utf8');
  try {
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return file;
}

export function removeMemoryInjectDirective(directivesDir: string, sessionId: string): void {
  assertSafeSessionId(sessionId);
  rmSync(path.join(directivesDir, `${sessionId}.json`), { force: true });
}

function assertSafeSessionId(sessionId: string): void {
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(sessionId) || sessionId === '.' || sessionId === '..') {
    throw new Error('memory-inject: unsafe session id');
  }
}

function assertSafeTurnId(turnId: string): void {
  if (!/^[A-Za-z0-9._:-]{1,200}$/.test(turnId)) {
    throw new Error('memory-inject: unsafe turn id');
  }
}
