import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteCoachGoalsRepository } from './coach-goals-store.js';
import { openGatewayDatabase } from './db.js';
import { SqliteMasteryRepository } from './mastery-store.js';
import { handleRpc, RPC_ERROR_CODES } from './rpc.js';

const START = Date.parse('2026-12-05T00:00:00.000Z');
const dbs: DatabaseSync[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function stores(): {
  coach: SqliteCoachGoalsRepository;
  mastery: SqliteMasteryRepository;
} {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  return {
    coach: new SqliteCoachGoalsRepository(db, { now: () => START }),
    mastery: new SqliteMasteryRepository(db, { now: () => START }),
  };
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

interface GoalPayload {
  id: string;
  status: string;
  current_state: Record<string, unknown> | null;
}

interface ObstaclePayload {
  id: string;
  goal_id: string;
  is_main: boolean;
  week_start: string | null;
}

interface StrategyPayload {
  id: string;
  goal_id: string;
  obstacle_id: string;
  status: string;
}

interface BreakpointPayload {
  id: string;
  goal_id: string;
  current_stage: string;
}

interface SummaryPayload {
  goal: GoalPayload;
  obstacles: ObstaclePayload[];
  strategies: StrategyPayload[];
  mastery: { total: number; breakpoints: BreakpointPayload[] } | null;
}

describe('coach RPC', () => {
  it('runs the goal -> obstacle -> strategy -> breakpoint -> summary chain', async () => {
    const { coach, mastery } = stores();
    const deps = { coach, mastery };

    const goal = resultOf<GoalPayload>(
      await handleRpc(
        request('coach.goal_create', {
          title: '闭卷讲清 RAG',
          deadline: '2026-12-31',
          target_metric: '10 次无脚本对话',
          verifiable_action: '提交录音自评',
          current_state: { focusHours: 6 },
        }),
        deps,
      ),
    );
    expect(goal.status).toBe('draft');
    expect(goal.current_state).toEqual({ focusHours: 6 });

    const active = resultOf<GoalPayload>(
      await handleRpc(
        request('coach.goal_update', { id: goal.id, patch: { status: 'active' } }),
        deps,
      ),
    );
    expect(active.status).toBe('active');

    const obstacle = resultOf<ObstaclePayload>(
      await handleRpc(
        request('coach.obstacle_add', { goal_id: goal.id, description: '有资料但没练' }),
        deps,
      ),
    );
    const main = resultOf<ObstaclePayload>(
      await handleRpc(request('coach.obstacle_select_main', { obstacle_id: obstacle.id }), deps),
    );
    expect(main.is_main).toBe(true);
    expect(main.week_start).toBe('2026-11-30');

    const strategy = resultOf<StrategyPayload>(
      await handleRpc(
        request('coach.strategy_add', {
          goal_id: goal.id,
          obstacle_id: obstacle.id,
          description: '闭卷讲 + 对照改错',
          dose: '3 次/周 × 2 周',
          review_date: '2026-12-15',
        }),
        deps,
      ),
    );
    expect(strategy.status).toBe('proposed');

    const proposed = resultOf<{ breakpoint: BreakpointPayload; obstacle_id: string | null }>(
      await handleRpc(
        request('coach.breakpoint_propose', {
          goal_id: goal.id,
          title: 'RAG 三段机制',
          profile_id: 'technical',
          obstacle_id: obstacle.id,
        }),
        deps,
      ),
    );
    expect(proposed.breakpoint.goal_id).toBe(goal.id);
    expect(proposed.breakpoint.current_stage).toBe('K0');
    expect(proposed.obstacle_id).toBe(obstacle.id);

    const summary = resultOf<SummaryPayload>(
      await handleRpc(request('coach.summary', { goal_id: goal.id }), deps),
    );
    expect(summary.goal.id).toBe(goal.id);
    expect(summary.obstacles.map((item) => item.id)).toEqual([obstacle.id]);
    expect(summary.strategies.map((item) => item.id)).toEqual([strategy.id]);
    expect(summary.mastery?.total).toBe(1);
    expect(summary.mastery?.breakpoints[0]?.id).toBe(proposed.breakpoint.id);
  });

  it('maps not-found, validation, and state errors to stable codes', async () => {
    const { coach } = stores();
    const deps = { coach };

    expect(
      errorOf(await handleRpc(request('coach.goal_get', { id: 'goal-missing' }), deps)).code,
    ).toBe(RPC_ERROR_CODES.coachNotFound);

    expect(
      errorOf(
        await handleRpc(
          request('coach.goal_create', {
            title: '缺指标',
            deadline: '2026-12-31',
            verifiable_action: '提交',
          }),
          deps,
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);

    for (let index = 0; index < 3; index += 1) {
      resultOf(
        await handleRpc(
          request('coach.goal_create', {
            title: `g${index}`,
            deadline: '2026-12-31',
            target_metric: '指标',
            verifiable_action: '动作',
            status: 'active',
          }),
          deps,
        ),
      );
    }
    expect(
      errorOf(
        await handleRpc(
          request('coach.goal_create', {
            title: 'g4',
            deadline: '2026-12-31',
            target_metric: '指标',
            verifiable_action: '动作',
            status: 'active',
          }),
          deps,
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.coachState);
  });

  it('returns masteryUnavailable when breakpoint_propose has no mastery repo', async () => {
    const { coach } = stores();
    const goal = resultOf<GoalPayload>(
      await handleRpc(
        request('coach.goal_create', {
          title: '目标',
          deadline: '2026-12-31',
          target_metric: '指标',
          verifiable_action: '动作',
        }),
        { coach },
      ),
    );
    expect(
      errorOf(
        await handleRpc(
          request('coach.breakpoint_propose', {
            goal_id: goal.id,
            title: '断点',
            profile_id: 'technical',
          }),
          { coach },
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.masteryUnavailable);
  });

  it('rejects breakpoint proposals for terminal goals, foreign obstacles, or missing profiles', async () => {
    const { coach, mastery } = stores();
    const deps = { coach, mastery };
    const goalA = resultOf<GoalPayload>(
      await handleRpc(
        request('coach.goal_create', {
          title: '目标 A',
          deadline: '2026-12-31',
          target_metric: '指标',
          verifiable_action: '动作',
        }),
        deps,
      ),
    );
    const goalB = resultOf<GoalPayload>(
      await handleRpc(
        request('coach.goal_create', {
          title: '目标 B',
          deadline: '2026-12-31',
          target_metric: '指标',
          verifiable_action: '动作',
        }),
        deps,
      ),
    );
    const obstacleA = resultOf<ObstaclePayload>(
      await handleRpc(
        request('coach.obstacle_add', { goal_id: goalA.id, description: '障碍 A' }),
        deps,
      ),
    );
    resultOf(
      await handleRpc(
        request('coach.goal_update', { id: goalA.id, patch: { status: 'active' } }),
        deps,
      ),
    );
    resultOf(
      await handleRpc(
        request('coach.goal_update', { id: goalA.id, patch: { status: 'achieved' } }),
        deps,
      ),
    );

    expect(
      errorOf(
        await handleRpc(
          request('coach.breakpoint_propose', {
            goal_id: goalA.id,
            title: '终态目标的断点',
            profile_id: 'technical',
          }),
          deps,
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.coachState);

    expect(
      errorOf(
        await handleRpc(
          request('coach.breakpoint_propose', {
            goal_id: goalB.id,
            title: '错挂断点',
            profile_id: 'technical',
            obstacle_id: obstacleA.id,
          }),
          deps,
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.coachNotFound);

    expect(
      errorOf(
        await handleRpc(
          request('coach.breakpoint_propose', {
            goal_id: goalB.id,
            title: '缺 profile 的断点',
            profile_id: 'missing-profile',
          }),
          deps,
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.masteryNotFound);
  });
});
