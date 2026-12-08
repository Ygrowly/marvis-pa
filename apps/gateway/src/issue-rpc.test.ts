import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { SqliteDispatchRepository } from './dispatch-store.js';
import { SqliteIssueRepository } from './issue-store.js';
import { handleRpc, RPC_ERROR_CODES } from './rpc.js';

const NOW = new Date(2026, 11, 8, 9, 0, 0).getTime();
const dbs: DatabaseSync[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

interface Deps {
  issues: SqliteIssueRepository;
  dispatch: SqliteDispatchRepository;
}

function deps(): Deps {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  const dispatch = new SqliteDispatchRepository(db, { now: () => NOW });
  return { issues: new SqliteIssueRepository(db, dispatch, { now: () => NOW }), dispatch };
}

function request(method: string, params?: unknown, id: string | number = 'req-1') {
  return {
    jsonrpc: '2.0' as const,
    id,
    method,
    ...(params === undefined ? {} : { params }),
  };
}

function resultOf<T>(response: Awaited<ReturnType<typeof handleRpc>>): T {
  if ('error' in response) {
    throw new Error(`RPC failed: ${response.error.message}`);
  }
  return response.result as T;
}

function errorOf(response: Awaited<ReturnType<typeof handleRpc>>): {
  code: number;
  message: string;
} {
  if (!('error' in response)) {
    throw new Error('expected an RPC error');
  }
  return response.error;
}

interface ApiIssue {
  id: string;
  title: string;
  title_key: string;
  status: string;
  occurrence_count: number;
  is_complex: boolean;
  is_stuck: boolean;
  diagnosis: {
    triage: string;
    route: string | null;
    procrastination_cause: string | null;
  } | null;
  root_causes: unknown;
  success_condition: string | null;
  current_solution_id: string | null;
  follow_ups: Array<{ outcome: string; solution_id: string | null; evidence_refs: string[] }>;
  follow_up_at: string | null;
}

interface ApiSolution {
  id: string;
  status: string;
  dose: string | null;
  follow_up_at: string | null;
  result_note: string | null;
}

function solution(index: number) {
  return {
    description: `Solution ${index}`,
    first_step: `First step ${index}`,
    expected_effect: `Effect ${index}`,
    cost: `Cost ${index}`,
    success_signal: `Signal ${index}`,
    ruled_out_if_fail: `Ruled out ${index}`,
  };
}

async function createIssue(
  issues: SqliteIssueRepository,
  title = '面试被追问项目分工时卡壳',
): Promise<ApiIssue> {
  return resultOf<{ issue: ApiIssue }>(
    await handleRpc(request('issue.create', { title, source_type: 'user', source_ref: 'cli' }), {
      issues,
    }),
  ).issue;
}

describe('issue RPC', () => {
  it('reports the issue surface unavailable without a repository', async () => {
    const response = await handleRpc(request('issue.list'), {});
    expect(errorOf(response).code).toBe(RPC_ERROR_CODES.issueUnavailable);
  });

  it('creates, deduplicates, lists, and fetches issues', async () => {
    const { issues } = deps();
    const first = await createIssue(issues);
    expect(first).toMatchObject({
      title_key: '面试被追问项目分工时卡壳',
      status: 'open',
      occurrence_count: 1,
      is_complex: false,
    });

    const second = resultOf<{ issue: ApiIssue; deduplicated: boolean }>(
      await handleRpc(
        request('issue.create', {
          title: '  面试被追问项目分工时卡壳  ',
          source_type: 'user',
          source_ref: 'cli',
          evidence_refs: ['review:1'],
        }),
        { issues },
      ),
    );
    expect(second.deduplicated).toBe(true);
    expect(second.issue.id).toBe(first.id);
    expect(second.issue.occurrence_count).toBe(2);
    expect(second.issue.is_complex).toBe(true);

    const listed = resultOf<{ issues: ApiIssue[] }>(
      await handleRpc(request('issue.list', { status: 'open' }), { issues }),
    );
    expect(listed.issues.map((issue) => issue.id)).toEqual([first.id]);

    const detail = resultOf<{ issue: ApiIssue; solutions: ApiSolution[] }>(
      await handleRpc(request('issue.get', { id: first.id }), { issues }),
    );
    expect(detail.issue.id).toBe(first.id);
    expect(detail.solutions).toEqual([]);

    expect(errorOf(await handleRpc(request('issue.get', { id: 'missing' }), { issues })).code).toBe(
      RPC_ERROR_CODES.issueNotFound,
    );
    expect(
      errorOf(
        await handleRpc(
          request('issue.create', {
            title: '我这个人就是不行',
            source_type: 'user',
            source_ref: 'cli',
          }),
          { issues },
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(
        await handleRpc(
          request('issue.create', { title: 'Observable', source_type: 'nope', source_ref: 'cli' }),
          { issues },
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(await handleRpc(request('issue.list', { status: 'nope' }), { issues })).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(await handleRpc(request('issue.list', { unknown: true }), { issues })).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
  });

  it('runs the deterministic lifecycle through RPC', async () => {
    const { issues, dispatch } = deps();
    const created = await createIssue(issues);
    const diagnosed = resultOf<{ issue: ApiIssue }>(
      await handleRpc(
        request('issue.diagnose', {
          id: created.id,
          triage: 'other',
          attribution: { specific: true, temporary: true, changeable: true },
          procrastination_cause: 'self_deception',
          note: 'Triage note',
        }),
        { issues },
      ),
    ).issue;
    expect(diagnosed.status).toBe('diagnosing');
    expect(diagnosed.diagnosis).toMatchObject({
      triage: 'other',
      procrastination_cause: 'self_deception',
    });

    const added = resultOf<{ solutions: ApiSolution[] }>(
      await handleRpc(
        request('issue.add_solutions', {
          id: created.id,
          solutions: [solution(1), solution(2)],
        }),
        { issues },
      ),
    );
    expect(added.solutions).toHaveLength(2);

    const experimenting = resultOf<{ issue: ApiIssue }>(
      await handleRpc(
        request('issue.select_solution', {
          id: created.id,
          solution_id: added.solutions[0]!.id,
          success_condition: 'Two of three mock answers stay under 30 seconds',
          follow_up_at: '2026-12-15',
          dose: '7 days, 3 attempts',
        }),
        { issues },
      ),
    ).issue;
    expect(experimenting.status).toBe('experimenting');
    expect(experimenting.current_solution_id).toBe(added.solutions[0]!.id);
    expect(experimenting.follow_up_at).toBe('2026-12-15');

    const scheduled = resultOf<{ item: { id: string; issue_id: string; status: string } }>(
      await handleRpc(
        request('issue.schedule', {
          id: created.id,
          estimated_minutes: 20,
          prewritten_obstacle: 'Talking about boundaries drifts',
        }),
        { issues },
      ),
    );
    expect(scheduled.item).toMatchObject({
      issue_id: created.id,
      status: 'pool',
    });
    expect(dispatch.listItems({ status: 'pool' }).map((item) => item.id)).toEqual([
      scheduled.item.id,
    ]);

    const continued = resultOf<{ issue: ApiIssue }>(
      await handleRpc(
        request('issue.follow_up', {
          id: created.id,
          outcome: 'continue',
          note: 'Dose not complete',
          follow_up_at: '2026-12-18',
        }),
        { issues },
      ),
    ).issue;
    expect(continued.follow_up_at).toBe('2026-12-18');
    expect(continued.follow_ups).toMatchObject([
      { outcome: 'continue', solution_id: added.solutions[0]!.id },
    ]);

    const next = resultOf<{ issue: ApiIssue }>(
      await handleRpc(
        request('issue.follow_up', {
          id: created.id,
          outcome: 'next_solution',
          note: 'Ruled out: the script did not survive follow-up questions',
        }),
        { issues },
      ),
    ).issue;
    expect(next.status).toBe('diagnosing');
    expect(next.current_solution_id).toBeNull();

    const second = resultOf<{ issue: ApiIssue }>(
      await handleRpc(
        request('issue.select_solution', {
          id: created.id,
          solution_id: added.solutions[1]!.id,
          success_condition: 'Two of three mock answers stay under 30 seconds',
          follow_up_at: '2026-12-20',
          dose: '7 days, 3 attempts',
        }),
        { issues },
      ),
    ).issue;
    expect(second.status).toBe('experimenting');

    const resolved = resultOf<{ issue: ApiIssue }>(
      await handleRpc(
        request('issue.follow_up', {
          id: created.id,
          outcome: 'resolved',
          note: 'Two mock answers stayed under 30 seconds',
          evidence_refs: ['dispatch:item-1'],
        }),
        { issues },
      ),
    ).issue;
    expect(resolved.status).toBe('resolved');
    expect(resolved.follow_ups.at(-1)).toMatchObject({
      outcome: 'resolved',
      evidence_refs: ['dispatch:item-1'],
    });

    const detail = resultOf<{ issue: ApiIssue; solutions: ApiSolution[] }>(
      await handleRpc(request('issue.get', { id: created.id }), { issues }),
    );
    expect(detail.solutions.map((entry) => entry.status)).toEqual(['ruled_out', 'worked']);
  });

  it('maps state and validation errors to 4xxx / -32602', async () => {
    const { issues } = deps();
    const created = await createIssue(issues);

    expect(
      errorOf(
        await handleRpc(
          request('issue.add_solutions', { id: created.id, solutions: [solution(1)] }),
          { issues },
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.issueState);

    await handleRpc(request('issue.diagnose', { id: created.id, triage: 'other' }), { issues });
    const added = resultOf<{ solutions: ApiSolution[] }>(
      await handleRpc(
        request('issue.add_solutions', { id: created.id, solutions: [solution(1)] }),
        { issues },
      ),
    );
    await handleRpc(
      request('issue.select_solution', {
        id: created.id,
        solution_id: added.solutions[0]!.id,
        success_condition: 'x',
        follow_up_at: '2026-12-15',
        dose: '7 days',
      }),
      { issues },
    );

    expect(
      errorOf(
        await handleRpc(request('issue.diagnose', { id: created.id, triage: 'other' }), { issues }),
      ).code,
    ).toBe(RPC_ERROR_CODES.issueState);
    expect(
      errorOf(
        await handleRpc(request('issue.diagnose', { id: created.id, triage: 'other', nope: 1 }), {
          issues,
        }),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(
        await handleRpc(request('issue.diagnose', { id: created.id, is_complex: 'yes' }), {
          issues,
        }),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(
        await handleRpc(
          request('issue.add_solutions', {
            id: created.id,
            solutions: [{ description: 'missing the rest' }],
          }),
          { issues },
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(
        await handleRpc(
          request('issue.follow_up', { id: created.id, outcome: 'nope', note: 'x' }),
          { issues },
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(
        await handleRpc(
          request('issue.create', {
            title: 'x',
            source_type: 'user',
            source_ref: 'cli',
            evidence_refs: 'nope',
          }),
          {
            issues,
          },
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);

    const dropped = resultOf<{ issue: ApiIssue }>(
      await handleRpc(
        request('issue.close', { id: created.id, outcome: 'dropped', note: 'Not reproducible' }),
        { issues },
      ),
    ).issue;
    expect(dropped.status).toBe('dropped');
    expect(
      errorOf(
        await handleRpc(
          request('issue.close', { id: created.id, outcome: 'dropped', note: 'Again' }),
          { issues },
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.issueState);
  });

  it('serves due experiments and aggregate stats', async () => {
    const { issues } = deps();
    const created = await createIssue(issues);
    await handleRpc(request('issue.diagnose', { id: created.id, triage: 'other' }), { issues });
    const added = resultOf<{ solutions: ApiSolution[] }>(
      await handleRpc(
        request('issue.add_solutions', { id: created.id, solutions: [solution(1)] }),
        { issues },
      ),
    );
    await handleRpc(
      request('issue.select_solution', {
        id: created.id,
        solution_id: added.solutions[0]!.id,
        success_condition: 'x',
        follow_up_at: '2026-12-15',
        dose: '7 days',
      }),
      { issues },
    );

    const early = resultOf<{ issues: ApiIssue[] }>(
      await handleRpc(request('issue.due', { date: '2026-12-14' }), { issues }),
    );
    expect(early.issues).toEqual([]);
    const onTime = resultOf<{ issues: Array<{ issue: ApiIssue; overdue: boolean }> }>(
      await handleRpc(request('issue.due', { date: '2026-12-15' }), { issues }),
    );
    expect(onTime.issues).toHaveLength(1);
    expect(onTime.issues[0]?.issue.id).toBe(created.id);
    expect(onTime.issues[0]?.overdue).toBe(false);
    const late = resultOf<{ issues: Array<{ issue: ApiIssue; overdue: boolean }> }>(
      await handleRpc(request('issue.due', { date: '2026-12-16' }), { issues }),
    );
    expect(late.issues[0]?.overdue).toBe(true);

    const stats = resultOf<{
      issues: Record<string, number | null>;
      solutions: Record<string, number>;
      by_source: Record<string, number>;
    }>(
      await handleRpc(request('issue.stats', { from: '2026-12-01', to: '2026-12-31' }), {
        issues,
      }),
    );
    expect(stats.issues).toMatchObject({ total: 1, experimenting: 1 });
    expect(stats.solutions).toMatchObject({ total: 1, trying: 1 });
    expect(stats.by_source.user).toBe(1);
    expect(
      errorOf(
        await handleRpc(request('issue.stats', { from: '2026-12-31', to: '2026-12-01' }), {
          issues,
        }),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
  });
});
