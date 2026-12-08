import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  type FeedbackType,
  isFeedbackType,
  isProactiveCategory,
  isV1Channel,
  PROACTIVE_CATEGORIES,
  type ProactiveCategory,
  type ProactiveChannel,
  type ProactivePriority,
  type ProactiveSensitivity,
  type PushStatus,
  parseClock,
  type SkipReason,
  V1_CHANNELS,
} from './proactive-timing.js';

const MAX_SUMMARY_CHARS = 500;
const MAX_KEY_CHARS = 500;
const MAX_NOTE_CHARS = 500;

export class ProactiveValidationError extends Error {}
export class ProactiveNotFoundError extends Error {}
export class ProactiveStateError extends Error {}

export interface PushAuthorizationRecord {
  readonly id: string;
  readonly channel: ProactiveChannel;
  readonly category: ProactiveCategory;
  readonly windowStart: string | null;
  readonly windowEnd: string | null;
  readonly daysOfWeek: number[] | null;
  readonly status: 'active' | 'paused' | 'revoked';
  readonly pausedUntil: string | null;
  readonly grantedAt: string;
  readonly expiresAt: string | null;
  readonly note: string | null;
}

export interface PushRecord {
  readonly id: string;
  readonly category: ProactiveCategory;
  readonly triggerId: string | null;
  readonly contentRef: string | null;
  readonly summary: string | null;
  readonly dedupeKey: string;
  readonly channel: ProactiveChannel;
  readonly priority: ProactivePriority;
  readonly sensitivity: ProactiveSensitivity;
  readonly confirmedAt: string | null;
  readonly scheduledAt: string;
  readonly queuedAt: string | null;
  readonly deliveredAt: string | null;
  readonly readAt: string | null;
  readonly answeredAt: string | null;
  readonly staleAfter: string;
  readonly status: PushStatus;
  readonly skipReason: SkipReason | null;
  readonly feedbackType: FeedbackType | null;
  readonly feedbackNote: string | null;
  readonly createdAt: string;
}

export interface AuthorizeInput {
  readonly channel: ProactiveChannel;
  readonly category: ProactiveCategory;
  readonly windowStart?: string | null;
  readonly windowEnd?: string | null;
  readonly daysOfWeek?: readonly number[] | null;
  readonly expiresAt?: string | null;
  readonly note?: string | null;
}

export interface PauseInput {
  readonly category?: ProactiveCategory;
  readonly channel?: ProactiveChannel;
  readonly until?: string | null;
}

export interface EnqueueInput {
  readonly category: ProactiveCategory;
  readonly triggerId?: string | null;
  readonly contentRef?: string | null;
  readonly summary?: string | null;
  readonly dedupeKey: string;
  readonly channel: ProactiveChannel;
  readonly priority?: ProactivePriority;
  readonly sensitivity?: ProactiveSensitivity;
  readonly confirmedAt?: string | null;
  readonly scheduledAt: string;
  readonly staleAfter: string;
}

export interface EnqueueResult {
  readonly queued: boolean;
  readonly record: PushRecord;
}

export interface RecordSkipInput {
  readonly category: ProactiveCategory;
  readonly triggerId: string;
  readonly dedupeKey: string;
  readonly channel: ProactiveChannel;
  readonly priority?: ProactivePriority;
  readonly scheduledAt: string;
  readonly staleAfter: string;
  readonly skipReason: SkipReason;
}

export interface PushStats {
  readonly byStatus: Readonly<Record<string, number>>;
  readonly byCategory: Readonly<Record<string, number>>;
  readonly feedback: Readonly<Record<string, number>>;
  readonly total: number;
}

export interface ProactiveStoreOptions {
  readonly now?: () => number;
}

interface AuthorizationRow {
  readonly id: string;
  readonly channel: string;
  readonly category: string;
  readonly window_start: string | null;
  readonly window_end: string | null;
  readonly days_of_week: string | null;
  readonly status: string;
  readonly paused_until: string | null;
  readonly granted_at: string;
  readonly expires_at: string | null;
  readonly note: string | null;
}

interface PushRow {
  readonly id: string;
  readonly category: string;
  readonly trigger_id: string | null;
  readonly content_ref: string | null;
  readonly summary: string | null;
  readonly dedupe_key: string;
  readonly channel: string;
  readonly priority: string;
  readonly sensitivity: string;
  readonly confirmed_at: string | null;
  readonly scheduled_at: string;
  readonly queued_at: string | null;
  readonly delivered_at: string | null;
  readonly read_at: string | null;
  readonly answered_at: string | null;
  readonly stale_after: string;
  readonly status: string;
  readonly skip_reason: string | null;
  readonly feedback_type: string | null;
  readonly feedback_note: string | null;
  readonly created_at: string;
}

/**
 * SQLite persistence for the proactive scheduler. The gateway is the only
 * writer. The scheduler decides *whether* to queue; this class only enforces
 * the stored constraints and the push status machine.
 */
export class SqliteProactiveRepository {
  private readonly now: () => number;

  constructor(
    private readonly db: DatabaseSync,
    options: ProactiveStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  /** Idempotent default authorizations for the two v1 pull channels. */
  seedDefaultAuthorizations(): number {
    const nowIso = this.timestamp();
    let created = 0;
    this.transaction(() => {
      const insert = this.db.prepare(
        `
          INSERT OR IGNORE INTO push_authorizations
            (id, channel, category, window_start, window_end, days_of_week,
             status, paused_until, granted_at, expires_at, note)
          VALUES (?, ?, ?, NULL, NULL, NULL, 'active', NULL, ?, NULL, 'v1 default')
        `,
      );
      for (const channel of V1_CHANNELS) {
        for (const category of PROACTIVE_CATEGORIES) {
          const result = insert.run(`auth-${randomUUID()}`, channel, category, nowIso);
          created += Number(result.changes);
        }
      }
    });
    return created;
  }

  listAuthorizations(): PushAuthorizationRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM push_authorizations ORDER BY channel, category')
      .all() as unknown as AuthorizationRow[];
    return rows.map(toAuthorization);
  }

  authorize(input: AuthorizeInput): PushAuthorizationRecord {
    if (!isV1Channel(input.channel)) {
      throw new ProactiveValidationError(`unsupported channel: ${String(input.channel)}`);
    }
    if (!isProactiveCategory(input.category)) {
      throw new ProactiveValidationError(`unknown category: ${String(input.category)}`);
    }
    const windowStart = normalizeClock(input.windowStart, 'window_start');
    const windowEnd = normalizeClock(input.windowEnd, 'window_end');
    if ((windowStart === null) !== (windowEnd === null)) {
      throw new ProactiveValidationError('window_start and window_end must be set together');
    }
    const daysOfWeek = normalizeDaysOfWeek(input.daysOfWeek);
    const expiresAt = normalizeTimestamp(input.expiresAt, 'expires_at');
    const note = normalizeOptionalText(input.note, 'note', MAX_NOTE_CHARS);
    const grantedAt = this.timestamp();

    this.db
      .prepare(
        `
          INSERT INTO push_authorizations
            (id, channel, category, window_start, window_end, days_of_week,
             status, paused_until, granted_at, expires_at, note)
          VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?)
          ON CONFLICT(channel, category) DO UPDATE SET
            window_start = excluded.window_start,
            window_end = excluded.window_end,
            days_of_week = excluded.days_of_week,
            status = 'active',
            paused_until = NULL,
            granted_at = excluded.granted_at,
            expires_at = excluded.expires_at,
            note = excluded.note
        `,
      )
      .run(
        `auth-${randomUUID()}`,
        input.channel,
        input.category,
        windowStart,
        windowEnd,
        daysOfWeek === null ? null : JSON.stringify(daysOfWeek),
        grantedAt,
        expiresAt,
        note,
      );
    const row = this.db
      .prepare('SELECT * FROM push_authorizations WHERE channel = ? AND category = ?')
      .get(input.channel, input.category) as unknown as AuthorizationRow;
    return toAuthorization(row);
  }

  revoke(id: string): void {
    const result = this.db
      .prepare("UPDATE push_authorizations SET status = 'revoked' WHERE id = ?")
      .run(id);
    if (Number(result.changes) === 0) {
      throw new ProactiveNotFoundError(`authorization not found: ${id}`);
    }
  }

  pause(input: PauseInput): number {
    const until = normalizeTimestamp(input.until, 'until');
    const { where, params } = authorizationFilter(input);
    const result = this.db
      .prepare(
        `UPDATE push_authorizations
         SET status = 'paused', paused_until = ?
         WHERE status IN ('active', 'paused')${where}`,
      )
      .run(until, ...params);
    return Number(result.changes);
  }

  resume(input: PauseInput): number {
    const { where, params } = authorizationFilter(input);
    const result = this.db
      .prepare(
        `UPDATE push_authorizations
         SET status = 'active', paused_until = NULL
         WHERE status = 'paused'${where}`,
      )
      .run(...params);
    return Number(result.changes);
  }

  enqueue(input: EnqueueInput): EnqueueResult {
    if (!isProactiveCategory(input.category)) {
      throw new ProactiveValidationError(`unknown category: ${String(input.category)}`);
    }
    if (input.dedupeKey.length === 0 || input.dedupeKey.length > MAX_KEY_CHARS) {
      throw new ProactiveValidationError('dedupe_key must be 1..500 chars');
    }
    const summary = normalizeOptionalText(input.summary, 'summary', MAX_SUMMARY_CHARS);
    const contentRef = normalizeOptionalText(input.contentRef, 'content_ref', MAX_KEY_CHARS);
    const triggerId = normalizeOptionalText(input.triggerId, 'trigger_id', MAX_KEY_CHARS);
    const scheduledAt = requireTimestamp(input.scheduledAt, 'scheduled_at');
    const staleAfter = requireTimestamp(input.staleAfter, 'stale_after');
    const confirmedAt = normalizeTimestamp(input.confirmedAt, 'confirmed_at');
    const priority = input.priority ?? 'normal';
    const sensitivity = input.sensitivity ?? 'normal';
    if (priority !== 'high' && priority !== 'normal' && priority !== 'low') {
      throw new ProactiveValidationError(`invalid priority: ${String(priority)}`);
    }
    if (sensitivity !== 'normal' && sensitivity !== 'sensitive') {
      throw new ProactiveValidationError(`invalid sensitivity: ${String(sensitivity)}`);
    }
    const channel = input.channel;
    if (!(V1_CHANNELS as readonly string[]).includes(channel)) {
      throw new ProactiveValidationError(`unsupported v1 channel: ${String(channel)}`);
    }
    const nowIso = this.timestamp();

    const insert = this.db
      .prepare(
        `
          INSERT OR IGNORE INTO push_log
            (id, category, trigger_id, content_ref, summary, dedupe_key, channel,
             priority, sensitivity, confirmed_at, scheduled_at, queued_at,
             stale_after, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)
        `,
      )
      .run(
        `push-${randomUUID()}`,
        input.category,
        triggerId,
        contentRef,
        summary,
        input.dedupeKey,
        channel,
        priority,
        sensitivity,
        confirmedAt,
        scheduledAt,
        nowIso,
        staleAfter,
        nowIso,
      );
    const record = this.getByDedupeKey(input.dedupeKey);
    return { queued: Number(insert.changes) > 0, record };
  }

  hasOccurrence(triggerId: string, scheduledAt: string): boolean {
    const row = this.db
      .prepare(
        'SELECT 1 AS present FROM push_log WHERE trigger_id = ? AND scheduled_at = ? LIMIT 1',
      )
      .get(triggerId, scheduledAt) as { present?: number } | undefined;
    return row?.present === 1;
  }

  /** Persist a skipped occurrence so the trigger is not re-evaluated every tick. */
  recordSkip(input: RecordSkipInput): boolean {
    if (!isProactiveCategory(input.category)) {
      throw new ProactiveValidationError(`unknown category: ${String(input.category)}`);
    }
    if (!(V1_CHANNELS as readonly string[]).includes(input.channel)) {
      throw new ProactiveValidationError(`unsupported v1 channel: ${String(input.channel)}`);
    }
    const nowIso = this.timestamp();
    const result = this.db
      .prepare(
        `
          INSERT OR IGNORE INTO push_log
            (id, category, trigger_id, content_ref, summary, dedupe_key, channel,
             priority, sensitivity, confirmed_at, scheduled_at, queued_at,
             stale_after, status, skip_reason, created_at)
          VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, 'normal', NULL, ?, NULL, ?,
                  'skipped', ?, ?)
        `,
      )
      .run(
        `push-${randomUUID()}`,
        input.category,
        input.triggerId,
        input.dedupeKey,
        input.channel,
        input.priority ?? 'normal',
        input.scheduledAt,
        input.staleAfter,
        input.skipReason,
        nowIso,
      );
    return Number(result.changes) > 0;
  }

  /** A queued message past its window is recorded as skipped, never delivered. */
  expireStale(nowIso: string): number {
    const result = this.db
      .prepare(
        `UPDATE push_log
         SET status = 'skipped', skip_reason = 'stale'
         WHERE status = 'queued' AND stale_after <= ?`,
      )
      .run(nowIso);
    return Number(result.changes);
  }

  /** A pause with an elapsed `paused_until` falls back to active. */
  expirePauses(nowIso: string): number {
    const result = this.db
      .prepare(
        `UPDATE push_authorizations
         SET status = 'active', paused_until = NULL
         WHERE status = 'paused' AND paused_until IS NOT NULL AND paused_until <= ?`,
      )
      .run(nowIso);
    return Number(result.changes);
  }

  /**
   * Pull delivery: rows returned here become `delivered`. Sensitive rows stay
   * hidden until an explicit confirmation exists; paused categories stay
   * hidden until the authorization resumes (unexpired rows survive).
   */
  inbox(
    now: number,
    limit: number,
    pausedCategoryList: readonly ProactiveCategory[] = [],
  ): PushRecord[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new ProactiveValidationError('limit must be 1..200');
    }
    const nowIso = new Date(now).toISOString();
    const pausedFilter =
      pausedCategoryList.length === 0
        ? ''
        : `AND category NOT IN (${pausedCategoryList.map(() => '?').join(', ')})`;
    const ids = this.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT id FROM push_log
           WHERE channel IN ('cli', 'web')
             AND status IN ('queued', 'delivered')
             AND (sensitivity = 'normal' OR confirmed_at IS NOT NULL)
             ${pausedFilter}
             AND (status = 'delivered' OR stale_after > ?)
           ORDER BY scheduled_at DESC
           LIMIT ?`,
        )
        .all(...pausedCategoryList, nowIso, limit) as unknown as Array<{ id: string }>;
      const mark = this.db.prepare(
        `UPDATE push_log
         SET status = 'delivered', delivered_at = COALESCE(delivered_at, ?)
         WHERE id = ? AND status = 'queued'`,
      );
      for (const row of rows) {
        mark.run(nowIso, row.id);
      }
      return rows.map((row) => row.id);
    });
    if (ids.length === 0) {
      return [];
    }
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.db
      .prepare(`SELECT * FROM push_log WHERE id IN (${placeholders})`)
      .all(...ids) as unknown as PushRow[];
    return rows.map(toPush).sort((a, b) => b.scheduledAt.localeCompare(a.scheduledAt));
  }

  countPendingConfirmation(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM push_log
         WHERE status IN ('queued', 'delivered')
           AND sensitivity = 'sensitive' AND confirmed_at IS NULL`,
      )
      .get() as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** Ids only: the summary is deliberately withheld until confirmation. */
  listPendingConfirmation(): Array<{
    id: string;
    category: ProactiveCategory;
    triggerId: string | null;
    scheduledAt: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, category, trigger_id, scheduled_at FROM push_log
         WHERE status IN ('queued', 'delivered')
           AND sensitivity = 'sensitive' AND confirmed_at IS NULL
         ORDER BY scheduled_at DESC`,
      )
      .all() as unknown as Array<{
      id: string;
      category: string;
      trigger_id: string | null;
      scheduled_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      category: row.category as ProactiveCategory,
      triggerId: row.trigger_id,
      scheduledAt: row.scheduled_at,
    }));
  }

  getPush(id: string): PushRecord {
    const row = this.db.prepare('SELECT * FROM push_log WHERE id = ?').get(id) as
      | PushRow
      | undefined;
    if (row === undefined) {
      throw new ProactiveNotFoundError(`push not found: ${id}`);
    }
    return toPush(row);
  }

  markRead(id: string, now: number): PushRecord {
    const current = this.getPush(id);
    if (current.status === 'skipped' || current.status === 'failed') {
      throw new ProactiveStateError(`push ${id} is ${current.status}`);
    }
    requireConfirmed(current);
    if (current.status === 'read' || current.status === 'answered') {
      return current;
    }
    const nowIso = new Date(now).toISOString();
    this.db
      .prepare(
        `UPDATE push_log
         SET status = 'read',
             delivered_at = COALESCE(delivered_at, ?),
             read_at = COALESCE(read_at, ?)
         WHERE id = ?`,
      )
      .run(nowIso, nowIso, id);
    return this.getPush(id);
  }

  markAnswered(id: string, now: number): PushRecord {
    const current = this.getPush(id);
    if (current.status === 'skipped' || current.status === 'failed') {
      throw new ProactiveStateError(`push ${id} is ${current.status}`);
    }
    requireConfirmed(current);
    if (current.status === 'answered') {
      return current;
    }
    const nowIso = new Date(now).toISOString();
    this.db
      .prepare(
        `UPDATE push_log
         SET status = 'answered',
             delivered_at = COALESCE(delivered_at, ?),
             read_at = COALESCE(read_at, ?),
             answered_at = COALESCE(answered_at, ?)
         WHERE id = ?`,
      )
      .run(nowIso, nowIso, nowIso, id);
    return this.getPush(id);
  }

  confirm(id: string, now: number): PushRecord {
    const current = this.getPush(id);
    if (current.status === 'skipped' || current.status === 'failed') {
      throw new ProactiveStateError(`push ${id} is ${current.status}`);
    }
    this.db
      .prepare('UPDATE push_log SET confirmed_at = COALESCE(confirmed_at, ?) WHERE id = ?')
      .run(new Date(now).toISOString(), id);
    return this.getPush(id);
  }

  badcase(id: string, type: FeedbackType, note?: string | null): PushRecord {
    if (!isFeedbackType(type)) {
      throw new ProactiveValidationError(`unknown feedback type: ${String(type)}`);
    }
    const current = this.getPush(id);
    if (current.status === 'skipped' || current.status === 'failed') {
      throw new ProactiveStateError(`push ${id} is ${current.status}`);
    }
    requireConfirmed(current);
    const normalizedNote = normalizeOptionalText(note, 'feedback_note', MAX_NOTE_CHARS);
    this.db
      .prepare('UPDATE push_log SET feedback_type = ?, feedback_note = ? WHERE id = ?')
      .run(type, normalizedNote, id);
    return this.getPush(id);
  }

  stats(fromIso: string, toIso: string): PushStats {
    const from = requireTimestamp(fromIso, 'from');
    const to = requireTimestamp(toIso, 'to');
    const byStatus = countRows(
      this.db
        .prepare(
          `SELECT status AS key, COUNT(*) AS n FROM push_log
           WHERE created_at >= ? AND created_at < ? GROUP BY status`,
        )
        .all(from, to) as unknown as Array<{ key: string; n: number }>,
    );
    const byCategory = countRows(
      this.db
        .prepare(
          `SELECT category AS key, COUNT(*) AS n FROM push_log
           WHERE created_at >= ? AND created_at < ? GROUP BY category`,
        )
        .all(from, to) as unknown as Array<{ key: string; n: number }>,
    );
    const feedback = countRows(
      this.db
        .prepare(
          `SELECT feedback_type AS key, COUNT(*) AS n FROM push_log
           WHERE created_at >= ? AND created_at < ? AND feedback_type IS NOT NULL
           GROUP BY feedback_type`,
        )
        .all(from, to) as unknown as Array<{ key: string; n: number }>,
    );
    const total = Object.values(byStatus).reduce((sum, value) => sum + value, 0);
    return { byStatus, byCategory, feedback, total };
  }

  /** Non-skipped messages created in [from, to), used for the daily caps. */
  countActiveForCategories(
    fromIso: string,
    toIso: string,
    categories: readonly ProactiveCategory[],
  ): number {
    if (categories.length === 0) {
      return 0;
    }
    const placeholders = categories.map(() => '?').join(', ');
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM push_log
         WHERE created_at >= ? AND created_at < ?
           AND category IN (${placeholders})
           AND status IN ('queued', 'delivered', 'read', 'answered')`,
      )
      .get(fromIso, toIso, ...categories) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /** Local-day bounds as ISO instants, for frequency queries. */
  static localDayBounds(now: number): { from: string; to: string } {
    const date = new Date(now);
    const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    const end = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
    return { from: start.toISOString(), to: end.toISOString() };
  }

  private getByDedupeKey(key: string): PushRecord {
    const row = this.db.prepare('SELECT * FROM push_log WHERE dedupe_key = ?').get(key) as
      | PushRow
      | undefined;
    if (row === undefined) {
      throw new ProactiveNotFoundError(`push not found for dedupe key: ${key}`);
    }
    return toPush(row);
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

function authorizationFilter(input: PauseInput): { where: string; params: Array<string> } {
  const clauses: string[] = [];
  const params: string[] = [];
  if (input.category !== undefined) {
    if (!isProactiveCategory(input.category)) {
      throw new ProactiveValidationError(`unknown category: ${String(input.category)}`);
    }
    clauses.push(' AND category = ?');
    params.push(input.category);
  }
  if (input.channel !== undefined) {
    if (!(V1_CHANNELS as readonly string[]).includes(input.channel)) {
      throw new ProactiveValidationError(`unsupported channel: ${String(input.channel)}`);
    }
    clauses.push(' AND channel = ?');
    params.push(input.channel);
  }
  return { where: clauses.join(''), params };
}

function toAuthorization(row: AuthorizationRow): PushAuthorizationRecord {
  return {
    id: row.id,
    channel: row.channel as ProactiveChannel,
    category: row.category as ProactiveCategory,
    windowStart: row.window_start,
    windowEnd: row.window_end,
    daysOfWeek: parseDaysOfWeek(row.days_of_week),
    status: row.status as PushAuthorizationRecord['status'],
    pausedUntil: row.paused_until,
    grantedAt: row.granted_at,
    expiresAt: row.expires_at,
    note: row.note,
  };
}

function toPush(row: PushRow): PushRecord {
  return {
    id: row.id,
    category: row.category as ProactiveCategory,
    triggerId: row.trigger_id,
    contentRef: row.content_ref,
    summary: row.summary,
    dedupeKey: row.dedupe_key,
    channel: row.channel as ProactiveChannel,
    priority: row.priority as ProactivePriority,
    sensitivity: row.sensitivity as ProactiveSensitivity,
    confirmedAt: row.confirmed_at,
    scheduledAt: row.scheduled_at,
    queuedAt: row.queued_at,
    deliveredAt: row.delivered_at,
    readAt: row.read_at,
    answeredAt: row.answered_at,
    staleAfter: row.stale_after,
    status: row.status as PushStatus,
    skipReason: row.skip_reason as SkipReason | null,
    feedbackType: row.feedback_type as FeedbackType | null,
    feedbackNote: row.feedback_note,
    createdAt: row.created_at,
  };
}

function countRows(rows: Array<{ key: string; n: number }>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const row of rows) {
    result[row.key] = Number(row.n);
  }
  return result;
}

/** Confirmation is the only path that unlocks a sensitive message's content. */
function requireConfirmed(push: PushRecord): void {
  if (push.sensitivity === 'sensitive' && push.confirmedAt === null) {
    throw new ProactiveStateError(`push ${push.id} requires confirmation`);
  }
}

function normalizeClock(value: string | null | undefined, field: string): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (parseClock(value) === null) {
    throw new ProactiveValidationError(`${field} must be HH:MM`);
  }
  return value;
}

function normalizeDaysOfWeek(value: readonly number[] | null | undefined): number[] | null {
  if (value === null || value === undefined) {
    return null;
  }
  const days = [...new Set(value)].sort((a, b) => a - b);
  if (days.length === 0) {
    return null;
  }
  for (const day of days) {
    if (!Number.isSafeInteger(day) || day < 1 || day > 7) {
      throw new ProactiveValidationError('days_of_week must contain integers 1..7');
    }
  }
  return days;
}

function parseDaysOfWeek(value: string | null): number[] | null {
  if (value === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) {
      return null;
    }
    return parsed.filter((item): item is number => typeof item === 'number');
  } catch {
    return null;
  }
}

function normalizeOptionalText(
  value: string | null | undefined,
  field: string,
  max: number,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new ProactiveValidationError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > max) {
    throw new ProactiveValidationError(`${field} must be <= ${max} chars`);
  }
  return trimmed;
}

function normalizeTimestamp(value: string | null | undefined, field: string): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return requireTimestamp(value, field);
}

function requireTimestamp(value: string, field: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new ProactiveValidationError(`${field} must be an ISO timestamp`);
  }
  return value;
}
