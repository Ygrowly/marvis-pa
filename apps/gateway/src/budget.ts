import { randomUUID } from 'node:crypto';
import {
  type Dirent,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { type BudgetKind, type BudgetWarning, WARN_RATIO } from './warnings.js';

const DIRECTIVE_VERSION = 1;
const SESSION_LOG_FILENAME = 'session.v4.jsonl';
const DIRECTIVE_GRACE_MS = 60_000;

export interface BudgetLimits {
  readonly maxSteps: number;
  readonly maxTurnMs: number;
  readonly dailyLimitTokens: number;
}

/** Gateway defaults for one turn; the plugin falls back to the same values when no directive exists. */
export const DEFAULT_BUDGET_LIMITS: BudgetLimits = {
  maxSteps: 8,
  maxTurnMs: 600_000,
  dailyLimitTokens: 300_000,
};

/** Absolute ceiling; neither the gateway nor a directive may grant more. */
export const BUDGET_HARD_CAPS: BudgetLimits = {
  maxSteps: 32,
  maxTurnMs: 3_600_000,
  dailyLimitTokens: 1_000_000,
};

/** Per-run add-ons from `--extra-steps` / `--extra-minutes` / `--extra-tokens`. */
export interface ExtraBudget {
  readonly steps?: number;
  readonly minutes?: number;
  readonly tokens?: number;
}

/** The requested extra budget would cross a hard cap; the gateway maps it to 400. */
export class BudgetExtraError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetExtraError';
  }
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface BudgetDirective {
  readonly version: typeof DIRECTIVE_VERSION;
  readonly sessionId: string;
  /** Gateway turn id; tests may omit it. */
  readonly turnId?: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly maxSteps: number;
  readonly maxTurnMs: number;
  readonly dailyUsedTokens: number;
  readonly dailyLimitTokens: number;
  readonly dailyResetAt: number;
}

/** The `session.event` fields the ledger reads; the SDK's SessionEvent is structurally compatible. */
export interface SessionEventLike {
  readonly type: string;
  readonly seq?: number;
  readonly time?: number;
  readonly data?: unknown;
}

export interface DailyUsage {
  readonly tokens: number;
  readonly usageMissing: number;
  readonly invalidLines: number;
  readonly unreadableFiles: number;
}

export interface BudgetLogger {
  warn(message: string): void;
}

export interface BudgetPrepareResult {
  readonly directive: BudgetDirective;
  readonly usage: DailyUsage;
  /** At most one daily token warning per local day. */
  readonly warning: BudgetWarning | null;
}

/** The app-facing budget boundary; the ledger owns all disk access. */
export interface ChatBudget {
  prepare(sessionId: string, extra?: ExtraBudget, turnId?: string): BudgetPrepareResult;
  /** Returns the tokens this call added to the pending overlay. */
  record(sessionId: string, events: readonly SessionEventLike[]): number;
  clear(sessionId: string): void;
}

export interface BudgetLedgerOptions {
  readonly dshHome: string;
  readonly now?: () => number;
  readonly logger?: BudgetLogger;
}

interface DayWindow {
  readonly start: number;
  readonly end: number;
}

interface ScannedUsage extends DailyUsage {
  /** `${sessionId}:${seq}` for every event that contributed tokens, used to dedupe live results. */
  readonly countedKeys: ReadonlySet<string>;
}

interface PendingUsage {
  readonly tokens: number;
  readonly time: number;
}

type EventUsage =
  | { readonly kind: 'ignored' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'tokens'; readonly tokens: number };

/**
 * Gateway-owned daily ledger.
 *
 * The authoritative source is the dsh session log: each `prepare` scans today's
 * events, which makes restarts and missed live events self-healing. Session
 * persistence batches appends (200ms), so a run that just finished may not be
 * on disk yet; `record` keeps those events in memory and `prepare` adds only
 * the ones the scan did not already count.
 */
export class BudgetLedger implements ChatBudget {
  private readonly sessionsDir: string;
  private readonly directivesDir: string;
  private readonly now: () => number;
  private readonly logger: BudgetLogger | undefined;
  private readonly pending = new Map<string, PendingUsage>();
  private warnedDay: string | null = null;

  constructor(options: BudgetLedgerOptions) {
    this.sessionsDir = path.join(options.dshHome, 'sessions');
    this.directivesDir = path.join(options.dshHome, 'budget', 'directives');
    this.now = options.now ?? Date.now;
    this.logger = options.logger;
  }

  prepare(sessionId: string, extra?: ExtraBudget, turnId?: string): BudgetPrepareResult {
    const now = this.now();
    const window = dayWindow(now);
    const limits = resolveLimits(extra);
    const scanned = scanDailyUsage(this.sessionsDir, now, this.logger);

    // Once an event is durable, the scan is authoritative; drop the overlay.
    for (const [key, pending] of this.pending) {
      if (
        scanned.countedKeys.has(key) ||
        pending.time < window.start ||
        pending.time >= window.end
      ) {
        this.pending.delete(key);
      }
    }
    let overlayTokens = 0;
    for (const pending of this.pending.values()) {
      overlayTokens += pending.tokens;
    }

    const dailyUsedTokens = scanned.tokens + overlayTokens;
    const directive = buildBudgetDirective({ sessionId, turnId, now, dailyUsedTokens, limits });
    writeBudgetDirective(this.directivesDir, directive);

    return {
      directive,
      usage: {
        tokens: scanned.tokens,
        usageMissing: scanned.usageMissing,
        invalidLines: scanned.invalidLines,
        unreadableFiles: scanned.unreadableFiles,
      },
      warning: this.dailyWarning(dailyUsedTokens, directive, now),
    };
  }

  record(sessionId: string, events: readonly SessionEventLike[]): number {
    const window = dayWindow(this.now());
    let added = 0;
    for (const event of events) {
      if (typeof event.time !== 'number' || event.time < window.start || event.time >= window.end) {
        continue;
      }
      const usage = usageOfEvent(event);
      if (usage.kind !== 'tokens') {
        continue;
      }
      const key = eventKey(sessionId, event);
      if (this.pending.has(key)) {
        continue;
      }
      this.pending.set(key, { tokens: usage.tokens, time: event.time });
      added += usage.tokens;
    }
    return added;
  }

  clear(sessionId: string): void {
    try {
      removeBudgetDirective(this.directivesDir, sessionId);
    } catch {
      this.logger?.warn(`budget_directive_clear_failed session=${sessionId}`);
    }
  }

  /** Warning state is in-memory; a restart may repeat one warning per day. */
  private dailyWarning(
    used: number,
    directive: BudgetDirective,
    now: number,
  ): BudgetWarning | null {
    if (directive.dailyLimitTokens <= 0 || used / directive.dailyLimitTokens < WARN_RATIO) {
      return null;
    }
    const day = new Date(now).toDateString();
    if (this.warnedDay === day) {
      return null;
    }
    this.warnedDay = day;
    return {
      budget: 'tokens',
      used,
      limit: directive.dailyLimitTokens,
      ratio: used / directive.dailyLimitTokens,
      resetsAt: directive.dailyResetAt,
    };
  }
}

/**
 * Sum today's billed tokens from the dsh session logs.
 *
 * `assistant/message` and `assistant/attempt` are mutually exclusive per
 * attempt: the former commits a surface message, the latter settles an attempt
 * that committed none. Compaction summaries are billed separately.
 */
export function scanDailyUsage(
  sessionsDir: string,
  now: number,
  logger?: BudgetLogger,
): ScannedUsage {
  const window = dayWindow(now);
  let tokens = 0;
  let usageMissing = 0;
  let invalidLines = 0;
  let unreadableFiles = 0;
  const countedKeys = new Set<string>();

  for (const file of sessionLogFiles(sessionsDir)) {
    const sessionId = path.basename(path.dirname(file));
    let content: string;
    try {
      content = readFileSync(file, 'utf8');
    } catch {
      unreadableFiles += 1;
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
        invalidLines += 1;
        continue;
      }
      if (!isRecord(value) || typeof value.type !== 'string') {
        invalidLines += 1;
        continue;
      }
      if (value.type === 'session') {
        continue;
      }
      if (
        !isNonNegativeSafeInteger(value.time) ||
        value.time < window.start ||
        value.time >= window.end
      ) {
        continue;
      }

      const usage = usageOfEvent({ type: value.type, data: value.data });
      if (usage.kind === 'missing') {
        usageMissing += 1;
      } else if (usage.kind === 'tokens') {
        tokens += usage.tokens;
        countedKeys.add(eventKey(sessionId, value));
      }
    }
  }

  if (usageMissing > 0) {
    logger?.warn(`budget_usage_missing count=${usageMissing}`);
  }
  if (invalidLines > 0) {
    logger?.warn(`budget_log_invalid_lines count=${invalidLines}`);
  }
  if (unreadableFiles > 0) {
    logger?.warn(`budget_log_unreadable count=${unreadableFiles}`);
  }

  return { tokens, usageMissing, invalidLines, unreadableFiles, countedKeys };
}

/** Parse the budget stop out of a run's events, if a hook cancelled any turn. */
export function budgetStop(
  events: readonly SessionEventLike[],
): { readonly budget: BudgetKind; readonly reason: string } | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== 'turn/end') {
      continue;
    }
    const stop = stopFromTurnEnd(event);
    if (stop !== null) {
      return stop;
    }
  }
  return null;
}

function stopFromTurnEnd(
  event: SessionEventLike,
): { readonly budget: BudgetKind; readonly reason: string } | null {
  if (!isRecord(event.data)) {
    return null;
  }
  const reason = event.data.reason;
  if (!isRecord(reason) || reason.kind !== 'aborted' || !isRecord(reason.reason)) {
    return null;
  }
  const cause = reason.reason;
  if (cause.kind !== 'hook' || typeof cause.reason !== 'string') {
    return null;
  }
  switch (cause.reason) {
    case 'budget:steps':
      return { budget: 'steps', reason: cause.reason };
    case 'budget:time':
      return { budget: 'time', reason: cause.reason };
    case 'budget:tokens':
      return { budget: 'tokens', reason: cause.reason };
    default:
      return null;
  }
}

/**
 * Effective limits for one run: base + extra, rejected (not clamped) when the
 * sum would cross a hard cap. Minutes are converted here; the wire carries
 * minutes, not milliseconds.
 */
export function resolveLimits(
  extra: ExtraBudget | undefined,
  base: BudgetLimits = DEFAULT_BUDGET_LIMITS,
): BudgetLimits {
  if (extra === undefined) {
    return base;
  }
  if (extra.steps === undefined && extra.minutes === undefined && extra.tokens === undefined) {
    return base;
  }
  const steps = extra.steps ?? 0;
  const minutes = extra.minutes ?? 0;
  const tokens = extra.tokens ?? 0;
  if (extra.steps !== undefined) {
    assertExtra('steps', steps);
  }
  if (extra.minutes !== undefined) {
    assertExtra('minutes', minutes);
  }
  if (extra.tokens !== undefined) {
    assertExtra('tokens', tokens);
  }

  const limits: BudgetLimits = {
    maxSteps: base.maxSteps + steps,
    maxTurnMs: base.maxTurnMs + minutes * 60_000,
    dailyLimitTokens: base.dailyLimitTokens + tokens,
  };
  if (
    limits.maxSteps > BUDGET_HARD_CAPS.maxSteps ||
    limits.maxTurnMs > BUDGET_HARD_CAPS.maxTurnMs ||
    limits.dailyLimitTokens > BUDGET_HARD_CAPS.dailyLimitTokens
  ) {
    throw new BudgetExtraError('extra budget exceeds the hard cap');
  }
  return limits;
}

export function buildBudgetDirective(input: {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly now: number;
  readonly dailyUsedTokens: number;
  readonly limits: BudgetLimits;
}): BudgetDirective {
  assertSafeSessionId(input.sessionId);
  if (input.turnId !== undefined) {
    assertSafeTurnId(input.turnId);
  }
  assertLimits(input.limits);
  if (!isNonNegativeSafeInteger(input.dailyUsedTokens)) {
    throw new Error(`budget: dailyUsedTokens must be a non-negative safe integer`);
  }

  return {
    version: DIRECTIVE_VERSION,
    sessionId: input.sessionId,
    ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
    issuedAt: input.now,
    expiresAt: input.now + input.limits.maxTurnMs + DIRECTIVE_GRACE_MS,
    maxSteps: input.limits.maxSteps,
    maxTurnMs: input.limits.maxTurnMs,
    dailyUsedTokens: input.dailyUsedTokens,
    dailyLimitTokens: input.limits.dailyLimitTokens,
    dailyResetAt: nextMidnight(input.now),
  };
}

/** Write via a same-directory temp file so the plugin never reads a partial JSON. */
export function writeBudgetDirective(directivesDir: string, directive: BudgetDirective): string {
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

export function removeBudgetDirective(directivesDir: string, sessionId: string): void {
  assertSafeSessionId(sessionId);
  rmSync(path.join(directivesDir, `${sessionId}.json`), { force: true });
}

/** Billed total for one attempt; cache buckets are disjoint from uncached input. */
export function billedTokens(usage: TokenUsage): number {
  return (
    usage.totalTokens ??
    usage.inputTokens +
      usage.outputTokens +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0)
  );
}

/** Local-midnight timestamp for the day after `now`; `setHours(24)` handles DST. */
export function nextMidnight(now: number): number {
  const date = new Date(now);
  date.setHours(24, 0, 0, 0);
  return date.getTime();
}

function dayWindow(now: number): DayWindow {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return { start: start.getTime(), end: nextMidnight(now) };
}

function usageOfEvent(event: { readonly type: string; readonly data?: unknown }): EventUsage {
  switch (event.type) {
    case 'assistant/message':
    case 'compaction/summary':
    case 'assistant/attempt': {
      const usage = tokenUsageOfEvent(event);
      return usage === null ? { kind: 'missing' } : { kind: 'tokens', tokens: billedTokens(usage) };
    }
    default:
      return { kind: 'ignored' };
  }
}

/** Usage carried by one billed event, or null when the event has none. */
export function tokenUsageOfEvent(event: {
  readonly type: string;
  readonly data?: unknown;
}): TokenUsage | null {
  switch (event.type) {
    case 'assistant/message':
    case 'compaction/summary': {
      const data = isRecord(event.data) ? event.data : undefined;
      return isTokenUsage(data?.usage) ? data.usage : null;
    }
    case 'assistant/attempt': {
      const data = isRecord(event.data) ? event.data : undefined;
      const usage = lastUsageChunk(data?.stream);
      return isTokenUsage(usage) ? usage : null;
    }
    default:
      return null;
  }
}

function lastUsageChunk(stream: unknown): unknown {
  if (!Array.isArray(stream)) {
    return undefined;
  }
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index];
    if (!isRecord(record)) {
      continue;
    }
    const chunk = record.chunk;
    if (isRecord(chunk) && chunk.type === 'usage') {
      return chunk.usage;
    }
  }
  return undefined;
}

function isTokenUsage(value: unknown): value is TokenUsage {
  if (!isRecord(value)) {
    return false;
  }
  if (
    !isNonNegativeSafeInteger(value.inputTokens) ||
    !isNonNegativeSafeInteger(value.outputTokens)
  ) {
    return false;
  }
  for (const key of ['totalTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
    if (value[key] !== undefined && !isNonNegativeSafeInteger(value[key])) {
      return false;
    }
  }
  return true;
}

function* sessionLogFiles(root: string): Generator<string> {
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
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

function eventKey(
  sessionId: string,
  event: { readonly seq?: unknown; readonly time?: unknown },
): string {
  const seq = typeof event.seq === 'number' ? event.seq : undefined;
  const time = typeof event.time === 'number' ? event.time : undefined;
  return `${sessionId}:${seq ?? time ?? 'unknown'}`;
}

function assertSafeSessionId(sessionId: string): void {
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(sessionId) || sessionId === '.' || sessionId === '..') {
    throw new Error(`budget: unsafe session id`);
  }
}

function assertSafeTurnId(turnId: string): void {
  if (!/^[A-Za-z0-9._:-]{1,200}$/.test(turnId)) {
    throw new Error(`budget: unsafe turn id`);
  }
}

function assertExtra(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new BudgetExtraError(`extra ${name} must be a positive integer`);
  }
}

function assertLimits(limits: BudgetLimits): void {
  for (const [name, value, hardCap] of [
    ['maxSteps', limits.maxSteps, BUDGET_HARD_CAPS.maxSteps],
    ['maxTurnMs', limits.maxTurnMs, BUDGET_HARD_CAPS.maxTurnMs],
    ['dailyLimitTokens', limits.dailyLimitTokens, BUDGET_HARD_CAPS.dailyLimitTokens],
  ] as const) {
    if (!isNonNegativeSafeInteger(value) || value < 1 || value > hardCap) {
      throw new Error(`budget: ${name} is outside the hard cap`);
    }
  }
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
