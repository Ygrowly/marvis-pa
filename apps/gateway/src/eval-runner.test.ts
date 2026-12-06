import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { runEvalAb, runEvalSet } from './eval-runner.js';
import {
  ensureEvalSeedSets,
  GOAL_ENTRY_CASES,
  MEMORY_INJECT_CASES,
  type SeedSetDefinition,
} from './eval-seed.js';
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

  it('bumps the seed version only when content changes', async () => {
    const db = openGatewayDatabase(':memory:');
    dbs.push(db);
    const store = new SqliteEvalRepository(db);
    const seed = (topic: string, passRule = 'topic matches'): SeedSetDefinition => ({
      name: 'memory_inject',
      cases: [{ id: 'seed-case', input: { topic }, expected: { topic } }],
      rubric: { pass_rule: passRule },
    });

    expect(await ensureEvalSeedSets(store, [seed('a')])).toEqual({ created: 1 });
    expect((await store.getSetByName('memory_inject'))?.version).toBe(1);
    expect(await ensureEvalSeedSets(store, [seed('a')])).toEqual({ created: 0 });
    // Key order must not count as a content change.
    expect(
      await ensureEvalSeedSets(store, [
        {
          rubric: { pass_rule: 'topic matches' },
          cases: [{ expected: { topic: 'a' }, id: 'seed-case', input: { topic: 'a' } }],
          name: 'memory_inject',
        },
      ]),
    ).toEqual({ created: 0 });

    expect(await ensureEvalSeedSets(store, [seed('b')])).toEqual({ created: 1 });
    const latest = await store.getSetByName('memory_inject');
    expect(latest?.version).toBe(2);
    expect(latest?.cases[0]?.input).toEqual({ topic: 'b' });
    expect((await store.getSetByName('memory_inject', 1))?.cases[0]?.input).toEqual({
      topic: 'a',
    });
    expect(await ensureEvalSeedSets(store, [seed('b')])).toEqual({ created: 0 });

    expect(await ensureEvalSeedSets(store, [seed('b', 'topic equals')])).toEqual({ created: 1 });
    expect((await store.getSetByName('memory_inject'))?.version).toBe(3);
    expect(await ensureEvalSeedSets(store, [seed('b', 'topic equals')])).toEqual({ created: 0 });
  });

  it('serializes concurrent seed calls', async () => {
    const db = openGatewayDatabase(':memory:');
    dbs.push(db);
    const store = new SqliteEvalRepository(db);
    const seed: SeedSetDefinition = {
      name: 'memory_inject',
      cases: [{ id: 'seed-case', input: { topic: 'a' }, expected: { topic: 'a' } }],
      rubric: { pass_rule: 'topic matches' },
    };

    const [first, second] = await Promise.all([
      ensureEvalSeedSets(store, [seed]),
      ensureEvalSeedSets(store, [seed]),
    ]);

    expect(first.created + second.created).toBe(1);
    expect(await store.listSets('memory_inject')).toHaveLength(1);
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

  it('scores a memory_inject scenario override against budget ground truth', async () => {
    const store = await seeded();
    const set = await store.getSetByName('memory_inject');
    if (set === null) throw new Error('missing memory_inject set');
    const run = await runEvalSet(store, set, { agentVersion: 'test', scenario: 'morning_plan' });
    expect(run.promptVersions.scoring).toBe('budget_ground_truth_v1');
    expect(run.promptVersions.scenario).toBe('morning_plan');
    expect(run.passRate).toBeCloseTo(9 / 13, 10);
    expect(run.results.filter((result) => !result.passed).map((result) => result.caseId)).toEqual([
      'MI-07',
      'MI-08',
      'MI-09',
      'MI-13',
    ]);
    // Pinned memories still inject correctly and must not be penalized by the
    // subject cap or the relevance threshold.
    const mi04 = run.results.find((result) => result.caseId === 'MI-04');
    expect(mi04?.passed).toBe(true);
    const mi04Actual = (mi04?.actual as { memory_ids?: readonly string[] } | undefined)?.memory_ids;
    expect(mi04Actual).toContain('m-pin');
  });

  it('does not count pinned memories against the subject cap in A/B ground truth', async () => {
    const db = openGatewayDatabase(':memory:');
    dbs.push(db);
    const store = new SqliteEvalRepository(db);
    const set = await store.createSet({
      name: 'memory_inject',
      cases: [
        {
          id: 'pinned-subject',
          input: {
            query: 'q',
            memories: [
              {
                id: 'pin',
                content: 'pinned contract',
                relevance: 0.9,
                pinned: true,
                subject: 'project:p1',
              },
              { id: 'm2', content: 'normal two', relevance: 0.8, subject: 'project:p1' },
              { id: 'm3', content: 'normal three', relevance: 0.7, subject: 'project:p1' },
            ],
            expected_ids: ['pin', 'm2', 'm3'],
          },
          expected: { expected_ids: ['pin', 'm2', 'm3'] },
        },
      ],
    });
    const result = await runEvalAb(store, set, { agentVersion: 'test' });
    expect(result.comparison.cases[0]?.passedA).toBe(true);
    expect(result.comparison.cases[0]?.passedB).toBe(true);
    expect(result.comparison.cases[0]?.scoreA).toBe(1);
    expect(result.comparison.cases[0]?.scoreB).toBe(1);
  });

  it('keeps agent-pinned memories inside the subject cap in A/B ground truth', async () => {
    const db = openGatewayDatabase(':memory:');
    dbs.push(db);
    const store = new SqliteEvalRepository(db);
    const set = await store.createSet({
      name: 'memory_inject',
      cases: [
        {
          id: 'agent-pinned-subject',
          input: {
            query: 'q',
            memories: [
              {
                id: 'pin',
                content: 'agent pinned',
                relevance: 0.9,
                pinned: true,
                authority: 'agent',
                subject: 'project:p1',
              },
              { id: 'm2', content: 'normal two', relevance: 0.8, subject: 'project:p1' },
              { id: 'm3', content: 'normal three', relevance: 0.7, subject: 'project:p1' },
            ],
            expected_ids: ['pin', 'm2'],
          },
          expected: { expected_ids: ['pin', 'm2'] },
        },
      ],
    });
    const result = await runEvalAb(store, set, { agentVersion: 'test' });
    expect(result.comparison.cases[0]?.passedA).toBe(true);
    expect(result.comparison.cases[0]?.passedB).toBe(true);
    // The injector only promotes user-authority pinned memories to the contract
    // block; an agent-pinned memory is a normal search hit under the subject cap.
    const actual = (
      result.runA.results[0]?.actual as { memory_ids?: readonly string[] } | undefined
    )?.memory_ids;
    expect(actual).toContain('pin');
    expect(actual).toContain('m2');
    expect(actual).not.toContain('m3');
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
