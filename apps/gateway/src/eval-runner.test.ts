import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { runEvalAb, runEvalSet } from './eval-runner.js';
import { ensureEvalSeedSets, GOAL_ENTRY_CASES, MEMORY_INJECT_CASES } from './eval-seed.js';
import { SqliteEvalRepository } from './eval-store.js';

const dbs: ReturnType<typeof openGatewayDatabase>[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

async function seeded(): Promise<SqliteEvalRepository> {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  const store = new SqliteEvalRepository(db);
  await ensureEvalSeedSets(store);
  return store;
}

describe('eval runners', () => {
  it('seeds both sets once', async () => {
    const store = await seeded();
    expect((await ensureEvalSeedSets(store)).created).toBe(0);
    expect((await store.listSets()).map((set) => set.name)).toEqual([
      'goal_entry',
      'memory_inject',
    ]);
  });

  it('passes every goal_entry seed case against a fresh in-memory DB', async () => {
    const store = await seeded();
    const set = await store.getSetByName('goal_entry');
    if (set === null) throw new Error('missing goal_entry set');
    const run = await runEvalSet(store, set, { agentVersion: 'test' });
    const failed = run.results.filter((result) => !result.passed);
    expect(failed).toEqual([]);
    expect(run.results).toHaveLength(GOAL_ENTRY_CASES.length);
    expect(run.passRate).toBe(1);
    expect(run.model).toBe('deterministic');
    expect(run.promptVersions.scoring).toBe('case_expected_v1');
  });

  it('rejects a scenario override for goal_entry', async () => {
    const store = await seeded();
    const set = await store.getSetByName('goal_entry');
    if (set === null) throw new Error('missing goal_entry set');
    await expect(
      runEvalSet(store, set, { agentVersion: 'test', scenario: 'chat' }),
    ).rejects.toThrow(/memory_inject/);
  });

  it('passes every memory_inject seed case', async () => {
    const store = await seeded();
    const set = await store.getSetByName('memory_inject');
    if (set === null) throw new Error('missing memory_inject set');
    const run = await runEvalSet(store, set, { agentVersion: 'test' });
    const failed = run.results.filter((result) => !result.passed);
    expect(failed).toEqual([]);
    expect(run.results).toHaveLength(MEMORY_INJECT_CASES.length);
    expect(run.passRate).toBe(1);
    expect(run.results.every((result) => result.metrics !== undefined)).toBe(true);
  });

  it('reports a failing case with the expected and actual ids', async () => {
    const db = openGatewayDatabase(':memory:');
    dbs.push(db);
    const store = new SqliteEvalRepository(db);
    const set = await store.createSet({
      name: 'memory_inject',
      cases: [
        {
          id: 'bad-1',
          input: {
            query: 'q',
            memories: [{ id: 'm1', content: 'only memory', relevance: 0.9 }],
            expected_ids: ['m1', 'm2'],
          },
          expected: { expected_ids: ['m1', 'm2'] },
        },
      ],
    });
    const run = await runEvalSet(store, set, { agentVersion: 'test' });
    expect(run.passRate).toBe(0);
    expect(run.results[0]?.rationale).toContain('expected=m1,m2');
    expect(run.results[0]?.rationale).toContain('actual=m1');
    expect(run.results[0]?.metrics?.recall).toBe(0.5);
  });

  it('runs A/B against a budget-independent ground truth', async () => {
    const store = await seeded();
    const set = await store.getSetByName('memory_inject');
    if (set === null) throw new Error('missing memory_inject set');
    const result = await runEvalAb(store, set, { agentVersion: 'test' });
    expect(result.comparison.scenarioA).toBe('chat');
    expect(result.comparison.scenarioB).toBe('morning_plan');
    expect(result.comparison.cases).toHaveLength(MEMORY_INJECT_CASES.length);
    expect(result.comparison.winsA + result.comparison.winsB + result.comparison.ties).toBe(
      MEMORY_INJECT_CASES.length,
    );
    expect(result.comparison.delta).toBeCloseTo(
      result.comparison.meanA - result.comparison.meanB,
      10,
    );
    // The wider chat budget cannot keep less than the narrower profile here.
    expect(result.comparison.meanA).toBeGreaterThanOrEqual(result.comparison.meanB);
    expect(result.comparison.winsB).toBe(0);
    expect(result.runA.promptVersions.scenario).toBe('chat');
    expect(result.runB.promptVersions.scenario).toBe('morning_plan');
    expect(result.runA.promptVersions.scoring).toBe('budget_ground_truth_v1');
    expect(result.runB.promptVersions.scoring).toBe('budget_ground_truth_v1');
    expect(result.runA.passRate).toBeGreaterThanOrEqual(result.runB.passRate);
    // Hard rules stay in the ground truth: no reward for exceeding the
    // per-subject cap or for injecting weak memories.
    const byCase = new Map(result.comparison.cases.map((item) => [item.caseId, item]));
    expect(byCase.get('MI-03')?.passedA).toBe(true);
    expect(byCase.get('MI-03')?.passedB).toBe(true);
    expect(byCase.get('MI-02')?.passedA).toBe(true);
    expect(byCase.get('MI-02')?.passedB).toBe(true);
  });

  it('rejects A/B for sets without a budget comparison', async () => {
    const store = await seeded();
    const set = await store.getSetByName('goal_entry');
    if (set === null) throw new Error('missing goal_entry set');
    await expect(runEvalAb(store, set, { agentVersion: 'test' })).rejects.toThrow(/memory_inject/);
  });
});
