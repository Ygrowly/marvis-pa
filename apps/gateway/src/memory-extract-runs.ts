import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type ExtractRunStatus = 'running' | 'completed' | 'failed' | 'skipped';

export interface ExtractRunStart {
  readonly sessionId: string;
  readonly fromEventId: string;
  readonly toEventId: string;
  readonly trigger: 'session_end' | 'manual' | 'catch_up';
  readonly model?: string | null;
}

export interface ExtractRunCounts {
  readonly candidatesCreated: number;
  readonly candidatesMerged: number;
  readonly conflictsProposed: number;
  readonly skippedCount: number;
}

export interface ExtractRunFinish {
  readonly costUsd?: number | null;
  readonly skippedReasons?: readonly string[];
}

export interface ExtractRunRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly fromEventId: string;
  readonly toEventId: string;
  readonly trigger: ExtractRunStart['trigger'];
  readonly status: ExtractRunStatus;
  readonly counts: ExtractRunCounts;
  readonly model: string | null;
  readonly costUsd: number | null;
  readonly error: string | null;
  readonly skipReason: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface ExtractRunListOptions {
  readonly sessionId?: string;
  readonly status?: ExtractRunStatus;
  readonly limit?: number;
}

export class ExtractRunStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtractRunStateError';
  }
}

const MAX_LIST_LIMIT = 200;
const MAX_REASON_LENGTH = 100;
const MAX_SKIPPED_REASONS = 20;

interface ExtractRunRow {
  id: string;
  session_id: string;
  from_event_id: string;
  to_event_id: string;
  trigger: string;
  status: string;
  candidates_created: number;
  candidates_merged: number;
  conflicts_proposed: number;
  skipped_count: number;
  skipped_reasons_json: string | null;
  model: string | null;
  cost_usd: number | null;
  error: string | null;
  skip_reason: string | null;
  started_at: string;
  finished_at: string | null;
}

/** Run-ledger for memory extraction; the module doc owns the columns. */
export class SqliteExtractRunRepository {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(db: DatabaseSync, options: { now?: () => number } = {}) {
    this.db = db;
    this.now = options.now ?? Date.now;
  }

  async start(input: ExtractRunStart): Promise<ExtractRunRecord> {
    const id = `mex-${randomUUID()}`;
    const startedAt = new Date(this.now()).toISOString();
    this.db
      .prepare(
        `
          INSERT INTO memory_extract_runs
            (id, session_id, from_event_id, to_event_id, trigger, status, model, started_at)
          VALUES (?, ?, ?, ?, ?, 'running', ?, ?)
        `,
      )
      .run(
        id,
        input.sessionId,
        input.fromEventId,
        input.toEventId,
        input.trigger,
        input.model ?? null,
        startedAt,
      );
    return this.requireRun(id);
  }

  async complete(
    id: string,
    counts: ExtractRunCounts,
    options: ExtractRunFinish = {},
  ): Promise<ExtractRunRecord> {
    const finishedAt = new Date(this.now()).toISOString();
    const result = this.db
      .prepare(
        `
          UPDATE memory_extract_runs
          SET status = 'completed',
              candidates_created = ?,
              candidates_merged = ?,
              conflicts_proposed = ?,
              skipped_count = ?,
              skipped_reasons_json = ?,
              cost_usd = ?,
              finished_at = ?
          WHERE id = ? AND status = 'running'
        `,
      )
      .run(
        counts.candidatesCreated,
        counts.candidatesMerged,
        counts.conflictsProposed,
        counts.skippedCount,
        skippedReasonsJson(options.skippedReasons),
        options.costUsd ?? null,
        finishedAt,
        id,
      );
    if (Number(result.changes) === 0) {
      throw new ExtractRunStateError(`run ${id} is not running`);
    }
    return this.requireRun(id);
  }

  async fail(id: string, error: string): Promise<ExtractRunRecord> {
    return this.finish(id, 'failed', { error: sanitizeReason(error) });
  }

  async skip(id: string, reason: string): Promise<ExtractRunRecord> {
    return this.finish(id, 'skipped', { skipReason: sanitizeReason(reason) });
  }

  async get(id: string): Promise<ExtractRunRecord | null> {
    const row = this.db
      .prepare('SELECT * FROM memory_extract_runs WHERE id = ?')
      .get(id) as unknown as ExtractRunRow | undefined;
    return row ? mapRow(row) : null;
  }

  async list(options: ExtractRunListOptions = {}): Promise<ExtractRunRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), MAX_LIST_LIMIT);
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (options.sessionId !== undefined) {
      conditions.push('session_id = ?');
      params.push(options.sessionId);
    }
    if (options.status !== undefined) {
      conditions.push('status = ?');
      params.push(options.status);
    }
    const where = conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`;
    params.push(limit);
    const rows = this.db
      .prepare(
        `
          SELECT * FROM memory_extract_runs
          ${where}
          ORDER BY started_at DESC
          LIMIT ?
        `,
      )
      .all(...params) as unknown as ExtractRunRow[];
    return rows.map(mapRow);
  }

  /**
   * Catch-up resumes after the run that covers the most events, not the most
   * recently finished one: a manual backfill of an old range must not make the
   * next catch-up re-extract a newer, already-covered range.
   */
  async lastCompleted(sessionId: string): Promise<ExtractRunRecord | null> {
    const row = this.db
      .prepare(
        `
          SELECT * FROM memory_extract_runs
          WHERE session_id = ? AND status = 'completed'
          ORDER BY CAST(substr(to_event_id, length(session_id) + 2) AS INTEGER) DESC,
                   finished_at DESC
          LIMIT 1
        `,
      )
      .get(sessionId) as unknown as ExtractRunRow | undefined;
    return row ? mapRow(row) : null;
  }

  private finish(
    id: string,
    status: 'failed' | 'skipped',
    values: { error?: string; skipReason?: string },
  ): ExtractRunRecord {
    const finishedAt = new Date(this.now()).toISOString();
    const result = this.db
      .prepare(
        `
          UPDATE memory_extract_runs
          SET status = ?, error = ?, skip_reason = ?, finished_at = ?
          WHERE id = ? AND status = 'running'
        `,
      )
      .run(status, values.error ?? null, values.skipReason ?? null, finishedAt, id);
    if (Number(result.changes) === 0) {
      throw new ExtractRunStateError(`run ${id} is not running`);
    }
    return this.requireRun(id);
  }

  private requireRun(id: string): ExtractRunRecord {
    const row = this.db
      .prepare('SELECT * FROM memory_extract_runs WHERE id = ?')
      .get(id) as unknown as ExtractRunRow | undefined;
    if (row === undefined) {
      throw new ExtractRunStateError(`run ${id} not found`);
    }
    return mapRow(row);
  }
}

function skippedReasonsJson(reasons: readonly string[] | undefined): string | null {
  if (reasons === undefined || reasons.length === 0) {
    return null;
  }
  return JSON.stringify(reasons.slice(0, MAX_SKIPPED_REASONS).map(sanitizeReason));
}

function sanitizeReason(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_LENGTH);
}

function mapRow(row: ExtractRunRow): ExtractRunRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    fromEventId: row.from_event_id,
    toEventId: row.to_event_id,
    trigger: row.trigger as ExtractRunStart['trigger'],
    status: row.status as ExtractRunStatus,
    counts: {
      candidatesCreated: Number(row.candidates_created),
      candidatesMerged: Number(row.candidates_merged),
      conflictsProposed: Number(row.conflicts_proposed),
      skippedCount: Number(row.skipped_count),
    },
    model: row.model,
    costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
    error: row.error,
    skipReason: row.skip_reason,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}
