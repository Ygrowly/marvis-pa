import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openGatewayDatabase } from './db.js';
import type { UsageDayRecord } from './usage.js';

export type SessionStatus = 'active' | 'archived';

export interface SessionRecord {
  readonly id: string;
  readonly dshSessionId: string;
  readonly title: string | null;
  readonly status: SessionStatus;
  readonly lastEventAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SessionUpsert {
  readonly dshSessionId: string;
  /** Omitted means "keep the existing title". */
  readonly title?: string;
  readonly createdAt?: string;
  readonly lastEventAt?: string;
}

export interface SessionListOptions {
  readonly status?: SessionStatus;
  readonly limit?: number;
}

/**
 * The gateway's session-index boundary. M1 uses SQLite; a cloud adapter would
 * implement the same async surface so callers do not depend on the driver.
 */
export interface SessionRepository {
  upsertSession(session: SessionUpsert): Promise<void>;
  getSession(id: string): Promise<SessionRecord | null>;
  listSessions(options?: SessionListOptions): Promise<SessionRecord[]>;
  archiveSession(id: string): Promise<boolean>;
  /** Archive active rows whose dsh log was not found during a complete scan. */
  markMissing(seenDshSessionIds: readonly string[]): Promise<number>;
  countSessions(status?: SessionStatus): Promise<number>;
  /** Replace the whole projection: the dsh logs are the source of truth. */
  replaceUsageDaily(days: readonly UsageDayRecord[]): Promise<void>;
  listUsageDaily(fromDay: string): Promise<UsageDayRecord[]>;
  close(): Promise<void>;
}

interface UsageRow {
  day: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number | null;
}

interface SessionRow {
  id: string;
  dsh_session_id: string;
  title: string | null;
  status: string;
  last_event_at: string | null;
  created_at: string;
  updated_at: string;
}

const MAX_LIST_LIMIT = 500;

export function resolveDataDir(): string {
  return process.env.MARVIS_DATA_DIR ?? path.resolve(import.meta.dirname, '../../../data');
}

export function resolveDbPath(): string {
  if (process.env.MARVIS_DB_PATH) {
    return process.env.MARVIS_DB_PATH;
  }
  return path.join(resolveDataDir(), 'marvis.db');
}

export class SqliteSessionRepository implements SessionRepository {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPathOrDb: string | DatabaseSync) {
    // The gateway passes one shared connection to every repository; tests may
    // still ask the session repository to open (and migrate) its own.
    this.db = typeof dbPathOrDb === 'string' ? openGatewayDatabase(dbPathOrDb) : dbPathOrDb;
  }

  async upsertSession(session: SessionUpsert): Promise<void> {
    const now = new Date().toISOString();
    const createdAt = session.createdAt ?? session.lastEventAt ?? now;
    const lastEventAt = session.lastEventAt ?? createdAt;
    const title = session.title?.trim() || null;

    this.db
      .prepare(
        `
          INSERT INTO gateway_sessions
            (id, dsh_session_id, title, status, last_event_at, created_at, updated_at)
          VALUES (?, ?, ?, 'active', ?, ?, ?)
          ON CONFLICT(dsh_session_id) DO UPDATE SET
            title = COALESCE(excluded.title, gateway_sessions.title),
            last_event_at = COALESCE(excluded.last_event_at, gateway_sessions.last_event_at),
            updated_at = excluded.updated_at
        `,
      )
      .run(session.dshSessionId, session.dshSessionId, title, lastEventAt, createdAt, now);
  }

  async getSession(id: string): Promise<SessionRecord | null> {
    const row = this.db
      .prepare(
        `
          SELECT id, dsh_session_id, title, status, last_event_at, created_at, updated_at
          FROM gateway_sessions
          WHERE id = ?
        `,
      )
      .get(id) as unknown as SessionRow | undefined;
    return row ? mapRow(row) : null;
  }

  async listSessions(options: SessionListOptions = {}): Promise<SessionRecord[]> {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), MAX_LIST_LIMIT);
    const rows = (options.status === undefined
      ? this.db
          .prepare(
            `
                SELECT id, dsh_session_id, title, status, last_event_at, created_at, updated_at
                FROM gateway_sessions
                ORDER BY COALESCE(last_event_at, created_at) DESC, created_at DESC
                LIMIT ?
              `,
          )
          .all(limit)
      : this.db
          .prepare(
            `
                SELECT id, dsh_session_id, title, status, last_event_at, created_at, updated_at
                FROM gateway_sessions
                WHERE status = ?
                ORDER BY COALESCE(last_event_at, created_at) DESC, created_at DESC
                LIMIT ?
              `,
          )
          .all(options.status, limit)) as unknown as SessionRow[];
    return rows.map(mapRow);
  }

  async archiveSession(id: string): Promise<boolean> {
    const result = this.db
      .prepare(
        `
          UPDATE gateway_sessions
          SET status = 'archived', updated_at = ?
          WHERE id = ? AND status <> 'archived'
        `,
      )
      .run(new Date().toISOString(), id);
    return Number(result.changes) > 0;
  }

  async markMissing(seenDshSessionIds: readonly string[]): Promise<number> {
    const seen = new Set(seenDshSessionIds);
    const rows = this.db
      .prepare("SELECT dsh_session_id FROM gateway_sessions WHERE status = 'active'")
      .all() as unknown as Array<{ dsh_session_id: string }>;
    const missing = rows.filter((row) => !seen.has(row.dsh_session_id));
    if (missing.length === 0) {
      return 0;
    }

    const now = new Date().toISOString();
    const update = this.db.prepare(
      "UPDATE gateway_sessions SET status = 'archived', updated_at = ? WHERE dsh_session_id = ?",
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of missing) {
        update.run(now, row.dsh_session_id);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return missing.length;
  }

  async countSessions(status?: SessionStatus): Promise<number> {
    const row = (status === undefined
      ? this.db.prepare('SELECT count(*) AS n FROM gateway_sessions').get()
      : this.db
          .prepare('SELECT count(*) AS n FROM gateway_sessions WHERE status = ?')
          .get(status)) as unknown as { n: number | bigint };
    return Number(row.n);
  }

  async replaceUsageDaily(days: readonly UsageDayRecord[]): Promise<void> {
    const updatedAt = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM usage_daily');
      const insert = this.db.prepare(
        `
          INSERT INTO usage_daily
            (day, requests, input_tokens, output_tokens, cost_usd, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `,
      );
      for (const day of days) {
        insert.run(
          day.day,
          day.requests,
          day.inputTokens,
          day.outputTokens,
          day.costUsd,
          updatedAt,
        );
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async listUsageDaily(fromDay: string): Promise<UsageDayRecord[]> {
    const rows = this.db
      .prepare(
        `
          SELECT day, requests, input_tokens, output_tokens, cost_usd
          FROM usage_daily
          WHERE day >= ?
          ORDER BY day ASC
        `,
      )
      .all(fromDay) as unknown as UsageRow[];
    return rows.map((row) => ({
      day: row.day,
      requests: Number(row.requests),
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
    }));
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }
}

function mapRow(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    dshSessionId: row.dsh_session_id,
    title: row.title,
    status: row.status === 'archived' ? 'archived' : 'active',
    lastEventAt: row.last_event_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
