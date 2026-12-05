import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { ExtractRunStateError, SqliteExtractRunRepository } from './memory-extract-runs.js';

let db: DatabaseSync;
let runs: SqliteExtractRunRepository;
let now: number;

beforeEach(() => {
  now = Date.parse('2026-12-02T08:00:00.000Z');
  db = openGatewayDatabase(':memory:');
  runs = new SqliteExtractRunRepository(db, { now: () => now });
});

afterEach(() => {
  db.close();
});

function startInput(overrides: Partial<Parameters<SqliteExtractRunRepository['start']>[0]> = {}) {
  return {
    sessionId: 'session-1',
    fromEventId: 'session-1:0',
    toEventId: 'session-1:9',
    trigger: 'manual' as const,
    model: 'fake-model',
    ...overrides,
  };
}

describe('SqliteExtractRunRepository', () => {
  it('starts a running run and completes it with counts', async () => {
    const run = await runs.start(startInput());
    expect(run.id).toMatch(/^mex-/);
    expect(run.status).toBe('running');
    expect(run.model).toBe('fake-model');
    expect(run.finishedAt).toBeNull();

    const completed = await runs.complete(
      run.id,
      {
        candidatesCreated: 2,
        candidatesMerged: 1,
        conflictsProposed: 1,
        skippedCount: 2,
      },
      { skippedReasons: ['unknown_source', 'rejected_value'] },
    );
    expect(completed.status).toBe('completed');
    expect(completed.counts).toEqual({
      candidatesCreated: 2,
      candidatesMerged: 1,
      conflictsProposed: 1,
      skippedCount: 2,
    });
    expect(completed.finishedAt).toBe('2026-12-02T08:00:00.000Z');

    const row = db
      .prepare('SELECT skipped_reasons_json FROM memory_extract_runs WHERE id = ?')
      .get(run.id) as { skipped_reasons_json: string };
    expect(JSON.parse(row.skipped_reasons_json)).toEqual(['unknown_source', 'rejected_value']);
  });

  it('marks failed and skipped runs with sanitized reasons', async () => {
    const failed = await runs.start(startInput());
    const failedRun = await runs.fail(failed.id, 'model_error');
    expect(failedRun.status).toBe('failed');
    expect(failedRun.error).toBe('model_error');

    const skipped = await runs.start(startInput());
    const skippedRun = await runs.skip(skipped.id, 'no_messages');
    expect(skippedRun.status).toBe('skipped');
    expect(skippedRun.skipReason).toBe('no_messages');
  });

  it('refuses to finish a run twice', async () => {
    const run = await runs.start(startInput());
    await runs.complete(run.id, {
      candidatesCreated: 0,
      candidatesMerged: 0,
      conflictsProposed: 0,
      skippedCount: 0,
    });
    await expect(runs.fail(run.id, 'store_error')).rejects.toBeInstanceOf(ExtractRunStateError);
  });

  it('finds the newest completed run for catch-up', async () => {
    const first = await runs.start(startInput({ toEventId: 'session-1:5' }));
    await runs.complete(first.id, {
      candidatesCreated: 1,
      candidatesMerged: 0,
      conflictsProposed: 0,
      skippedCount: 0,
    });

    now += 1_000;
    const second = await runs.start(startInput({ toEventId: 'session-1:9' }));
    await runs.complete(second.id, {
      candidatesCreated: 0,
      candidatesMerged: 1,
      conflictsProposed: 0,
      skippedCount: 0,
    });

    const latest = await runs.lastCompleted('session-1');
    expect(latest?.id).toBe(second.id);
    expect(latest?.toEventId).toBe('session-1:9');

    const listed = await runs.list({ sessionId: 'session-1', status: 'completed' });
    expect(listed.map((run) => run.id)).toEqual([second.id, first.id]);
  });

  it('prefers the highest covered seq over a later-finished backfill', async () => {
    const newest = await runs.start(startInput({ toEventId: 'session-1:12' }));
    await runs.complete(newest.id, {
      candidatesCreated: 1,
      candidatesMerged: 0,
      conflictsProposed: 0,
      skippedCount: 0,
    });

    now += 1_000;
    const backfill = await runs.start(
      startInput({ fromEventId: 'session-1:0', toEventId: 'session-1:9' }),
    );
    await runs.complete(backfill.id, {
      candidatesCreated: 0,
      candidatesMerged: 1,
      conflictsProposed: 0,
      skippedCount: 0,
    });

    const latest = await runs.lastCompleted('session-1');
    expect(latest?.id).toBe(newest.id);
    expect(latest?.toEventId).toBe('session-1:12');
  });

  it('records the model, cost, and unknown cost as NULL', async () => {
    const run = await runs.start(startInput());
    const completed = await runs.complete(
      run.id,
      { candidatesCreated: 0, candidatesMerged: 0, conflictsProposed: 0, skippedCount: 0 },
      { costUsd: null },
    );
    expect(completed.costUsd).toBeNull();
    expect(completed.model).toBe('fake-model');
  });
});
