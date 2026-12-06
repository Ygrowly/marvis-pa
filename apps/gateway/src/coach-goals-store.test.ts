import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CoachNotFoundError,
  CoachStateError,
  CoachValidationError,
  type CreateGoalInput,
  SqliteCoachGoalsRepository,
  weekStartOf,
} from './coach-goals-store.js';
import { openGatewayDatabase } from './db.js';

const START = Date.parse('2026-12-05T00:00:00.000Z');
const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function harness(): { db: DatabaseSync; repo: SqliteCoachGoalsRepository } {
  const db = openGatewayDatabase(':memory:');
  databases.push(db);
  const repo = new SqliteCoachGoalsRepository(db, { now: () => START });
  return { db, repo };
}

function goalInput(overrides: Partial<CreateGoalInput> = {}): CreateGoalInput {
  return {
    title: '闭卷讲清 RAG',
    deadline: '2026-12-31',
    targetMetric: '10 次无脚本对话，录音自评 ≥4/5',
    verifiableAction: '完成 10 次对话 + 提交录音自评',
    ...overrides,
  };
}

describe('SqliteCoachGoalsRepository goals', () => {
  it('creates a draft goal and parses current_state', async () => {
    const { repo } = harness();
    const goal = await repo.createGoal(
      goalInput({ currentState: { focusHours: 6, mastery: { RAG: 'K1' } } }),
    );

    expect(goal.id).toMatch(/^goal-/);
    expect(goal.status).toBe('draft');
    expect(goal.deadline).toBe('2026-12-31');
    expect(goal.currentState).toEqual({ focusHours: 6, mastery: { RAG: 'K1' } });
    expect(goal.createdAt).toBe('2026-12-05T00:00:00.000Z');
    expect(goal.updatedAt).toBe(goal.createdAt);
  });

  it('rejects missing, blank, or invalid required fields', async () => {
    const { repo } = harness();
    await expect(repo.createGoal(goalInput({ title: '   ' }))).rejects.toBeInstanceOf(
      CoachValidationError,
    );
    await expect(repo.createGoal(goalInput({ deadline: '2026-02-30' }))).rejects.toBeInstanceOf(
      CoachValidationError,
    );
    await expect(
      repo.createGoal(goalInput({ status: 'paused' as 'draft' })),
    ).rejects.toBeInstanceOf(CoachValidationError);
  });

  it('allows at most three active goals on create and update', async () => {
    const { repo } = harness();
    const first = await repo.createGoal(goalInput({ title: 'g1', status: 'active' }));
    await repo.createGoal(goalInput({ title: 'g2', status: 'active' }));
    await repo.createGoal(goalInput({ title: 'g3', status: 'active' }));
    const draft = await repo.createGoal(goalInput({ title: 'g4' }));

    await expect(
      repo.createGoal(goalInput({ title: 'g5', status: 'active' })),
    ).rejects.toBeInstanceOf(CoachStateError);
    await expect(repo.updateGoal(draft.id, { status: 'active' })).rejects.toBeInstanceOf(
      CoachStateError,
    );
    await repo.updateGoal(draft.id, { status: 'paused' });
    await expect(repo.updateGoal(draft.id, { status: 'active' })).rejects.toBeInstanceOf(
      CoachStateError,
    );

    await repo.updateGoal(first.id, { status: 'achieved' });
    const fourth = await repo.updateGoal(draft.id, { status: 'active' });
    expect(fourth.status).toBe('active');
  });

  it('enforces the goal status machine', async () => {
    const { repo } = harness();
    const goal = await repo.createGoal(goalInput());

    await expect(repo.updateGoal(goal.id, { status: 'achieved' })).rejects.toBeInstanceOf(
      CoachStateError,
    );
    const active = await repo.updateGoal(goal.id, { status: 'active' });
    expect(active.status).toBe('active');
    const achieved = await repo.updateGoal(goal.id, { status: 'achieved' });
    expect(achieved.status).toBe('achieved');
    await expect(repo.updateGoal(goal.id, { status: 'active' })).rejects.toBeInstanceOf(
      CoachStateError,
    );
    await expect(repo.updateGoal(goal.id, { title: '改终态目标' })).rejects.toBeInstanceOf(
      CoachStateError,
    );
    await expect(repo.addObstacle(goal.id, '太懒')).rejects.toBeInstanceOf(CoachStateError);
  });

  it('lists by status and returns a goal detail with children', async () => {
    const { repo } = harness();
    const draft = await repo.createGoal(goalInput({ title: 'draft goal' }));
    const active = await repo.createGoal(goalInput({ title: 'active goal', status: 'active' }));
    const obstacle = await repo.addObstacle(active.id, '有资料但没练');
    await repo.addStrategy({
      goalId: active.id,
      obstacleId: obstacle.id,
      description: '每个断点闭卷讲 + 对照改错',
      dose: '3 次/周 × 2 周',
      reviewDate: '2026-12-15',
    });

    expect((await repo.listGoals()).map((goal) => goal.id).sort()).toEqual(
      [draft.id, active.id].sort(),
    );
    expect((await repo.listGoals({ status: 'active' })).map((goal) => goal.id)).toEqual([
      active.id,
    ]);

    const detail = await repo.getGoalDetail(active.id);
    expect(detail.goal.id).toBe(active.id);
    expect(detail.obstacles.map((item) => item.id)).toEqual([obstacle.id]);
    expect(detail.strategies).toHaveLength(1);
    expect(detail.strategies[0]?.reviewDate).toBe('2026-12-15');
  });

  it('rejects unknown goals', async () => {
    const { repo } = harness();
    await expect(repo.getGoalDetail('goal-missing')).rejects.toBeInstanceOf(CoachNotFoundError);
  });
});

describe('SqliteCoachGoalsRepository obstacles and strategies', () => {
  it('keeps exactly one main obstacle globally and defaults week_start to Monday', async () => {
    const { repo } = harness();
    const goalA = await repo.createGoal(goalInput({ title: 'A' }));
    const goalB = await repo.createGoal(goalInput({ title: 'B' }));
    const first = await repo.addObstacle(goalA.id, '障碍 A');
    const second = await repo.addObstacle(goalB.id, '障碍 B');

    const selectedFirst = await repo.selectMainObstacle(first.id);
    expect(selectedFirst.isMain).toBe(true);
    expect(selectedFirst.weekStart).toBe(weekStartOf(new Date(START)));
    expect(selectedFirst.weekStart).toBe('2026-11-30');

    await repo.selectMainObstacle(second.id);
    const detailA = await repo.getGoalDetail(goalA.id);
    const detailB = await repo.getGoalDetail(goalB.id);
    expect(detailA.obstacles[0]?.isMain).toBe(false);
    expect(detailB.obstacles[0]?.isMain).toBe(true);
    expect(detailB.obstacles[0]?.weekStart).toBe('2026-11-30');
  });

  it('rejects a resolved obstacle as main', async () => {
    const { db, repo } = harness();
    const goal = await repo.createGoal(goalInput());
    const obstacle = await repo.addObstacle(goal.id, '已解决');
    db.prepare("UPDATE obstacles SET status = 'resolved' WHERE id = ?").run(obstacle.id);

    await expect(repo.selectMainObstacle(obstacle.id)).rejects.toBeInstanceOf(CoachStateError);
  });

  it('rejects a strategy whose obstacle belongs to another goal', async () => {
    const { repo } = harness();
    const goalA = await repo.createGoal(goalInput({ title: 'A' }));
    const goalB = await repo.createGoal(goalInput({ title: 'B' }));
    const obstacle = await repo.addObstacle(goalA.id, '障碍 A');

    await expect(
      repo.addStrategy({
        goalId: goalB.id,
        obstacleId: obstacle.id,
        description: '错挂策略',
      }),
    ).rejects.toBeInstanceOf(CoachStateError);
  });

  it('rejects a strategy on a resolved obstacle', async () => {
    const { db, repo } = harness();
    const goal = await repo.createGoal(goalInput());
    const obstacle = await repo.addObstacle(goal.id, '已解决');
    db.prepare("UPDATE obstacles SET status = 'resolved' WHERE id = ?").run(obstacle.id);

    await expect(
      repo.addStrategy({
        goalId: goal.id,
        obstacleId: obstacle.id,
        description: '无效策略',
      }),
    ).rejects.toBeInstanceOf(CoachStateError);
  });

  it('validates dates on strategies', async () => {
    const { repo } = harness();
    const goal = await repo.createGoal(goalInput());
    const obstacle = await repo.addObstacle(goal.id, '障碍');

    await expect(
      repo.addStrategy({
        goalId: goal.id,
        obstacleId: obstacle.id,
        description: '策略',
        startDate: '2026-13-01',
      }),
    ).rejects.toBeInstanceOf(CoachValidationError);
  });
});
