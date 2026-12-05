import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { SqliteEvalRepository } from './eval-store.js';
import { handleRpc, RPC_ERROR_CODES } from './rpc.js';

const dbs: ReturnType<typeof openGatewayDatabase>[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function store(): SqliteEvalRepository {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  return new SqliteEvalRepository(db);
}

function request(method: string, params?: unknown) {
  return {
    jsonrpc: '2.0',
    id: 'req-1',
    method,
    ...(params === undefined ? {} : { params }),
  };
}

function resultOf<T>(response: Awaited<ReturnType<typeof handleRpc>>): T {
  if ('error' in response) throw new Error(`RPC failed: ${response.error.message}`);
  return response.result as T;
}

function errorOf(response: Awaited<ReturnType<typeof handleRpc>>): {
  code: number;
  message: string;
} {
  if (!('error' in response)) throw new Error('expected an RPC error');
  return response.error;
}

interface SetSummary {
  id: string;
  name: string;
  version: number;
  case_count: number;
}

interface RunPayload {
  id: string;
  set_id: string;
  set_version: number;
  agent_version: string;
  results: Array<{ caseId: string; passed: boolean }>;
  pass_rate: number;
  score: number | null;
}

describe('eval RPC', () => {
  it('seeds, lists, gets, runs, and lists runs', async () => {
    const evalRepo = store();
    const deps = { eval: evalRepo };
    expect(resultOf<{ created: number }>(await handleRpc(request('eval.seed', {}), deps))).toEqual({
      created: 2,
    });
    expect(resultOf<{ created: number }>(await handleRpc(request('eval.seed', {}), deps))).toEqual({
      created: 0,
    });

    const sets = resultOf<SetSummary[]>(await handleRpc(request('eval.set_list', {}), deps));
    expect(sets.map((set) => set.name)).toEqual(['goal_entry', 'memory_inject']);
    expect(sets.every((set) => set.case_count > 0)).toBe(true);

    const detail = resultOf<SetSummary & { cases: unknown[] }>(
      await handleRpc(request('eval.set_get', { name: 'goal_entry', version: 1 }), deps),
    );
    expect(detail.case_count).toBe(12);
    expect(detail.cases).toHaveLength(12);

    const run = resultOf<RunPayload>(
      await handleRpc(request('eval.run', { name: 'goal_entry', agent_version: 'test' }), deps),
    );
    expect(run.pass_rate).toBe(1);
    expect(run.results).toHaveLength(12);
    expect(run.agent_version).toBe('test');

    const runs = resultOf<RunPayload[]>(await handleRpc(request('eval.run_list', {}), deps));
    expect(runs.map((item) => item.id)).toEqual([run.id]);
    const bySet = resultOf<RunPayload[]>(
      await handleRpc(request('eval.run_list', { set_id: run.set_id }), deps),
    );
    expect(bySet).toHaveLength(1);
  });

  it('runs the memory_inject A/B comparison', async () => {
    const evalRepo = store();
    const deps = { eval: evalRepo };
    resultOf(await handleRpc(request('eval.seed', {}), deps));
    const result = resultOf<{
      run_a: RunPayload;
      run_b: RunPayload;
      comparison: {
        scenarioA: string;
        scenarioB: string;
        meanA: number;
        meanB: number;
        delta: number;
        winsB: number;
      };
    }>(await handleRpc(request('eval.ab', { agent_version: 'test' }), deps));
    expect(result.comparison.scenarioA).toBe('chat');
    expect(result.comparison.scenarioB).toBe('morning_plan');
    expect(result.comparison.winsB).toBe(0);
    expect(result.comparison.delta).toBeCloseTo(
      result.comparison.meanA - result.comparison.meanB,
      10,
    );
    expect(result.run_a.id).not.toBe(result.run_b.id);
  });

  it('maps missing sets, invalid params, and unavailable eval to stable codes', async () => {
    const evalRepo = store();
    const deps = { eval: evalRepo };
    expect(errorOf(await handleRpc(request('eval.set_get', { name: 'missing' }), deps)).code).toBe(
      RPC_ERROR_CODES.evalNotFound,
    );
    expect(
      errorOf(await handleRpc(request('eval.set_get', { name: 'goal_entry' }), deps)).code,
    ).toBe(RPC_ERROR_CODES.evalNotFound);
    expect(errorOf(await handleRpc(request('eval.run', { name: 'goal_entry' }), deps)).code).toBe(
      RPC_ERROR_CODES.invalidParams,
    );
    expect(
      errorOf(
        await handleRpc(
          request('eval.run', { name: 'goal_entry', agent_version: 'v', x: 1 }),
          deps,
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    resultOf(await handleRpc(request('eval.seed', {}), deps));
    expect(
      errorOf(
        await handleRpc(
          request('eval.run', { name: 'goal_entry', agent_version: 'v', scenario: 'chat' }),
          deps,
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(
        await handleRpc(
          request('eval.run', { name: 'goal_entry', agent_version: 'v', model: 'deterministic' }),
          deps,
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(errorOf(await handleRpc(request('eval.set_list', undefined), {})).code).toBe(
      RPC_ERROR_CODES.evalUnavailable,
    );
  });

  it('rejects unsupported runners and A/B sets as invalid params', async () => {
    const evalRepo = store();
    const deps = { eval: evalRepo };
    await evalRepo.createSet({
      name: 'custom',
      cases: [{ id: 'c1', input: {}, expected: {} }],
    });
    expect(
      errorOf(await handleRpc(request('eval.run', { name: 'custom', agent_version: 'v' }), deps))
        .code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    resultOf(await handleRpc(request('eval.seed', {}), deps));
    expect(
      errorOf(await handleRpc(request('eval.ab', { name: 'goal_entry', agent_version: 'v' }), deps))
        .code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
  });
});
