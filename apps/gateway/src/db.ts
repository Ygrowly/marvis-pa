import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * One connection and one migration ledger for every gateway-owned table.
 *
 * The module docs remain the specification for each table; this file only
 * sequences their DDL so session and memory share a single writer connection.
 */
export const GATEWAY_SCHEMA_VERSION = 4;

const SESSION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS gateway_sessions (
    id TEXT PRIMARY KEY,
    dsh_session_id TEXT NOT NULL UNIQUE,
    title TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    last_event_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS gateway_sessions_status_last_event
    ON gateway_sessions(status, last_event_at);

  CREATE TABLE IF NOT EXISTS usage_daily (
    day TEXT PRIMARY KEY,
    requests INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL,
    updated_at TEXT NOT NULL
  );
`;

const MEMORY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL
      CHECK (kind IN ('preference', 'fact', 'event', 'procedure')),
    content TEXT NOT NULL
      CHECK (length(content) BETWEEN 1 AND 200),
    origin TEXT NOT NULL
      CHECK (origin IN ('user_stated', 'inferred', 'imported')),
    sensitivity TEXT NOT NULL DEFAULT 'normal'
      CHECK (sensitivity IN ('normal', 'sensitive')),
    subject_type TEXT
      CHECK (subject_type IS NULL OR subject_type IN ('goal', 'project', 'person', 'topic')),
    subject_id TEXT,
    importance INTEGER NOT NULL
      CHECK (importance BETWEEN 1 AND 10),
    confidence REAL NOT NULL
      CHECK (confidence >= 0 AND confidence <= 1),
    status TEXT NOT NULL
      CHECK (status IN ('candidate', 'active', 'contested', 'superseded', 'archived')),
    supersedes_id TEXT REFERENCES memories(id),
    superseded_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_retrieved_at TEXT,
    retrieved_count INTEGER NOT NULL DEFAULT 0
      CHECK (retrieved_count >= 0),
    last_used_at TEXT,
    used_count INTEGER NOT NULL DEFAULT 0
      CHECK (used_count >= 0),
    feedback_score INTEGER NOT NULL DEFAULT 0
      CHECK (feedback_score IN (-1, 0, 1)),
    CHECK (
      (subject_type IS NULL AND subject_id IS NULL)
      OR (subject_type IS NOT NULL AND subject_id IS NOT NULL)
    )
  );

  CREATE INDEX IF NOT EXISTS memories_status_kind
    ON memories(status, kind);
  CREATE INDEX IF NOT EXISTS memories_subject
    ON memories(subject_type, subject_id);
  CREATE INDEX IF NOT EXISTS memories_updated
    ON memories(updated_at DESC);
  -- Only one live replacement proposal may target a memory. Archived/rejected
  -- candidates stop occupying the slot, so the user can propose again.
  CREATE UNIQUE INDEX IF NOT EXISTS memories_supersedes_live
    ON memories(supersedes_id)
    WHERE supersedes_id IS NOT NULL
      AND status IN ('candidate', 'active', 'contested');

  CREATE TABLE IF NOT EXISTS memory_evidence (
    id TEXT PRIMARY KEY,
    memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    source_ref TEXT NOT NULL
      CHECK (length(source_ref) BETWEEN 1 AND 500),
    observed_at TEXT NOT NULL
      CHECK (length(observed_at) = 10),
    session_ref TEXT,
    excerpt TEXT
      CHECK (excerpt IS NULL OR length(excerpt) <= 500),
    created_at TEXT NOT NULL,
    UNIQUE (memory_id, source_ref)
  );

  CREATE INDEX IF NOT EXISTS memory_evidence_memory
    ON memory_evidence(memory_id);
  CREATE INDEX IF NOT EXISTS memory_evidence_session
    ON memory_evidence(session_ref, observed_at);

  CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    memory_id UNINDEXED,
    content,
    tokenize = 'trigram'
  );

  CREATE TRIGGER IF NOT EXISTS memories_fts_insert
  AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts (memory_id, content) VALUES (new.id, new.content);
  END;

  CREATE TRIGGER IF NOT EXISTS memories_fts_update
  AFTER UPDATE OF content ON memories BEGIN
    DELETE FROM memories_fts WHERE memory_id = old.id;
    INSERT INTO memories_fts (memory_id, content) VALUES (new.id, new.content);
  END;

  CREATE TRIGGER IF NOT EXISTS memories_fts_delete
  AFTER DELETE ON memories BEGIN
    DELETE FROM memories_fts WHERE memory_id = old.id;
  END;
`;

const MEMORY_GOVERNANCE_SCHEMA = `
  -- v3: scope, authority, pinned, rejected-value tombstones, append-only audit.
  -- Existing single-user rows stay in the default scope; user_stated rows gain
  -- user authority so an agent cannot silently override them.
  ALTER TABLE memories ADD COLUMN scope_type TEXT NOT NULL DEFAULT 'user'
    CHECK (scope_type IN ('user', 'project', 'agent'));
  ALTER TABLE memories ADD COLUMN scope_id TEXT NOT NULL DEFAULT 'owner'
    CHECK (length(scope_id) BETWEEN 1 AND 200);
  ALTER TABLE memories ADD COLUMN authority TEXT NOT NULL DEFAULT 'agent'
    CHECK (authority IN ('user', 'agent'));
  ALTER TABLE memories ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0
    CHECK (pinned IN (0, 1));

  UPDATE memories SET authority = 'user' WHERE origin = 'user_stated';

  CREATE INDEX IF NOT EXISTS memories_scope_status
    ON memories(scope_type, scope_id, status, kind);
  CREATE INDEX IF NOT EXISTS memories_pinned
    ON memories(pinned, status)
    WHERE pinned = 1;

  CREATE TABLE IF NOT EXISTS memory_rejections (
    id TEXT PRIMARY KEY,
    scope_type TEXT NOT NULL
      CHECK (scope_type IN ('user', 'project', 'agent')),
    scope_id TEXT NOT NULL
      CHECK (length(scope_id) BETWEEN 1 AND 200),
    kind TEXT NOT NULL
      CHECK (kind IN ('preference', 'fact', 'event', 'procedure')),
    subject_type TEXT
      CHECK (subject_type IS NULL OR subject_type IN ('goal', 'project', 'person', 'topic')),
    subject_id TEXT,
    normalized_value TEXT NOT NULL
      CHECK (length(normalized_value) BETWEEN 1 AND 500),
    reason TEXT NOT NULL
      CHECK (reason IN ('user_rejected', 'superseded', 'forgotten')),
    rejected_at TEXT NOT NULL,
    lifted_at TEXT,
    lifted_by TEXT
      CHECK (lifted_by IS NULL OR lifted_by IN ('user', 'agent')),
    CHECK (
      (subject_type IS NULL AND subject_id IS NULL)
      OR (subject_type IS NOT NULL AND subject_id IS NOT NULL)
    ),
    CHECK (lifted_at IS NULL OR lifted_by IS NOT NULL)
  );

  -- Only one live tombstone per normalized value. Lifted tombstones stay as
  -- history but no longer block a future proposal.
  CREATE UNIQUE INDEX IF NOT EXISTS memory_rejections_live
    ON memory_rejections(
      scope_type,
      scope_id,
      kind,
      COALESCE(subject_type, ''),
      COALESCE(subject_id, ''),
      normalized_value
    )
    WHERE lifted_at IS NULL;
  CREATE INDEX IF NOT EXISTS memory_rejections_scope
    ON memory_rejections(scope_type, scope_id, kind, rejected_at DESC);

  CREATE TABLE IF NOT EXISTS memory_audit (
    id TEXT PRIMARY KEY,
    memory_id TEXT,
    action TEXT NOT NULL
      CHECK (action IN (
        'create', 'update', 'add_evidence', 'confirm', 'contest', 'archive',
        'forget', 'reject', 'supersede', 'pin', 'unpin', 'lift_rejection',
        'feedback'
      )),
    actor TEXT NOT NULL
      CHECK (actor IN ('user', 'agent', 'system')),
    reason TEXT
      CHECK (reason IS NULL OR length(reason) <= 500),
    before_json TEXT,
    after_json TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS memory_audit_memory
    ON memory_audit(memory_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS memory_audit_created
    ON memory_audit(created_at DESC);

  CREATE TRIGGER IF NOT EXISTS memory_audit_no_replace
  BEFORE INSERT ON memory_audit
  WHEN EXISTS (SELECT 1 FROM memory_audit WHERE id = NEW.id)
  BEGIN
    SELECT RAISE(ABORT, 'memory_audit is append-only');
  END;
  CREATE TRIGGER IF NOT EXISTS memory_audit_no_update
  BEFORE UPDATE ON memory_audit BEGIN
    SELECT RAISE(ABORT, 'memory_audit is append-only');
  END;
  CREATE TRIGGER IF NOT EXISTS memory_audit_no_delete
  BEFORE DELETE ON memory_audit BEGIN
    SELECT RAISE(ABORT, 'memory_audit is append-only');
  END;
`;

const MEMORY_EXTRACT_SCHEMA = `
  -- v4: extraction runs are the audit/projection for memory-extract. The dsh
  -- event log stays the session truth; this table records what was processed,
  -- what it produced, and why a run stopped.
  CREATE TABLE IF NOT EXISTS memory_extract_runs (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    from_event_id TEXT NOT NULL
      CHECK (length(from_event_id) BETWEEN 1 AND 500),
    to_event_id TEXT NOT NULL
      CHECK (length(to_event_id) BETWEEN 1 AND 500),
    trigger TEXT NOT NULL
      CHECK (trigger IN ('session_end', 'manual', 'catch_up')),
    status TEXT NOT NULL DEFAULT 'running'
      CHECK (status IN ('running', 'completed', 'failed', 'skipped')),
    candidates_created INTEGER NOT NULL DEFAULT 0
      CHECK (candidates_created >= 0),
    candidates_merged INTEGER NOT NULL DEFAULT 0
      CHECK (candidates_merged >= 0),
    conflicts_proposed INTEGER NOT NULL DEFAULT 0
      CHECK (conflicts_proposed >= 0),
    skipped_count INTEGER NOT NULL DEFAULT 0
      CHECK (skipped_count >= 0),
    -- Reasons only; never store memory or transcript content here.
    skipped_reasons_json TEXT,
    model TEXT,
    cost_usd REAL
      CHECK (cost_usd IS NULL OR cost_usd >= 0),
    error TEXT
      CHECK (error IS NULL OR length(error) <= 500),
    skip_reason TEXT
      CHECK (skip_reason IS NULL OR length(skip_reason) <= 200),
    started_at TEXT NOT NULL,
    finished_at TEXT
  );

  CREATE INDEX IF NOT EXISTS memory_extract_runs_session
    ON memory_extract_runs(session_id, started_at DESC);
  CREATE INDEX IF NOT EXISTS memory_extract_runs_status
    ON memory_extract_runs(status, started_at DESC);
`;

interface Migration {
  readonly version: number;
  readonly sql: string;
}

const MIGRATIONS: readonly Migration[] = [
  { version: 1, sql: SESSION_SCHEMA },
  { version: 2, sql: MEMORY_SCHEMA },
  { version: 3, sql: MEMORY_GOVERNANCE_SCHEMA },
  { version: 4, sql: MEMORY_EXTRACT_SCHEMA },
];

/**
 * Open the single gateway database, apply PRAGMAs, and migrate to
 * {@link GATEWAY_SCHEMA_VERSION}. Callers own the returned connection.
 */
export function openGatewayDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function migrate(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get() as
    | { user_version?: number | bigint }
    | undefined;
  const current = Number(row?.user_version ?? 0);
  if (current > GATEWAY_SCHEMA_VERSION) {
    throw new Error(
      `database schema version ${current} is newer than gateway version ${GATEWAY_SCHEMA_VERSION}`,
    );
  }
  if (current === GATEWAY_SCHEMA_VERSION) {
    return;
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const migration of MIGRATIONS) {
      if (migration.version > current) {
        db.exec(migration.sql);
      }
    }
    db.exec(`PRAGMA user_version = ${GATEWAY_SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
