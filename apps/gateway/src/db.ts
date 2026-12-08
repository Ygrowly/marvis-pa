import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * One connection and one migration ledger for every gateway-owned table.
 *
 * The module docs remain the specification for each table; this file only
 * sequences their DDL so session and memory share a single writer connection.
 */
export const GATEWAY_SCHEMA_VERSION = 11;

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

const MASTERY_SCHEMA = `
  -- v5: mastery owns breakpoints, key points, question sheets, and evidence.
  -- A breakpoint freezes its profile definition so later profile edits cannot
  -- reinterpret old evidence.
  CREATE TABLE IF NOT EXISTS mastery_profiles (
    id TEXT PRIMARY KEY
      CHECK (length(id) BETWEEN 1 AND 64),
    name TEXT NOT NULL
      CHECK (length(name) BETWEEN 1 AND 100),
    definition_json TEXT NOT NULL,
    version INTEGER NOT NULL
      CHECK (version >= 1),
    is_template INTEGER NOT NULL DEFAULT 0
      CHECK (is_template IN (0, 1)),
    parent_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS mastery_profiles_template
    ON mastery_profiles(is_template, id);

  CREATE TABLE IF NOT EXISTS breakpoints (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL
      CHECK (length(goal_id) BETWEEN 1 AND 200),
    title TEXT NOT NULL
      CHECK (length(title) BETWEEN 1 AND 200),
    profile_id TEXT NOT NULL REFERENCES mastery_profiles(id),
    profile_version INTEGER NOT NULL
      CHECK (profile_version >= 1),
    profile_snapshot_json TEXT NOT NULL,
    current_stage TEXT NOT NULL DEFAULT 'K0'
      CHECK (current_stage IN ('K0', 'K1', 'K2', 'K3', 'K4')),
    status TEXT NOT NULL DEFAULT 'learning'
      CHECK (status IN ('learning', 'mastered', 'regressed', 'contested')),
    next_check_at TEXT,
    last_checked_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS breakpoints_goal
    ON breakpoints(goal_id, status);
  CREATE INDEX IF NOT EXISTS breakpoints_due
    ON breakpoints(next_check_at)
    WHERE next_check_at IS NOT NULL;

  CREATE TABLE IF NOT EXISTS breakpoint_key_points (
    id TEXT PRIMARY KEY,
    breakpoint_id TEXT NOT NULL REFERENCES breakpoints(id) ON DELETE CASCADE,
    title TEXT NOT NULL
      CHECK (length(title) BETWEEN 1 AND 200),
    expected_points TEXT NOT NULL
      CHECK (length(expected_points) BETWEEN 1 AND 1000),
    importance TEXT NOT NULL
      CHECK (importance IN ('core', 'normal')),
    target_stage TEXT NOT NULL
      CHECK (target_stage IN ('K1', 'K2')),
    source_ref TEXT NOT NULL
      CHECK (length(source_ref) BETWEEN 1 AND 500),
    status TEXT NOT NULL DEFAULT 'active'
      CHECK (status IN ('active', 'archived')),
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS breakpoint_key_points_breakpoint
    ON breakpoint_key_points(breakpoint_id, status);

  CREATE TABLE IF NOT EXISTS mastery_questions (
    id TEXT PRIMARY KEY,
    breakpoint_id TEXT NOT NULL REFERENCES breakpoints(id) ON DELETE CASCADE,
    key_point_id TEXT NOT NULL REFERENCES breakpoint_key_points(id),
    question TEXT NOT NULL
      CHECK (length(question) BETWEEN 1 AND 1000),
    mode TEXT NOT NULL
      CHECK (mode IN ('explain', 'apply', 'counterfactual', 'find_error', 'predict')),
    target_stage TEXT NOT NULL
      CHECK (target_stage IN ('K1', 'K2')),
    expected_points TEXT NOT NULL
      CHECK (length(expected_points) BETWEEN 1 AND 1000),
    active INTEGER NOT NULL DEFAULT 1
      CHECK (active IN (0, 1)),
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS mastery_questions_breakpoint
    ON mastery_questions(breakpoint_id, active);

  CREATE TABLE IF NOT EXISTS mastery_evidence (
    id TEXT PRIMARY KEY,
    breakpoint_id TEXT NOT NULL REFERENCES breakpoints(id) ON DELETE CASCADE,
    stage TEXT NOT NULL
      CHECK (stage IN ('K1', 'K2', 'K3', 'K4')),
    evidence_type TEXT NOT NULL
      CHECK (evidence_type IN ('closed_book', 'artifact', 'external')),
    mode TEXT NOT NULL
      CHECK (mode IN (
        'explain', 'apply', 'counterfactual', 'find_error', 'predict',
        'artifact', 'external', 'mixed'
      )),
    source_refs TEXT NOT NULL,
    judge_model TEXT,
    rubric_version TEXT,
    profile_version INTEGER NOT NULL
      CHECK (profile_version >= 1),
    coverage_json TEXT,
    score REAL
      CHECK (score IS NULL OR (score >= 0 AND score <= 1)),
    passed INTEGER NOT NULL
      CHECK (passed IN (0, 1)),
    contested INTEGER NOT NULL DEFAULT 0
      CHECK (contested IN (0, 1)),
    contested_at TEXT,
    contest_reason TEXT
      CHECK (contest_reason IS NULL OR length(contest_reason) <= 500),
    note TEXT
      CHECK (note IS NULL OR length(note) <= 2000),
    checked_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS mastery_evidence_breakpoint
    ON mastery_evidence(breakpoint_id, checked_at DESC);

  INSERT OR IGNORE INTO mastery_profiles
    (id, name, definition_json, version, is_template, parent_id, created_at, updated_at)
  VALUES
    ('technical', '技术',
     '{"required":["K2","K3","K4"],"e1":{"question_modes":{"K1":["explain"],"K2":["predict","find_error","apply"]},"coverage":"all_key_points","pass_rule":"core_all_pass && score >= 0.8","rubric":{"准确性":0.4,"完整性":0.3,"迁移/应用":0.3}},"e2":{"artifact_types":["code","test_output","design_doc"],"verify":"tests_or_review"},"e3":{"evidence_types":["interview_feedback","deployed_link","teaching_note"],"verify":"record_and_reflect"},"recheck":{"intervals_days":[7,14,30],"on_fail":"drop_one_stage","fail_interval_days":3}}',
     1, 1, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ('reading', '阅读',
     '{"required":["K2","K3"],"e1":{"question_modes":{"K1":["explain"],"K2":["predict","find_error","apply"]},"coverage":"all_key_points","pass_rule":"core_all_pass && score >= 0.8","rubric":{"准确性":0.4,"完整性":0.3,"迁移/应用":0.3}},"e2":{"artifact_types":["reading_note","summary","teaching_note"],"verify":"review_or_teach_back"},"e3":{"evidence_types":["interview_feedback","deployed_link","teaching_note"],"verify":"record_and_reflect"},"recheck":{"intervals_days":[7,14,30],"on_fail":"drop_one_stage","fail_interval_days":3}}',
     1, 1, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ('interview', '面试',
     '{"required":["K3","K4"],"e1":{"question_modes":{"K1":["explain"],"K2":["predict","find_error","apply"]},"coverage":"all_key_points","pass_rule":"core_all_pass && score >= 0.8","rubric":{"准确性":0.4,"完整性":0.3,"迁移/应用":0.3}},"e2":{"artifact_types":["mock_interview","recorded_answer"],"verify":"mock_score_or_review"},"e3":{"evidence_types":["interview_feedback","offer_note","recruiter_note"],"verify":"record_and_reflect"},"recheck":{"intervals_days":[7,14,30],"on_fail":"drop_one_stage","fail_interval_days":3}}',
     1, 1, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    ('generic', '通用',
     '{"required":["K2","K3"],"e1":{"question_modes":{"K1":["explain"],"K2":["predict","find_error","apply"]},"coverage":"all_key_points","pass_rule":"core_all_pass && score >= 0.8","rubric":{"准确性":0.4,"完整性":0.3,"迁移/应用":0.3}},"e2":{"artifact_types":["artifact","test_output","writeup"],"verify":"tests_or_review"},"e3":{"evidence_types":["interview_feedback","deployed_link","teaching_note"],"verify":"record_and_reflect"},"recheck":{"intervals_days":[7,14,30],"on_fail":"drop_one_stage","fail_interval_days":3}}',
     1, 1, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
`;

const COACH_GOALS_SCHEMA = `
  -- v6: coach-goals owns the goal / obstacle / strategy triangle. Breakpoints
  -- stay in mastery; obstacle_id is only validated when proposing one.
  CREATE TABLE IF NOT EXISTS goals (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL
      CHECK (length(title) BETWEEN 1 AND 200),
    deadline TEXT NOT NULL
      CHECK (length(deadline) = 10),
    target_metric TEXT NOT NULL
      CHECK (length(target_metric) BETWEEN 1 AND 500),
    verifiable_action TEXT NOT NULL
      CHECK (length(verifiable_action) BETWEEN 1 AND 500),
    identity TEXT
      CHECK (identity IS NULL OR length(identity) <= 500),
    anti_vision TEXT
      CHECK (anti_vision IS NULL OR length(anti_vision) <= 500),
    current_state_json TEXT,
    status TEXT NOT NULL DEFAULT 'draft'
      CHECK (status IN ('draft', 'active', 'paused', 'achieved', 'abandoned')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS goals_status_updated
    ON goals(status, updated_at DESC);

  CREATE TABLE IF NOT EXISTS obstacles (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
    description TEXT NOT NULL
      CHECK (length(description) BETWEEN 1 AND 500),
    is_main INTEGER NOT NULL DEFAULT 0
      CHECK (is_main IN (0, 1)),
    week_start TEXT
      CHECK (week_start IS NULL OR length(week_start) = 10),
    status TEXT NOT NULL DEFAULT 'open'
      CHECK (status IN ('open', 'working', 'resolved', 'dropped')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS obstacles_goal_status
    ON obstacles(goal_id, status);
  -- One global main obstacle. Selecting a new one clears the old row in the
  -- same transaction, so this index is the last line of defence.
  CREATE UNIQUE INDEX IF NOT EXISTS obstacles_one_main
    ON obstacles(is_main)
    WHERE is_main = 1;

  CREATE TABLE IF NOT EXISTS strategies (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
    obstacle_id TEXT NOT NULL REFERENCES obstacles(id) ON DELETE CASCADE,
    description TEXT NOT NULL
      CHECK (length(description) BETWEEN 1 AND 500),
    dose TEXT
      CHECK (dose IS NULL OR length(dose) <= 200),
    start_date TEXT
      CHECK (start_date IS NULL OR length(start_date) = 10),
    review_date TEXT
      CHECK (review_date IS NULL OR length(review_date) = 10),
    status TEXT NOT NULL DEFAULT 'proposed'
      CHECK (status IN ('proposed', 'active', 'paused', 'done', 'invalid')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS strategies_goal_status
    ON strategies(goal_id, status);
  CREATE INDEX IF NOT EXISTS strategies_obstacle_status
    ON strategies(obstacle_id, status);
`;

const EVAL_SCHEMA = `
  -- v7: eval sets are immutable once written; runs pin set version and inputs
  -- so a later score can be compared with the same baseline.
  CREATE TABLE IF NOT EXISTS eval_sets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL
      CHECK (length(name) BETWEEN 1 AND 100),
    version INTEGER NOT NULL
      CHECK (version >= 1),
    cases_json TEXT NOT NULL,
    rubric_json TEXT,
    judge_config_json TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (name, version)
  );
  CREATE INDEX IF NOT EXISTS eval_sets_name_version
    ON eval_sets(name, version DESC);

  CREATE TABLE IF NOT EXISTS eval_runs (
    id TEXT PRIMARY KEY,
    set_id TEXT NOT NULL REFERENCES eval_sets(id),
    set_version INTEGER NOT NULL
      CHECK (set_version >= 1),
    agent_version TEXT NOT NULL
      CHECK (length(agent_version) BETWEEN 1 AND 200),
    model TEXT NOT NULL
      CHECK (length(model) BETWEEN 1 AND 200),
    prompt_versions_json TEXT NOT NULL,
    judge_model TEXT,
    results_json TEXT NOT NULL,
    pass_rate REAL NOT NULL
      CHECK (pass_rate >= 0 AND pass_rate <= 1),
    score REAL
      CHECK (score IS NULL OR (score >= 0 AND score <= 1)),
    latency_ms INTEGER
      CHECK (latency_ms IS NULL OR latency_ms >= 0),
    cost_usd REAL
      CHECK (cost_usd IS NULL OR cost_usd >= 0),
    gate_status TEXT NOT NULL DEFAULT 'not_applicable'
      CHECK (gate_status IN ('pass', 'fail', 'not_applicable')),
    gate_notes TEXT
      CHECK (gate_notes IS NULL OR length(gate_notes) <= 500),
    status TEXT NOT NULL DEFAULT 'running'
      CHECK (status IN ('running', 'completed', 'failed')),
    started_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS eval_runs_set
    ON eval_runs(set_id, started_at DESC);

  CREATE TABLE IF NOT EXISTS badcases (
    id TEXT PRIMARY KEY,
    source_type TEXT NOT NULL
      CHECK (source_type IN ('user', 'eval', 'production', 'timing', 'mastery')),
    source_ref TEXT,
    expected TEXT NOT NULL,
    actual TEXT NOT NULL,
    severity TEXT NOT NULL
      CHECK (severity IN ('P0', 'P1', 'P2')),
    attribution TEXT
      CHECK (attribution IS NULL OR attribution IN (
        'prompt', 'schema', 'tool', 'memory', 'model', 'data', 'other'
      )),
    fix_ref TEXT,
    regression_set_id TEXT,
    regression_case_id TEXT,
    status TEXT NOT NULL DEFAULT 'open'
      CHECK (status IN ('open', 'fixed', 'verified', 'closed', 'wontfix')),
    note TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS badcases_status_severity
    ON badcases(status, severity, created_at DESC);
`;

const PROACTIVE_SCHEMA = `
  -- v8: proactive scheduler owns delivery authorizations and the push log.
  -- dedupe_key is unique because v1 is a single-user inbox: one row per
  -- occurrence, whichever adapter (cli / web) reads it.
  CREATE TABLE IF NOT EXISTS push_authorizations (
    id TEXT PRIMARY KEY,
    channel TEXT NOT NULL
      CHECK (channel IN ('cli', 'web', 'feishu', 'wechat', 'mobile')),
    category TEXT NOT NULL
      CHECK (category IN (
        'morning_plan', 'evening_review', 'weekly_review', 'issue_followup', 'mastery_due'
      )),
    window_start TEXT
      CHECK (window_start IS NULL OR window_start GLOB '[0-2][0-9]:[0-5][0-9]'),
    window_end TEXT
      CHECK (window_end IS NULL OR window_end GLOB '[0-2][0-9]:[0-5][0-9]'),
    days_of_week TEXT,
    status TEXT NOT NULL DEFAULT 'active'
      CHECK (status IN ('active', 'paused', 'revoked')),
    paused_until TEXT,
    granted_at TEXT NOT NULL,
    expires_at TEXT,
    note TEXT
      CHECK (note IS NULL OR length(note) <= 500),
    UNIQUE (channel, category)
  );

  CREATE TABLE IF NOT EXISTS push_log (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL
      CHECK (category IN (
        'morning_plan', 'evening_review', 'weekly_review', 'issue_followup', 'mastery_due'
      )),
    trigger_id TEXT,
    content_ref TEXT,
    summary TEXT
      CHECK (summary IS NULL OR length(summary) <= 500),
    dedupe_key TEXT NOT NULL UNIQUE,
    batch_id TEXT,
    channel TEXT NOT NULL
      CHECK (channel IN ('cli', 'web', 'feishu', 'wechat', 'mobile')),
    priority TEXT NOT NULL DEFAULT 'normal'
      CHECK (priority IN ('high', 'normal', 'low')),
    sensitivity TEXT NOT NULL DEFAULT 'normal'
      CHECK (sensitivity IN ('normal', 'sensitive')),
    confirmed_at TEXT,
    scheduled_at TEXT NOT NULL,
    queued_at TEXT,
    delivered_at TEXT,
    read_at TEXT,
    answered_at TEXT,
    stale_after TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK (status IN ('queued', 'delivered', 'read', 'answered', 'skipped', 'failed')),
    skip_reason TEXT
      CHECK (skip_reason IS NULL OR skip_reason IN (
        'stale', 'paused', 'deduped', 'no_content', 'channel_unavailable', 'frequency'
      )),
    feedback_type TEXT
      CHECK (feedback_type IS NULL OR feedback_type IN (
        'too_early', 'too_late', 'too_frequent', 'irrelevant', 'good'
      )),
    feedback_note TEXT
      CHECK (feedback_note IS NULL OR length(feedback_note) <= 500),
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS push_log_status_scheduled
    ON push_log(status, scheduled_at);
  -- dedupe_key TEXT UNIQUE already creates an index; no separate one needed.
  CREATE INDEX IF NOT EXISTS push_log_open_inbox
    ON push_log(channel, status, scheduled_at DESC);
  CREATE INDEX IF NOT EXISTS push_log_feedback
    ON push_log(feedback_type, created_at DESC);
`;

const DISPATCH_SCHEMA = `
  CREATE TABLE IF NOT EXISTS dispatch_plans (
    id TEXT PRIMARY KEY,
    plan_date TEXT NOT NULL UNIQUE,
    main_obstacle_id TEXT,
    capacity TEXT NOT NULL DEFAULT 'normal'
      CHECK (capacity IN ('low', 'normal', 'high')),
    capacity_minutes INTEGER
      CHECK (capacity_minutes IS NULL OR capacity_minutes > 0),
    status TEXT NOT NULL DEFAULT 'draft'
      CHECK (status IN ('draft', 'confirmed', 'closed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS dispatch_items (
    id TEXT PRIMARY KEY,
    plan_id TEXT,
    description TEXT NOT NULL
      CHECK (length(description) BETWEEN 1 AND 500),
    category TEXT NOT NULL
      CHECK (category IN ('work', 'life', 'project', 'learning', 'other')),
    goal_id TEXT,
    strategy_id TEXT,
    breakpoint_id TEXT,
    issue_id TEXT,
    is_most_important INTEGER NOT NULL DEFAULT 0
      CHECK (is_most_important IN (0, 1)),
    most_important_reason TEXT,
    estimated_minutes INTEGER
      CHECK (estimated_minutes IS NULL OR estimated_minutes > 0),
    prewritten_obstacle TEXT,
    status TEXT NOT NULL DEFAULT 'pool'
      CHECK (status IN ('pool', 'pending', 'done', 'partial', 'missed', 'dropped')),
    actual_minutes INTEGER
      CHECK (actual_minutes IS NULL OR actual_minutes >= 0),
    obstacle_hit TEXT
      CHECK (obstacle_hit IS NULL OR obstacle_hit IN ('yes', 'partial', 'no')),
    carryover_count INTEGER NOT NULL DEFAULT 0
      CHECK (carryover_count >= 0),
    carryover_of TEXT,
    source TEXT,
    note TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (
      (plan_id IS NULL AND status IN ('pool', 'dropped'))
      OR (plan_id IS NOT NULL AND status IN ('pending', 'done', 'partial', 'missed'))
    )
  );

  CREATE INDEX IF NOT EXISTS dispatch_items_plan
    ON dispatch_items(plan_id, status);
  CREATE INDEX IF NOT EXISTS dispatch_items_pool
    ON dispatch_items(status, created_at);
  CREATE INDEX IF NOT EXISTS dispatch_plans_status_date
    ON dispatch_plans(status, plan_date);
`;

const REVIEW_SCHEMA = `
  -- v10: weekly review owns one record per Saturday-start week and the
  -- mistake book. Snapshots are frozen at prepare time; JSON columns are
  -- deliberately opaque to SQLite so the six-step protocol can evolve.
  CREATE TABLE IF NOT EXISTS reviews (
    id TEXT PRIMARY KEY,
    week_start TEXT NOT NULL UNIQUE
      CHECK (week_start GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    week_end TEXT NOT NULL
      CHECK (week_end GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    status TEXT NOT NULL DEFAULT 'draft'
      CHECK (status IN ('draft', 'sent', 'in_progress', 'closed', 'skipped')),
    goal_snapshot_json TEXT,
    stats_json TEXT,
    time_report_json TEXT,
    wins_json TEXT,
    errors_json TEXT,
    solutions_json TEXT,
    threshold_check_json TEXT,
    next_main_obstacle_id TEXT,
    source_refs_json TEXT,
    skip_reason TEXT
      CHECK (skip_reason IS NULL OR length(skip_reason) BETWEEN 1 AND 500),
    sent_at TEXT,
    closed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS reviews_status_week
    ON reviews(status, week_start DESC);

  CREATE TABLE IF NOT EXISTS mistakes (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL
      CHECK (type IN ('careless', 'others_wrong', 'unknown', 'others_right')),
    description TEXT NOT NULL
      CHECK (length(description) BETWEEN 1 AND 500),
    cause TEXT NOT NULL
      CHECK (length(cause) BETWEEN 1 AND 500),
    -- Normalized dedupe key (trim + collapse whitespace + lowercase); SQLite
    -- lower() is ASCII-only, so the gateway computes this in JS.
    cause_key TEXT NOT NULL
      CHECK (length(cause_key) BETWEEN 1 AND 500),
    elimination_action TEXT
      CHECK (elimination_action IS NULL OR length(elimination_action) BETWEEN 1 AND 500),
    category_label TEXT
      CHECK (category_label IS NULL OR length(category_label) <= 100),
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    occurrence_count INTEGER NOT NULL DEFAULT 1
      CHECK (occurrence_count >= 1),
    status TEXT NOT NULL DEFAULT 'open'
      CHECK (status IN ('open', 'eliminated', 'upgraded')),
    upgraded_rule_ref TEXT
      CHECK (upgraded_rule_ref IS NULL OR length(upgraded_rule_ref) <= 500),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS mistakes_status_last_seen
    ON mistakes(status, last_seen DESC);
  CREATE INDEX IF NOT EXISTS mistakes_cause_key
    ON mistakes(cause_key, status);
`;

const ISSUE_SCHEMA = `
  -- v11: coach-diagnose owns issue lifecycles and their solution pool.
  -- dispatch_items.issue_id already exists in v9, so scheduling only adds rows.
  CREATE TABLE IF NOT EXISTS issues (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL
      CHECK (length(title) BETWEEN 1 AND 300),
    -- Normalized dedupe key (trim + collapse whitespace + lowercase).
    title_key TEXT NOT NULL
      CHECK (length(title_key) BETWEEN 1 AND 300),
    source_type TEXT NOT NULL
      CHECK (source_type IN ('review', 'dispatch', 'user', 'mastery')),
    source_ref TEXT NOT NULL
      CHECK (length(source_ref) BETWEEN 1 AND 500),
    evidence_refs_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open'
      CHECK (status IN ('open', 'diagnosing', 'experimenting', 'resolved', 'escalated', 'dropped')),
    occurrence_count INTEGER NOT NULL DEFAULT 1
      CHECK (occurrence_count >= 1),
    is_complex INTEGER NOT NULL DEFAULT 0
      CHECK (is_complex IN (0, 1)),
    is_stuck INTEGER NOT NULL DEFAULT 0
      CHECK (is_stuck IN (0, 1)),
    diagnosis_json TEXT,
    root_causes_json TEXT,
    success_condition TEXT
      CHECK (success_condition IS NULL OR length(success_condition) BETWEEN 1 AND 500),
    current_solution_id TEXT,
    follow_ups_json TEXT NOT NULL DEFAULT '[]',
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    follow_up_at TEXT
      CHECK (follow_up_at IS NULL OR length(follow_up_at) = 10),
    resolved_at TEXT,
    resolution_note TEXT
      CHECK (resolution_note IS NULL OR length(resolution_note) BETWEEN 1 AND 1000),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (
      status <> 'experimenting'
      OR (success_condition IS NOT NULL AND current_solution_id IS NOT NULL AND follow_up_at IS NOT NULL)
    ),
    CHECK (
      status <> 'resolved'
      OR (resolved_at IS NOT NULL AND resolution_note IS NOT NULL)
    ),
    CHECK (
      status NOT IN ('escalated', 'dropped')
      OR resolution_note IS NOT NULL
    )
  );

  -- One active issue per normalized title; terminal issues do not block a new
  -- occurrence from being created later.
  CREATE UNIQUE INDEX IF NOT EXISTS issues_active_title
    ON issues(title_key)
    WHERE status IN ('open', 'diagnosing', 'experimenting');
  CREATE INDEX IF NOT EXISTS issues_status_follow_up
    ON issues(status, follow_up_at);
  CREATE INDEX IF NOT EXISTS issues_source_created
    ON issues(source_type, created_at DESC);

  CREATE TABLE IF NOT EXISTS issue_solutions (
    id TEXT PRIMARY KEY,
    issue_id TEXT NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
    description TEXT NOT NULL
      CHECK (length(description) BETWEEN 1 AND 500),
    first_step TEXT NOT NULL
      CHECK (length(first_step) BETWEEN 1 AND 500),
    expected_effect TEXT NOT NULL
      CHECK (length(expected_effect) BETWEEN 1 AND 500),
    cost TEXT NOT NULL
      CHECK (length(cost) BETWEEN 1 AND 500),
    success_signal TEXT NOT NULL
      CHECK (length(success_signal) BETWEEN 1 AND 500),
    ruled_out_if_fail TEXT NOT NULL
      CHECK (length(ruled_out_if_fail) BETWEEN 1 AND 500),
    source_ref TEXT
      CHECK (source_ref IS NULL OR length(source_ref) <= 500),
    status TEXT NOT NULL DEFAULT 'proposed'
      CHECK (status IN ('proposed', 'trying', 'worked', 'ruled_out', 'abandoned')),
    dose TEXT
      CHECK (dose IS NULL OR length(dose) <= 200),
    follow_up_at TEXT
      CHECK (follow_up_at IS NULL OR length(follow_up_at) = 10),
    result_note TEXT
      CHECK (result_note IS NULL OR length(result_note) BETWEEN 1 AND 1000),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (
      status <> 'trying'
      OR (dose IS NOT NULL AND follow_up_at IS NOT NULL)
    ),
    CHECK (
      status NOT IN ('worked', 'ruled_out')
      OR result_note IS NOT NULL
    )
  );

  CREATE INDEX IF NOT EXISTS issue_solutions_issue_status
    ON issue_solutions(issue_id, status);
  CREATE UNIQUE INDEX IF NOT EXISTS issue_solutions_one_trying
    ON issue_solutions(issue_id)
    WHERE status = 'trying';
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
  { version: 5, sql: MASTERY_SCHEMA },
  { version: 6, sql: COACH_GOALS_SCHEMA },
  { version: 7, sql: EVAL_SCHEMA },
  { version: 8, sql: PROACTIVE_SCHEMA },
  { version: 9, sql: DISPATCH_SCHEMA },
  { version: 10, sql: REVIEW_SCHEMA },
  { version: 11, sql: ISSUE_SCHEMA },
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
