import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { type EvalResult, EvalValidationError, SqliteEvalRepository } from './eval-store.js';

const NOW = Date.parse('2026-12-05T00:00:00.000Z');
const dbs: ReturnType<typeof openGatewayDatabase>[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function repo(): SqliteEvalRepository {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  return new SqliteEvalRepository(db, { now: () => NOW });
}

function results(...passed: boolean[]): EvalResult[] {
  return passed.map((value, index) => ({
    caseId: `c${index + 1}`,
    passed: value,
    score: value ? 1 : 0,
  }));
}

describe('SqliteEvalRepository', () => {
  it('creates append-only set versions and reads them back', async () => {
    const store = repo();
    const first = await store.createSet({
      name: 'memory_inject',
      cases: [
        { id: 'c1', input: { query: 'q' }, expected: { ok: true }, severity: 'P0' },
        { id: 'c2', input: { query: 'q2' }, expected: { ok: false }, tags: ['tag'] },
      ],
      rubric: { pass: 'all' },
    });
    expect(first.version).toBe(1);
    expect(first.cases).toHaveLength(2);
    expect(first.rubric).toEqual({ pass: 'all' });

    const second = await store.createSet({
      name: 'memory_inject',
      cases: [{ id: 'c3', input: {}, expected: {} }],
    });
    expect(second.version).toBe(2);

    expect((await store.getSetByName('memory_inject'))?.id).toBe(second.id);
    expect((await store.getSetByName('memory_inject', 1))?.id).toBe(first.id);
    expect(await store.getSet('evs-missing')).toBeNull();
    expect((await store.listSets('memory_inject')).map((set) => set.version)).toEqual([2, 1]);
  });

  it('rejects invalid sets', async () => {
    const store = repo();
    await expect(
      store.createSet({ name: 'Bad Name', cases: [{ id: 'c1', input: {}, expected: {} }] }),
    ).rejects.toBeInstanceOf(EvalValidationError);
    await expect(store.createSet({ name: 'ok', cases: [] })).rejects.toBeInstanceOf(
      EvalValidationError,
    );
    await expect(
      store.createSet({
        name: 'ok',
        cases: [
          { id: 'c1', input: {}, expected: {} },
          { id: 'c1', input: {}, expected: {} },
        ],
      }),
    ).rejects.toBeInstanceOf(EvalValidationError);
    await expect(
      store.createSet({ name: 'ok', cases: [{ id: 'c1', input: {}, expected: undefined }] }),
    ).rejects.toBeInstanceOf(EvalValidationError);
  });

  it('records a run with pinned set version and computed pass rate/score', async () => {
    const store = repo();
    const set = await store.createSet({
      name: 'goal_entry',
      cases: [
        { id: 'c1', input: {}, expected: { ok: true } },
        { id: 'c2', input: {}, expected: { ok: true } },
      ],
    });
    const run = await store.recordRun({
      setId: set.id,
      agentVersion: 'abc123',
      model: 'deterministic',
      promptVersions: { runner: 'goal_entry-v1' },
      results: results(true, false),
      latencyMs: 12,
    });
    expect(run.setVersion).toBe(set.version);
    expect(run.agentVersion).toBe('abc123');
    expect(run.passRate).toBe(0.5);
    expect(run.score).toBe(0.5);
    expect(run.promptVersions).toEqual({ runner: 'goal_entry-v1' });
    expect(run.status).toBe('completed');
    expect((await store.getRun(run.id))?.id).toBe(run.id);
    expect((await store.listRuns(set.id)).map((item) => item.id)).toEqual([run.id]);
    expect(await store.listRuns('evs-missing')).toEqual([]);
  });

  it('rejects runs that do not cover every case or use a missing set', async () => {
    const store = repo();
    const set = await store.createSet({
      name: 'goal_entry',
      cases: [
        { id: 'c1', input: {}, expected: {} },
        { id: 'c2', input: {}, expected: {} },
      ],
    });
    await expect(
      store.recordRun({
        setId: set.id,
        agentVersion: 'v1',
        model: 'deterministic',
        promptVersions: {},
        results: results(true),
      }),
    ).rejects.toBeInstanceOf(EvalValidationError);
    await expect(
      store.recordRun({
        setId: 'evs-missing',
        agentVersion: 'v1',
        model: 'deterministic',
        promptVersions: {},
        results: results(true, true),
      }),
    ).rejects.toThrow(/not found/);
  });

  it('validates result scores and metrics', async () => {
    const store = repo();
    const set = await store.createSet({
      name: 'goal_entry',
      cases: [{ id: 'c1', input: {}, expected: {} }],
    });
    await expect(
      store.recordRun({
        setId: set.id,
        agentVersion: 'v1',
        model: 'deterministic',
        promptVersions: {},
        results: [{ caseId: 'c1', passed: true, score: 1.5 }],
      }),
    ).rejects.toBeInstanceOf(EvalValidationError);
    await expect(
      store.recordRun({
        setId: set.id,
        agentVersion: 'v1',
        model: 'deterministic',
        promptVersions: {},
        results: [{ caseId: 'c1', passed: true, metrics: { recall: 'high' } as never }],
      }),
    ).rejects.toBeInstanceOf(EvalValidationError);
  });
});
