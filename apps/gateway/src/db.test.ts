import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { GATEWAY_SCHEMA_VERSION, openGatewayDatabase } from './db.js';

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir !== undefined) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

function tempDatabasePath(): string {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-db-'));
  return path.join(tempDir, 'marvis.db');
}

function tableNames(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as unknown as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

describe('openGatewayDatabase', () => {
  it('upgrades a version-1 database and is idempotent', () => {
    const file = tempDatabasePath();
    let db = openGatewayDatabase(file);
    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(GATEWAY_SCHEMA_VERSION);

    db.exec(`
      DROP TRIGGER IF EXISTS memories_fts_insert;
      DROP TRIGGER IF EXISTS memories_fts_update;
      DROP TRIGGER IF EXISTS memories_fts_delete;
      DROP TABLE IF EXISTS memories_fts;
      DROP TABLE IF EXISTS memory_evidence;
      DROP TABLE IF EXISTS memories;
      PRAGMA user_version = 1;
    `);
    db.close();

    db = openGatewayDatabase(file);
    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(GATEWAY_SCHEMA_VERSION);
    expect(tableNames(db)).toEqual(
      expect.arrayContaining([
        'gateway_sessions',
        'usage_daily',
        'memories',
        'memory_evidence',
        'memories_fts',
        'memory_rejections',
        'memory_audit',
        'memory_extract_runs',
        'push_authorizations',
        'push_log',
        'dispatch_plans',
        'dispatch_items',
        'reviews',
        'mistakes',
      ]),
    );
    db.close();

    db = openGatewayDatabase(file);
    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(GATEWAY_SCHEMA_VERSION);
    db.close();
  });

  it('adds the memory extract run table when upgrading from version 3', () => {
    const file = tempDatabasePath();
    let db = openGatewayDatabase(file);
    db.exec('DROP TABLE memory_extract_runs; PRAGMA user_version = 3;');
    db.close();

    db = openGatewayDatabase(file);
    expect(tableNames(db)).toContain('memory_extract_runs');

    const insert = db.prepare(`
      INSERT INTO memory_extract_runs
        (id, session_id, from_event_id, to_event_id, trigger, started_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    try {
      expect(() =>
        insert.run('run-1', 'session-1', 'session-1:0', 'session-1:9', 'manual', '2026-12-02'),
      ).not.toThrow();
      expect(() =>
        insert.run('run-2', 'session-1', 'session-1:0', 'session-1:9', 'scheduled', '2026-12-02'),
      ).toThrow();
      expect(() =>
        insert.run('run-1', 'session-1', 'session-1:0', 'session-1:9', 'manual', '2026-12-02'),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('refuses a database from a newer schema version', () => {
    const file = tempDatabasePath();
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA user_version = 99');
    raw.close();

    expect(() => openGatewayDatabase(file)).toThrow(/newer than gateway version/);
  });

  it('migrates a version-2 memory table with governance defaults', () => {
    const file = tempDatabasePath();
    const raw = new DatabaseSync(file);
    raw.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        origin TEXT NOT NULL,
        status TEXT NOT NULL
      );
      INSERT INTO memories VALUES ('mem-user', 'preference', 'user_stated', 'candidate');
      INSERT INTO memories VALUES ('mem-agent', 'fact', 'inferred', 'candidate');
      PRAGMA user_version = 2;
    `);
    raw.close();

    const db = openGatewayDatabase(file);
    const rows = db
      .prepare('SELECT id, scope_type, scope_id, authority, pinned FROM memories ORDER BY id')
      .all() as unknown as Array<{
      id: string;
      scope_type: string;
      scope_id: string;
      authority: string;
      pinned: number;
    }>;
    expect(rows).toEqual([
      {
        id: 'mem-agent',
        scope_type: 'user',
        scope_id: 'owner',
        authority: 'agent',
        pinned: 0,
      },
      {
        id: 'mem-user',
        scope_type: 'user',
        scope_id: 'owner',
        authority: 'user',
        pinned: 0,
      },
    ]);
    db.close();
  });

  it('adds the mastery tables and templates when upgrading from version 4', () => {
    const file = tempDatabasePath();
    let db = openGatewayDatabase(file);
    db.exec(`
      DROP TABLE mastery_evidence;
      DROP TABLE mastery_questions;
      DROP TABLE breakpoint_key_points;
      DROP TABLE breakpoints;
      DROP TABLE mastery_profiles;
      PRAGMA user_version = 4;
    `);
    db.close();

    db = openGatewayDatabase(file);
    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(GATEWAY_SCHEMA_VERSION);
    expect(tableNames(db)).toEqual(
      expect.arrayContaining([
        'mastery_profiles',
        'breakpoints',
        'breakpoint_key_points',
        'mastery_questions',
        'mastery_evidence',
      ]),
    );
    const templates = db
      .prepare('SELECT id FROM mastery_profiles WHERE is_template = 1 ORDER BY id')
      .all() as unknown as Array<{ id: string }>;
    expect(templates.map((row) => row.id)).toEqual([
      'generic',
      'interview',
      'reading',
      'technical',
    ]);
    db.close();
  });

  it('adds the coach-goals tables when upgrading from version 5', () => {
    const file = tempDatabasePath();
    let db = openGatewayDatabase(file);
    db.exec(`
      INSERT INTO usage_daily (day, requests, input_tokens, output_tokens, updated_at)
      VALUES ('2026-12-05', 1, 2, 3, '2026-12-05T00:00:00.000Z');
      DROP TABLE strategies;
      DROP TABLE obstacles;
      DROP TABLE goals;
      PRAGMA user_version = 5;
    `);
    db.close();

    db = openGatewayDatabase(file);
    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(GATEWAY_SCHEMA_VERSION);
    expect(tableNames(db)).toEqual(expect.arrayContaining(['goals', 'obstacles', 'strategies']));
    expect(db.prepare("SELECT requests FROM usage_daily WHERE day = '2026-12-05'").get()).toEqual({
      requests: 1,
    });
    db.close();
  });

  it('adds the eval tables when upgrading from version 6', () => {
    const file = tempDatabasePath();
    let db = openGatewayDatabase(file);
    db.exec(`
      DROP TABLE badcases;
      DROP TABLE eval_runs;
      DROP TABLE eval_sets;
      PRAGMA user_version = 6;
    `);
    db.close();

    db = openGatewayDatabase(file);
    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(GATEWAY_SCHEMA_VERSION);
    expect(tableNames(db)).toEqual(expect.arrayContaining(['eval_sets', 'eval_runs', 'badcases']));
    db.close();
  });

  it('adds the proactive tables when upgrading from version 7', () => {
    const file = tempDatabasePath();
    let db = openGatewayDatabase(file);
    db.exec(`
      DROP TABLE push_log;
      DROP TABLE push_authorizations;
      PRAGMA user_version = 7;
    `);
    db.close();

    db = openGatewayDatabase(file);
    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(GATEWAY_SCHEMA_VERSION);
    expect(tableNames(db)).toEqual(expect.arrayContaining(['push_authorizations', 'push_log']));

    const insertAuth = db.prepare(`
      INSERT INTO push_authorizations (id, channel, category, granted_at)
      VALUES (?, ?, ?, ?)
    `);
    expect(() => insertAuth.run('auth-1', 'cli', 'morning_plan', '2026-12-08')).not.toThrow();
    // One authorization per (channel, category).
    expect(() => insertAuth.run('auth-2', 'cli', 'morning_plan', '2026-12-08')).toThrow();
    expect(() => insertAuth.run('auth-3', 'feishu', 'morning_plan', '2026-12-08')).not.toThrow();

    const insertPush = db.prepare(`
      INSERT INTO push_log
        (id, category, dedupe_key, channel, scheduled_at, stale_after, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    expect(() =>
      insertPush.run(
        'push-1',
        'morning_plan',
        'k1',
        'web',
        '2026-12-08',
        '2026-12-09',
        '2026-12-08',
      ),
    ).not.toThrow();
    // dedupe_key is globally unique: one row per message.
    expect(() =>
      insertPush.run(
        'push-2',
        'morning_plan',
        'k1',
        'cli',
        '2026-12-08',
        '2026-12-09',
        '2026-12-08',
      ),
    ).toThrow();
    db.close();
  });

  it('adds the dispatch tables when upgrading from version 8', () => {
    const file = tempDatabasePath();
    let db = openGatewayDatabase(file);
    db.prepare(
      `INSERT INTO push_authorizations (id, channel, category, granted_at)
       VALUES ('auth-v8', 'cli', 'morning_plan', '2026-12-08')`,
    ).run();
    db.exec(`
      DROP TABLE dispatch_items;
      DROP TABLE dispatch_plans;
      PRAGMA user_version = 8;
    `);
    db.close();

    db = openGatewayDatabase(file);
    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(GATEWAY_SCHEMA_VERSION);
    expect(tableNames(db)).toEqual(expect.arrayContaining(['dispatch_plans', 'dispatch_items']));
    // Data written under v8 survives the v9 migration.
    expect(db.prepare("SELECT id FROM push_authorizations WHERE id = 'auth-v8'").get()).toEqual({
      id: 'auth-v8',
    });

    const insertPlan = db.prepare(`
      INSERT INTO dispatch_plans (id, plan_date, capacity, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    expect(() => insertPlan.run('plan-1', '2026-12-08', 'normal', 'draft', 't', 't')).not.toThrow();
    // One plan per local day.
    expect(() => insertPlan.run('plan-2', '2026-12-08', 'normal', 'draft', 't', 't')).toThrow();
    // Capacity is an enum.
    expect(() => insertPlan.run('plan-3', '2026-12-09', 'huge', 'draft', 't', 't')).toThrow();

    const insertItem = db.prepare(`
      INSERT INTO dispatch_items
        (id, plan_id, description, category, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    expect(() =>
      insertItem.run('item-1', null, 'Write report', 'work', 'pool', 't', 't'),
    ).not.toThrow();
    // Pool rows cannot carry a plan; plan rows cannot sit in the pool.
    expect(() =>
      insertItem.run('item-2', 'plan-1', 'Write report', 'work', 'pool', 't', 't'),
    ).toThrow();
    expect(() =>
      insertItem.run('item-3', null, 'Write report', 'work', 'pending', 't', 't'),
    ).toThrow();
    expect(() =>
      insertItem.run('item-4', 'plan-1', 'Write report', 'work', 'pending', 't', 't'),
    ).not.toThrow();
    // Category is an enum.
    expect(() => insertItem.run('item-5', null, 'x', 'chore', 'pool', 't', 't')).toThrow();
    db.close();
  });

  it('adds the review tables when upgrading from version 9', () => {
    const file = tempDatabasePath();
    let db = openGatewayDatabase(file);
    db.prepare(
      `INSERT INTO dispatch_plans (id, plan_date, capacity, status, created_at, updated_at)
       VALUES ('plan-v9', '2026-12-08', 'normal', 'draft', 't', 't')`,
    ).run();
    db.exec(`
      DROP TABLE mistakes;
      DROP TABLE reviews;
      PRAGMA user_version = 9;
    `);
    db.close();

    db = openGatewayDatabase(file);
    expect(
      Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
    ).toBe(GATEWAY_SCHEMA_VERSION);
    expect(tableNames(db)).toEqual(expect.arrayContaining(['reviews', 'mistakes']));
    // v9 dispatch data survives the v10 migration.
    expect(db.prepare("SELECT id FROM dispatch_plans WHERE id = 'plan-v9'").get()).toEqual({
      id: 'plan-v9',
    });

    const insertReview = db.prepare(`
      INSERT INTO reviews (id, week_start, week_end, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 't', 't')
    `);
    expect(() => insertReview.run('review-1', '2026-12-05', '2026-12-11', 'draft')).not.toThrow();
    // One review per Saturday-start week.
    expect(() => insertReview.run('review-2', '2026-12-05', '2026-12-11', 'draft')).toThrow();
    // Status is an enum.
    expect(() => insertReview.run('review-3', '2026-12-12', '2026-12-18', 'nope')).toThrow();

    const insertMistake = db.prepare(`
      INSERT INTO mistakes
        (id, type, description, cause, cause_key, occurrence_count, status, first_seen, last_seen,
         created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 't', 't', 't', 't')
    `);
    expect(() =>
      insertMistake.run('mistake-1', 'careless', 'Picked easy task', 'cause', 'cause', 1, 'open'),
    ).not.toThrow();
    expect(() =>
      insertMistake.run('mistake-2', 'nope', 'x', 'cause', 'cause', 1, 'open'),
    ).toThrow();
    expect(() =>
      insertMistake.run('mistake-3', 'careless', 'x', 'cause', 'cause', 0, 'open'),
    ).toThrow();
    expect(() =>
      insertMistake.run('mistake-4', 'careless', 'x', 'cause', 'cause', 1, 'nope'),
    ).toThrow();
    db.close();
  });
});
