import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { SqliteDispatchRepository } from './dispatch-store.js';
import { handleRpc, RPC_ERROR_CODES } from './rpc.js';

const dbs: DatabaseSync[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function deps(): { dispatch: SqliteDispatchRepository } {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  return { dispatch: new SqliteDispatchRepository(db) };
}

function request(method: string, params?: unknown, id: string | number = 'req-1') {
  return {
    jsonrpc: '2.0',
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

interface ApiItem {
  id: string;
  description: string;
  category: string;
  status: string;
  estimated_minutes: number | null;
  is_most_important: boolean;
  plan_id: string | null;
}

interface ApiPlan {
  id: string;
  plan_date: string;
  status: string;
  capacity: string;
  capacity_minutes: number | null;
}

async function addItem(
  dispatch: SqliteDispatchRepository,
  input: Record<string, unknown>,
): Promise<ApiItem> {
  return resultOf<{ item: ApiItem }>(
    await handleRpc(request('dispatch.item_add', input), { dispatch }),
  ).item;
}

async function generatePlan(
  dispatch: SqliteDispatchRepository,
  params: Record<string, unknown> = {},
): Promise<{ plan: ApiPlan | null; items: ApiItem[]; generated: boolean }> {
  return resultOf(await handleRpc(request('dispatch.plan_generate', params), { dispatch }));
}

describe('dispatch RPC', () => {
  it('reports the dispatch surface unavailable without a repository', async () => {
    const response = await handleRpc(request('dispatch.item_list'), {});
    expect(errorOf(response).code).toBe(RPC_ERROR_CODES.dispatchUnavailable);
  });

  it('adds, lists, updates, and drops items', async () => {
    const { dispatch } = deps();
    const added = await addItem(dispatch, {
      description: 'Write the report',
      category: 'work',
      estimated_minutes: 30,
      prewritten_obstacle: 'Chat notifications',
    });
    expect(added).toMatchObject({
      description: 'Write the report',
      category: 'work',
      status: 'pool',
      estimated_minutes: 30,
      plan_id: null,
    });

    const listed = resultOf<{ items: ApiItem[] }>(
      await handleRpc(request('dispatch.item_list', { status: 'pool' }), { dispatch }),
    );
    expect(listed.items.map((item) => item.id)).toEqual([added.id]);
    // Every item_list param is optional, so a bare call must work too.
    const bare = resultOf<{ items: ApiItem[] }>(
      await handleRpc({ jsonrpc: '2.0', id: 'bare', method: 'dispatch.item_list' }, { dispatch }),
    );
    expect(bare.items.map((item) => item.id)).toEqual([added.id]);

    const updated = resultOf<{ item: ApiItem }>(
      await handleRpc(request('dispatch.item_update', { id: added.id, category: 'learning' }), {
        dispatch,
      }),
    );
    expect(updated.item.category).toBe('learning');

    const dropped = resultOf<{ item: ApiItem }>(
      await handleRpc(request('dispatch.item_drop', { id: added.id }), { dispatch }),
    );
    expect(dropped.item.status).toBe('dropped');

    expect(
      errorOf(
        await handleRpc(request('dispatch.item_add', { description: 'x', category: 'chore' }), {
          dispatch,
        }),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(await handleRpc(request('dispatch.item_list', { status: 'nope' }), { dispatch }))
        .code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(
        await handleRpc(request('dispatch.item_update', { id: added.id, category: 'work' }), {
          dispatch,
        }),
      ).code,
    ).toBe(RPC_ERROR_CODES.dispatchState);
  });

  it('generates, fetches, confirms, and closes a plan', async () => {
    const { dispatch } = deps();
    const first = await addItem(dispatch, {
      description: 'Task A',
      category: 'work',
      estimated_minutes: 20,
      prewritten_obstacle: 'Phone',
    });
    const second = await addItem(dispatch, {
      description: 'Task B',
      category: 'life',
      estimated_minutes: 20,
      prewritten_obstacle: 'Errands',
    });

    const generated = await generatePlan(dispatch, { date: '2026-12-08', capacity: 'low' });
    expect(generated.generated).toBe(true);
    expect(generated.plan).toMatchObject({
      plan_date: '2026-12-08',
      status: 'draft',
      capacity: 'low',
      capacity_minutes: 60,
    });
    const plan = generated.plan;
    if (plan === null) throw new Error('expected a plan');
    expect(generated.items).toHaveLength(2);
    expect(generated.items.filter((item) => item.is_most_important)).toHaveLength(1);

    const fetched = resultOf<{ plan: ApiPlan | null; items: ApiItem[] }>(
      await handleRpc(request('dispatch.plan_get', { date: '2026-12-08' }), { dispatch }),
    );
    expect(fetched.plan?.id).toBe(plan.id);

    expect(
      errorOf(
        await handleRpc(request('dispatch.plan_get', { id: plan.id, date: '2026-12-08' }), {
          dispatch,
        }),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(await handleRpc(request('dispatch.plan_get', { id: 'missing' }), { dispatch })).code,
    ).toBe(RPC_ERROR_CODES.dispatchNotFound);
    expect(
      errorOf(
        await handleRpc(request('dispatch.plan_generate', { date: '2026-12-08' }), { dispatch }),
      ).code,
    ).toBe(RPC_ERROR_CODES.dispatchState);

    const retiered = resultOf<{ plan: ApiPlan }>(
      await handleRpc(request('dispatch.plan_update', { id: plan.id, capacity: 'high' }), {
        dispatch,
      }),
    );
    expect(retiered.plan.capacity).toBe('high');
    expect(retiered.plan.capacity_minutes).toBe(180);

    const confirmed = resultOf<{ plan: ApiPlan }>(
      await handleRpc(request('dispatch.plan_confirm', { id: plan.id }), { dispatch }),
    );
    expect(confirmed.plan.status).toBe('confirmed');

    const overdue = resultOf<{ plans: Array<{ plan: ApiPlan }> }>(
      await handleRpc(request('dispatch.plan_overdue', { date: '2026-12-08' }), { dispatch }),
    );
    expect(overdue.plans.map((entry) => entry.plan.id)).toEqual([plan.id]);

    const closed = resultOf<{ plan: ApiPlan; items: ApiItem[] }>(
      await handleRpc(
        request('dispatch.plan_close', {
          id: plan.id,
          items: [
            {
              item_id: first.id,
              status: 'done',
              actual_minutes: 25,
              obstacle_hit: 'yes',
            },
            {
              item_id: second.id,
              status: 'missed',
              actual_minutes: 0,
              obstacle_hit: 'no',
            },
          ],
        }),
        { dispatch },
      ),
    );
    expect(closed.plan.status).toBe('closed');
    expect(closed.items.every((item) => item.status !== 'pending')).toBe(true);

    expect(
      errorOf(
        await handleRpc(request('dispatch.plan_close', { id: plan.id, items: [] }), { dispatch }),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(
        await handleRpc(
          request('dispatch.plan_close', {
            id: plan.id,
            items: [
              {
                item_id: first.id,
                status: 'done',
                actual_minutes: 10,
                obstacle_hit: 'maybe',
              },
            ],
          }),
          { dispatch },
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
  });

  it('carries over a missed item and reports stats', async () => {
    const { dispatch } = deps();
    const item = await addItem(dispatch, {
      description: 'Task A',
      category: 'work',
      estimated_minutes: 20,
      prewritten_obstacle: 'Phone',
    });
    const generated = await generatePlan(dispatch, { date: '2026-12-08' });
    const plan = generated.plan;
    if (plan === null) throw new Error('expected a plan');
    await handleRpc(request('dispatch.plan_confirm', { id: plan.id }), { dispatch });
    await handleRpc(
      request('dispatch.plan_close', {
        id: plan.id,
        items: [
          {
            item_id: item.id,
            status: 'missed',
            actual_minutes: 0,
            obstacle_hit: 'no',
          },
        ],
      }),
      { dispatch },
    );

    const carried = resultOf<{
      item: ApiItem & { carryover_count: number; carryover_of: string | null };
      flagged: boolean;
    }>(await handleRpc(request('dispatch.item_carryover', { id: item.id }), { dispatch }));
    expect(carried.flagged).toBe(false);
    expect(carried.item).toMatchObject({
      status: 'pool',
      plan_id: null,
      carryover_count: 1,
      carryover_of: item.id,
    });
    // Retrying carryover on the same source must not duplicate the task.
    expect(
      errorOf(await handleRpc(request('dispatch.item_carryover', { id: item.id }), { dispatch }))
        .code,
    ).toBe(RPC_ERROR_CODES.dispatchState);
    expect(
      errorOf(
        await handleRpc(request('dispatch.item_carryover', { id: carried.item.id }), { dispatch }),
      ).code,
    ).toBe(RPC_ERROR_CODES.dispatchState);

    const stats = resultOf<{
      plans: number;
      items: { done: number; partial: number; missed: number };
      estimate_total: number;
      actual_total: number;
      obstacle_hit_rate: number | null;
    }>(
      await handleRpc(request('dispatch.stats', { from: '2026-12-08', to: '2026-12-08' }), {
        dispatch,
      }),
    );
    expect(stats).toMatchObject({
      plans: 1,
      items: { done: 0, partial: 0, missed: 1 },
      estimate_total: 20,
      actual_total: 0,
      obstacle_hit_rate: 0,
    });

    expect(
      errorOf(await handleRpc(request('dispatch.stats', { from: '2026-12-08' }), { dispatch }))
        .code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(
        await handleRpc(request('dispatch.stats', { from: 'bad', to: '2026-12-08' }), {
          dispatch,
        }),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
  });
});
