import { type PushAuthorizationRecord, SqliteProactiveRepository } from './proactive-store.js';
import {
  dailyLimit,
  isWithinDays,
  isWithinWindow,
  localDateKey,
  mostRecentOccurrence,
  type ProactiveCategory,
  type ProactivePriority,
  type ProactiveSensitivity,
  type ProactiveTriggerDefinition,
  priorityForKind,
  type SkipReason,
  V1_TRIGGERS,
} from './proactive-timing.js';

export interface ProactivePrepareInput {
  readonly trigger: ProactiveTriggerDefinition;
  readonly date: string;
  readonly now: number;
}

/** One message a content module wants the user to see. */
export interface ProactivePayload {
  /** One line; `push_log` never stores the full content. */
  readonly summary: string;
  readonly contentRef?: string | null;
  readonly priority?: ProactivePriority;
  readonly sensitivity?: ProactiveSensitivity;
  /** Distinguishes multiple due objects for one trigger (e.g. an issue id). */
  readonly dedupeSuffix?: string | null;
}

/**
 * Content modules implement this; the scheduler decides when to call them and
 * never writes their state. A trigger without a provider is not scheduled.
 */
export interface ProactiveContentProvider {
  prepare(input: ProactivePrepareInput): Promise<readonly ProactivePayload[]>;
}

export interface ProactiveSchedulerLogger {
  warn(details: Record<string, unknown>, message: string): void;
}

export interface ProactiveSchedulerOptions {
  readonly store: SqliteProactiveRepository;
  readonly providers?: Partial<Record<string, ProactiveContentProvider>>;
  readonly logger?: ProactiveSchedulerLogger;
  readonly now?: () => number;
  readonly tickMs?: number;
}

const ROUTINE_CATEGORIES: readonly ProactiveCategory[] = ['morning_plan', 'evening_review'];
const EXCEPTION_CATEGORIES: readonly ProactiveCategory[] = ['issue_followup', 'mastery_due'];

/**
 * In-process scheduler. It runs in the gateway (the only writer), ticks on a
 * timer, and treats `push_log` rows as the occurrence ledger: a trigger with a
 * row for its `scheduled_at` has already been handled. Failures never block
 * the gateway; the next tick retries until the occurrence is stale.
 */
export class ProactiveScheduler {
  private readonly store: SqliteProactiveRepository;
  private readonly providers: Partial<Record<string, ProactiveContentProvider>>;
  private readonly logger: ProactiveSchedulerLogger | undefined;
  private readonly now: () => number;
  private readonly tickMs: number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(options: ProactiveSchedulerOptions) {
    this.store = options.store;
    this.providers = options.providers ?? {};
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.tickMs = options.tickMs ?? 30_000;
  }

  start(): void {
    if (this.timer !== undefined) {
      return;
    }
    void this.runOnce(this.now());
    this.timer = setInterval(() => void this.runOnce(this.now()), this.tickMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async runOnce(now: number): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      this.store.expireStale(new Date(now).toISOString());
      this.store.expirePauses(new Date(now).toISOString());
      const authorizations = this.store.listAuthorizations();
      for (const trigger of V1_TRIGGERS) {
        const provider = this.providers[trigger.id];
        if (provider === undefined) {
          continue;
        }
        try {
          await this.processTrigger(trigger, provider, authorizations, now);
        } catch (error) {
          // One broken trigger must not stop the others.
          this.logger?.warn(
            { trigger: trigger.id, err: errorMessage(error) },
            'proactive trigger failed',
          );
        }
      }
    } catch (error) {
      this.logger?.warn({ err: errorMessage(error) }, 'proactive tick failed');
    } finally {
      this.running = false;
    }
  }

  private async processTrigger(
    trigger: ProactiveTriggerDefinition,
    provider: ProactiveContentProvider,
    authorizations: readonly PushAuthorizationRecord[],
    now: number,
  ): Promise<void> {
    const occurrence = mostRecentOccurrence(trigger, now);
    if (occurrence === null) {
      return;
    }
    const scheduledAt = new Date(occurrence).toISOString();
    if (this.store.hasOccurrence(trigger.id, scheduledAt)) {
      return;
    }

    const categoryAuth = authorizations.filter(
      (authorization) => authorization.category === trigger.category,
    );
    const channel = pickChannel(categoryAuth, occurrence);
    if (channel === null) {
      this.skip(trigger, occurrence, 'channel_unavailable', categoryAuth);
      return;
    }
    if (occurrence + trigger.staleMs <= now) {
      this.skip(trigger, occurrence, 'stale', categoryAuth);
      return;
    }
    if (this.frequencyExceeded(trigger, occurrence)) {
      this.skip(trigger, occurrence, 'frequency', categoryAuth);
      return;
    }

    let payloads: readonly ProactivePayload[];
    try {
      payloads = await provider.prepare({
        trigger,
        date: localDateKey(occurrence),
        now,
      });
    } catch (error) {
      // No row: the next tick retries until the occurrence is stale.
      this.logger?.warn(
        { trigger: trigger.id, err: errorMessage(error) },
        'proactive provider failed',
      );
      return;
    }
    if (payloads.length === 0) {
      this.skip(trigger, occurrence, 'no_content', categoryAuth);
      return;
    }
    // A slow provider may return after the occurrence went stale.
    if (occurrence + trigger.staleMs <= this.now()) {
      this.skip(trigger, occurrence, 'stale', categoryAuth);
      return;
    }

    const date = localDateKey(occurrence);
    const staleAfter = new Date(occurrence + trigger.staleMs).toISOString();
    const limit = dailyLimit(trigger.kind);
    const capCategories = trigger.kind === 'routine' ? ROUTINE_CATEGORIES : EXCEPTION_CATEGORIES;
    const bounds = SqliteProactiveRepository.localDayBounds(occurrence);
    let remaining =
      limit === null
        ? null
        : Math.max(
            0,
            limit - this.store.countActiveForCategories(bounds.from, bounds.to, capCategories),
          );

    for (const [index, payload] of payloads.entries()) {
      try {
        const summary = normalizeSummary(payload.summary);
        if (summary === null) {
          this.logger?.warn({ trigger: trigger.id, index }, 'proactive payload has no summary');
          continue;
        }
        const dedupeKey = `${trigger.id}:${normalizeSuffix(payload.dedupeSuffix)}:${date}`;
        if (remaining !== null && remaining <= 0) {
          // The cap can be reached mid-batch; keep the occurrence without losing the payload.
          this.store.recordSkip({
            category: trigger.category,
            triggerId: trigger.id,
            dedupeKey,
            channel,
            priority: payload.priority ?? priorityForKind(trigger.kind),
            scheduledAt,
            staleAfter,
            skipReason: 'frequency',
          });
          continue;
        }
        const result = this.store.enqueue({
          category: trigger.category,
          triggerId: trigger.id,
          contentRef: normalizeContentRef(payload.contentRef),
          summary,
          dedupeKey,
          channel,
          priority: payload.priority ?? priorityForKind(trigger.kind),
          sensitivity: payload.sensitivity ?? 'normal',
          scheduledAt,
          staleAfter,
        });
        if (result.queued) {
          if (remaining !== null) {
            remaining -= 1;
          }
        } else {
          this.logger?.warn(
            { trigger: trigger.id, dedupe_key: result.record.dedupeKey },
            'proactive payload already queued',
          );
        }
      } catch (error) {
        // One rejected payload must not abort the rest of the batch.
        this.logger?.warn(
          { trigger: trigger.id, index, err: errorMessage(error) },
          'proactive payload rejected',
        );
      }
    }
  }

  private frequencyExceeded(trigger: ProactiveTriggerDefinition, occurrence: number): boolean {
    const limit = dailyLimit(trigger.kind);
    if (limit === null) {
      return false;
    }
    const categories = trigger.kind === 'routine' ? ROUTINE_CATEGORIES : EXCEPTION_CATEGORIES;
    const bounds = SqliteProactiveRepository.localDayBounds(occurrence);
    return this.store.countActiveForCategories(bounds.from, bounds.to, categories) >= limit;
  }

  private skip(
    trigger: ProactiveTriggerDefinition,
    occurrence: number,
    reason: SkipReason,
    authorizations: readonly PushAuthorizationRecord[],
  ): void {
    const channel = pickChannel(authorizations, occurrence) ?? 'web';
    this.store.recordSkip({
      category: trigger.category,
      triggerId: trigger.id,
      dedupeKey: `${trigger.id}:${localDateKey(occurrence)}`,
      channel,
      priority: priorityForKind(trigger.kind),
      scheduledAt: new Date(occurrence).toISOString(),
      staleAfter: new Date(occurrence + trigger.staleMs).toISOString(),
      skipReason: reason,
    });
  }
}

/**
 * A revoked or expired authorization cannot receive anything, and an active
 * one must cover the occurrence's weekday and time window. Paused
 * authorizations still get the row; the inbox query hides it until resume.
 */
function pickChannel(
  authorizations: readonly PushAuthorizationRecord[],
  now: number,
): 'cli' | 'web' | null {
  const date = new Date(now);
  const usable = authorizations.filter((authorization) => {
    if (authorization.status === 'revoked') {
      return false;
    }
    if (authorization.expiresAt !== null && Date.parse(authorization.expiresAt) <= now) {
      return false;
    }
    if (authorization.status === 'active') {
      if (!isWithinDays(authorization.daysOfWeek, date)) {
        return false;
      }
      if (!isWithinWindow(authorization.windowStart, authorization.windowEnd, date)) {
        return false;
      }
    }
    return true;
  });
  if (usable.length === 0) {
    return null;
  }
  const channelOrder: Array<'web' | 'cli'> = ['web', 'cli'];
  for (const channel of channelOrder) {
    if (usable.some((authorization) => authorization.channel === channel)) {
      return channel;
    }
  }
  return null;
}

/** Category visibility: paused authorizations hide their messages until resume. */
export function pausedCategories(
  authorizations: readonly PushAuthorizationRecord[],
  now: number,
): ProactiveCategory[] {
  const paused = new Set<ProactiveCategory>();
  const active = new Set<ProactiveCategory>();
  for (const authorization of authorizations) {
    const pausedUntil =
      authorization.status === 'paused' &&
      (authorization.pausedUntil === null || Date.parse(authorization.pausedUntil) > now);
    if (pausedUntil) {
      paused.add(authorization.category);
    } else if (authorization.status === 'active') {
      active.add(authorization.category);
    }
  }
  // Only hide a category when every authorization for it is paused; one active
  // adapter is enough to show the message.
  return [...paused].filter((category) => !active.has(category));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const MAX_SUMMARY_CHARS = 500;
const MAX_CONTENT_REF_CHARS = 500;
/** Leaves room for `trigger:date:` inside the 500-char dedupe key. */
const MAX_SUFFIX_CHARS = 400;

function normalizeSummary(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed.slice(0, MAX_SUMMARY_CHARS);
}

function normalizeContentRef(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed.slice(0, MAX_CONTENT_REF_CHARS);
}

function normalizeSuffix(value: unknown): string {
  if (typeof value !== 'string') {
    return '_';
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? '_' : trimmed.slice(0, MAX_SUFFIX_CHARS);
}
