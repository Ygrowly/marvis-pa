import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import {
  type AddDispatchItemInput,
  type DispatchAssessment,
  type DispatchItemRecord,
  DispatchNotFoundError,
  DispatchStateError,
  DispatchValidationError,
  SqliteDispatchRepository,
} from './dispatch-store.js';
import { localDateKey } from './proactive-timing.js';

const NOW = Date.parse('2026-12-08T04:00:00.000Z');
const dbs: DatabaseSync[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function setup(): {
  db: DatabaseSync;
  repo: SqliteDispatchRepository;
  clock: { value: number };
} {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  const clock = { value: NOW };
  const repo = new SqliteDispatchRepository(db, { now: () => clock.value });
  return { db, repo, clock };
}

function addItem(
  repo: SqliteDispatchRepository,
  clock: { value: number },
  input: AddDispatchItemInput,
): DispatchItemRecord {
  // Advance the injected clock so created_at ordering is deterministic.
  clock.value += 1_000;
  return repo.addItem(input);
}

function seedMainObstacle(db: DatabaseSync): void {
  const created = '2026-12-01T00:00:00.000Z';
  db.prepare(
    `INSERT INTO goals (id, title, deadline, target_metric, verifiable_action, status,
       created_at, updated_at)
     VALUES ('g1', 'Goal', '2027-01-01', 'metric', 'action', 'active', ?, ?)`,
  ).run(created, created);
  db.prepare(
    `INSERT INTO obstacles (id, goal_id, description, is_main, status, created_at, updated_at)
     VALUES ('o1', 'g1', 'Main obstacle', 1, 'open', ?, ?)`,
  ).run(created, created);
  db.prepare(
    `INSERT INTO strategies (id, goal_id, obstacle_id, description, status, created_at, updated_at)
     VALUES ('s1', 'g1', 'o1', 'Strategy', 'active', ?, ?)`,
  ).run(created, created);
}

function planInput(input: Partial<AddDispatchItemInput> & { description: string }) {
  return {
    category: 'work' as const,
    estimatedMinutes: 10,
    prewrittenObstacle: 'Distraction',
    ...input,
  };
}

function assessment(
  itemId: string,
  status: 'done' | 'partial' | 'missed',
  actualMinutes = 10,
  obstacleHit: 'yes' | 'partial' | 'no' = 'yes',
): DispatchAssessment {
  return { itemId, status, actualMinutes, obstacleHit };
}

describe('SqliteDispatchRepository pool', () => {
  it('adds pool items with defaults and validates input', () => {
    const { repo, clock } = setup();
    const item = addItem(repo, clock, { description: '  Buy milk  ' });
    expect(item).toMatchObject({
      description: 'Buy milk',
      category: 'other',
      status: 'pool',
      planId: null,
      isMostImportant: false,
      estimatedMinutes: null,
      carryoverCount: 0,
    });

    expect(() => repo.addItem({ description: '   ' })).toThrow(DispatchValidationError);
    expect(() => repo.addItem({ description: 'x'.repeat(501) })).toThrow(DispatchValidationError);
    expect(() =>
      repo.addItem({ description: 'ok', category: 'chore' as unknown as 'work' }),
    ).toThrow(DispatchValidationError);
    expect(() => repo.addItem({ description: 'ok', estimatedMinutes: 0 })).toThrow(
      DispatchValidationError,
    );
    expect(() => repo.addItem({ description: 'ok', estimatedMinutes: 1_441 })).toThrow(
      DispatchValidationError,
    );
  });

  it('updates and drops pool items only', () => {
    const { repo, clock } = setup();
    const item = addItem(repo, clock, { description: 'Task' });
    const updated = repo.updateItem(item.id, {
      description: 'Task v2',
      category: 'learning',
      estimatedMinutes: 25,
      prewrittenObstacle: 'Phone',
      note: 'note',
    });
    expect(updated).toMatchObject({
      description: 'Task v2',
      category: 'learning',
      estimatedMinutes: 25,
      prewrittenObstacle: 'Phone',
      note: 'note',
    });
    expect(repo.updateItem(item.id, {})).toEqual(updated);

    const dropped = repo.dropItem(item.id);
    expect(dropped.status).toBe('dropped');
    expect(() => repo.dropItem(item.id)).toThrow(DispatchStateError);
    expect(() => repo.updateItem(item.id, { description: 'x' })).toThrow(DispatchStateError);
    expect(() => repo.updateItem('missing', { description: 'x' })).toThrow(DispatchNotFoundError);
  });

  it('lists items by status and plan', () => {
    const { repo, clock } = setup();
    const poolItem = addItem(repo, clock, { description: 'pool' });
    expect(repo.listItems()).toHaveLength(1);
    expect(repo.listItems({ status: 'pool' }).map((entry) => entry.id)).toEqual([poolItem.id]);
    expect(repo.listItems({ status: 'done' })).toEqual([]);
    expect(() => repo.listItems({ limit: 0 })).toThrow(DispatchValidationError);
    expect(() => repo.listItems({ status: 'nope' as unknown as 'pool' })).toThrow(
      DispatchValidationError,
    );
  });
});

describe('SqliteDispatchRepository plan generation', () => {
  it('selects by link priority, caps, and snapshots the main obstacle', () => {
    const { db, repo, clock } = setup();
    seedMainObstacle(db);
    const work = addItem(repo, clock, planInput({ description: 'work' }));
    const project = addItem(
      repo,
      clock,
      planInput({
        description: 'project',
        category: 'project',
        goalId: 'g1',
        strategyId: 's1',
        estimatedMinutes: 30,
      }),
    );
    const issue = addItem(repo, clock, planInput({ description: 'issue', issueId: 'issue-1' }));
    const interest = addItem(
      repo,
      clock,
      planInput({ description: 'interest', category: 'learning', estimatedMinutes: 60 }),
    );

    const detail = repo.generatePlan({ date: '2026-12-08', capacity: 'normal' });
    expect(detail).not.toBeNull();
    if (detail === null) {
      throw new Error('expected a plan');
    }
    expect(detail.plan).toMatchObject({
      planDate: '2026-12-08',
      status: 'draft',
      capacity: 'normal',
      capacityMinutes: 120,
      mainObstacleId: 'o1',
    });
    const ids = detail.items.map((item) => item.id);
    expect(new Set(ids)).toEqual(new Set([project.id, issue.id, work.id]));
    expect(ids).not.toContain(interest.id);
    const mostImportant = detail.items.filter((item) => item.isMostImportant);
    expect(mostImportant).toHaveLength(1);
    expect(mostImportant[0]?.id).toBe(project.id);
    expect(mostImportant[0]?.mostImportantReason).toBeNull();
    expect(detail.items.every((item) => item.status === 'pending')).toBe(true);
  });

  it('prefers a main-obstacle strategy over another strategy', () => {
    const { db, repo, clock } = setup();
    seedMainObstacle(db);
    db.prepare(
      `INSERT INTO obstacles (id, goal_id, description, is_main, status, created_at, updated_at)
       VALUES ('o2', 'g1', 'Other obstacle', 0, 'open', '2026-12-01T00:00:00.000Z',
               '2026-12-01T00:00:00.000Z')`,
    ).run();
    db.prepare(
      `INSERT INTO strategies (id, goal_id, obstacle_id, description, status, created_at, updated_at)
       VALUES ('s2', 'g1', 'o2', 'Other strategy', 'active', '2026-12-01T00:00:00.000Z',
               '2026-12-01T00:00:00.000Z')`,
    ).run();
    const otherStrategy = addItem(
      repo,
      clock,
      planInput({ description: 'other', strategyId: 's2' }),
    );
    const mainStrategy = addItem(repo, clock, planInput({ description: 'main', strategyId: 's1' }));

    const detail = repo.generatePlan({ date: '2026-12-08', capacityMinutes: 10 });
    expect(detail?.items.map((item) => item.id)).toEqual([mainStrategy.id]);
    expect(detail?.items.map((item) => item.id)).not.toContain(otherStrategy.id);
  });

  it('breaks ties by created_at', () => {
    const { repo, clock } = setup();
    const older = addItem(repo, clock, planInput({ description: 'older' }));
    const newer = addItem(repo, clock, planInput({ description: 'newer' }));
    const detail = repo.generatePlan({ date: '2026-12-08', capacityMinutes: 10 });
    expect(detail?.items.map((item) => item.id)).toEqual([older.id]);
    expect(detail?.items.map((item) => item.id)).not.toContain(newer.id);
  });

  it('enforces category caps', () => {
    {
      const { repo, clock } = setup();
      for (const description of ['w1', 'w2', 'w3']) {
        addItem(repo, clock, planInput({ description }));
      }
      const detail = repo.generatePlan({ date: '2026-12-08' });
      expect(detail?.items).toHaveLength(2);
    }
    {
      const { repo, clock } = setup();
      for (const description of ['l1', 'l2']) {
        addItem(repo, clock, planInput({ description, category: 'life' }));
      }
      const detail = repo.generatePlan({ date: '2026-12-08' });
      expect(detail?.items).toHaveLength(1);
      expect(detail?.items[0]?.mostImportantReason).toBe('无目标线条目，按优先级选出的要事');
    }
    {
      const { repo, clock } = setup();
      for (const description of ['i1', 'i2']) {
        addItem(repo, clock, planInput({ description, category: 'learning' }));
      }
      const detail = repo.generatePlan({ date: '2026-12-08' });
      expect(detail?.items).toHaveLength(1);
      expect(detail?.items[0]?.mostImportantReason).toBe('无目标线条目，按优先级选出的要事');
    }
  });

  it('skips ineligible items and returns null when nothing qualifies', () => {
    const { repo, clock } = setup();
    const eligible = addItem(
      repo,
      clock,
      planInput({ description: 'project', category: 'project', issueId: 'issue-1' }),
    );
    addItem(repo, clock, planInput({ description: 'other', category: 'other' }));
    addItem(repo, clock, { description: 'no estimate', category: 'work' });
    addItem(repo, clock, { description: 'no obstacle', category: 'work', estimatedMinutes: 10 });
    addItem(repo, clock, planInput({ description: 'project without link', category: 'project' }));

    const detail = repo.generatePlan({ date: '2026-12-08' });
    expect(detail?.items.map((item) => item.id)).toEqual([eligible.id]);

    const empty = setup();
    addItem(empty.repo, empty.clock, { description: 'only other', category: 'other' });
    expect(empty.repo.generatePlan({ date: '2026-12-08' })).toBeNull();
    expect(empty.repo.getPlanByDate('2026-12-08')).toBeNull();
  });

  it('rejects a second plan for the same date', () => {
    const { repo, clock } = setup();
    addItem(repo, clock, planInput({ description: 'task' }));
    repo.generatePlan({ date: '2026-12-08' });
    expect(() => repo.generatePlan({ date: '2026-12-08' })).toThrow(DispatchStateError);
    expect(() => repo.generatePlan({ date: 'not-a-date' })).toThrow(DispatchValidationError);
  });

  it('defaults the plan date to the injected clock local day', () => {
    const { repo, clock } = setup();
    addItem(repo, clock, planInput({ description: 'task' }));
    const detail = repo.generatePlan();
    expect(detail?.plan.planDate).toBe(localDateKey(NOW));
  });
});

describe('SqliteDispatchRepository plan state machine', () => {
  function planWithItems(repo: SqliteDispatchRepository, clock: { value: number }) {
    addItem(repo, clock, planInput({ description: 'a' }));
    addItem(repo, clock, planInput({ description: 'b' }));
    const detail = repo.generatePlan({ date: '2026-12-08' });
    if (detail === null) {
      throw new Error('expected a plan');
    }
    return detail;
  }

  it('moves draft -> confirmed -> closed and refuses regressions', () => {
    const { repo, clock } = setup();
    const detail = planWithItems(repo, clock);
    expect(() =>
      repo.closePlan({
        planId: detail.plan.id,
        items: detail.items.map((item) => assessment(item.id, 'done')),
      }),
    ).toThrow(DispatchStateError);

    const confirmed = repo.confirmPlan(detail.plan.id);
    expect(confirmed.plan.status).toBe('confirmed');
    expect(repo.confirmPlan(detail.plan.id).plan.status).toBe('confirmed');

    const closed = repo.closePlan({
      planId: detail.plan.id,
      items: detail.items.map((item) => assessment(item.id, 'done')),
    });
    expect(closed.plan.status).toBe('closed');
    expect(closed.plan.closedAt).not.toBeNull();
    expect(() => repo.confirmPlan(detail.plan.id)).toThrow(DispatchStateError);
    expect(() =>
      repo.closePlan({
        planId: detail.plan.id,
        items: detail.items.map((item) => assessment(item.id, 'done')),
      }),
    ).toThrow(DispatchStateError);
    expect(() => repo.updatePlan(detail.plan.id, { capacity: 'high' })).toThrow(DispatchStateError);
    expect(() => repo.getPlan('missing')).toThrow(DispatchNotFoundError);
  });

  it('lists only confirmed plans due today or earlier', () => {
    const { repo, clock } = setup();
    addItem(repo, clock, planInput({ description: 'd06' }));
    const p06 = repo.generatePlan({ date: '2026-12-06' });
    if (p06 === null) throw new Error('missing plan');
    repo.confirmPlan(p06.plan.id);
    repo.closePlan({
      planId: p06.plan.id,
      items: p06.items.map((item) => assessment(item.id, 'done')),
    });

    addItem(repo, clock, planInput({ description: 'd07' }));
    const p07 = repo.generatePlan({ date: '2026-12-07' });
    if (p07 === null) throw new Error('missing plan');
    repo.confirmPlan(p07.plan.id);

    addItem(repo, clock, planInput({ description: 'd08' }));
    const p08 = repo.generatePlan({ date: '2026-12-08' });
    if (p08 === null) throw new Error('missing plan');
    repo.confirmPlan(p08.plan.id);

    addItem(repo, clock, planInput({ description: 'd09' }));
    repo.generatePlan({ date: '2026-12-09' });

    const open = repo.listOpenPlans('2026-12-08');
    expect(open.map((entry) => entry.plan.planDate)).toEqual(['2026-12-07', '2026-12-08']);
  });

  it('updates capacity only while the plan is open', () => {
    const { repo, clock } = setup();
    const detail = planWithItems(repo, clock);
    const updated = repo.updatePlan(detail.plan.id, { capacity: 'low', capacityMinutes: 90 });
    expect(updated.plan.capacity).toBe('low');
    expect(updated.plan.capacityMinutes).toBe(90);
    // Changing the tier alone moves the minute budget to the tier default.
    const retiered = repo.updatePlan(detail.plan.id, { capacity: 'high' });
    expect(retiered.plan.capacity).toBe('high');
    expect(retiered.plan.capacityMinutes).toBe(180);
    expect(() => repo.updatePlan(detail.plan.id, { capacity: 'huge' as unknown as 'low' })).toThrow(
      DispatchValidationError,
    );
    expect(() => repo.updatePlan('missing', { capacity: 'low' })).toThrow(DispatchNotFoundError);
  });
});

describe('SqliteDispatchRepository close', () => {
  function confirmedPlan(repo: SqliteDispatchRepository, clock: { value: number }) {
    addItem(repo, clock, planInput({ description: 'a' }));
    addItem(repo, clock, planInput({ description: 'b' }));
    const detail = repo.generatePlan({ date: '2026-12-08' });
    if (detail === null) throw new Error('expected a plan');
    repo.confirmPlan(detail.plan.id);
    return detail;
  }

  it('requires a full, valid three-check assessment', () => {
    const { repo, clock } = setup();
    const detail = confirmedPlan(repo, clock);
    const [first, second] = detail.items;
    if (first === undefined || second === undefined) throw new Error('missing items');

    expect(() =>
      repo.closePlan({ planId: detail.plan.id, items: [assessment(first.id, 'done')] }),
    ).toThrow(DispatchValidationError);
    expect(() =>
      repo.closePlan({
        planId: detail.plan.id,
        items: [assessment(first.id, 'done'), assessment(first.id, 'missed')],
      }),
    ).toThrow(DispatchValidationError);
    expect(() =>
      repo.closePlan({
        planId: detail.plan.id,
        items: [assessment(first.id, 'done'), assessment('missing', 'done')],
      }),
    ).toThrow(DispatchValidationError);
    expect(() =>
      repo.closePlan({
        planId: detail.plan.id,
        items: [assessment(first.id, 'pool' as unknown as 'done'), assessment(second.id, 'done')],
      }),
    ).toThrow(DispatchValidationError);
    expect(() =>
      repo.closePlan({
        planId: detail.plan.id,
        items: [assessment(first.id, 'done', -1), assessment(second.id, 'done')],
      }),
    ).toThrow(DispatchValidationError);
    expect(() =>
      repo.closePlan({
        planId: detail.plan.id,
        items: [
          { ...assessment(first.id, 'done'), obstacleHit: 'maybe' as unknown as 'yes' },
          assessment(second.id, 'done'),
        ],
      }),
    ).toThrow(DispatchValidationError);
  });

  it('writes each assessment back to its item', () => {
    const { repo, clock } = setup();
    const detail = confirmedPlan(repo, clock);
    const [first, second] = detail.items;
    if (first === undefined || second === undefined) throw new Error('missing items');
    const closed = repo.closePlan({
      planId: detail.plan.id,
      items: [
        assessment(first.id, 'partial', 5, 'partial'),
        assessment(second.id, 'missed', 0, 'no'),
      ],
    });
    const byId = new Map(closed.items.map((item) => [item.id, item]));
    expect(byId.get(first.id)).toMatchObject({
      status: 'partial',
      actualMinutes: 5,
      obstacleHit: 'partial',
    });
    expect(byId.get(second.id)).toMatchObject({
      status: 'missed',
      actualMinutes: 0,
      obstacleHit: 'no',
    });
  });
});

describe('SqliteDispatchRepository carryover', () => {
  it('copies partial/missed items into the pool and flags repeats', () => {
    const { repo, clock } = setup();
    addItem(repo, clock, planInput({ description: 'a', estimatedMinutes: 30 }));
    addItem(repo, clock, planInput({ description: 'b' }));
    addItem(repo, clock, planInput({ description: 'c', category: 'life' }));
    const day1 = repo.generatePlan({ date: '2026-12-08' });
    if (day1 === null) throw new Error('expected a plan');
    repo.confirmPlan(day1.plan.id);
    const items = new Map(day1.items.map((item) => [item.description, item]));
    const a = items.get('a');
    const b = items.get('b');
    const c = items.get('c');
    if (a === undefined || b === undefined || c === undefined) throw new Error('missing items');
    repo.closePlan({
      planId: day1.plan.id,
      items: [
        assessment(a.id, 'partial', 10, 'partial'),
        assessment(b.id, 'missed', 0, 'no'),
        assessment(c.id, 'done'),
      ],
    });

    const carried = repo.carryover(a.id);
    expect(carried.flagged).toBe(false);
    expect(carried.item).toMatchObject({
      description: 'a',
      category: 'work',
      estimatedMinutes: 30,
      prewrittenObstacle: 'Distraction',
      status: 'pool',
      planId: null,
      carryoverCount: 1,
      carryoverOf: a.id,
      source: 'carryover',
    });
    expect(repo.getItem(a.id)).toMatchObject({ status: 'partial', actualMinutes: 10 });
    // Retrying carryover must not duplicate the task.
    expect(() => repo.carryover(a.id)).toThrow(DispatchStateError);
    expect(() => repo.carryover(c.id)).toThrow(DispatchStateError);
    expect(() => repo.carryover(carried.item.id)).toThrow(DispatchStateError);

    const day2 = repo.generatePlan({ date: '2026-12-09' });
    if (day2 === null) throw new Error('expected a plan');
    expect(day2.items.map((item) => item.id)).toEqual([carried.item.id]);
    repo.confirmPlan(day2.plan.id);
    repo.closePlan({
      planId: day2.plan.id,
      items: [assessment(carried.item.id, 'partial', 5, 'yes')],
    });
    const again = repo.carryover(carried.item.id);
    expect(again.flagged).toBe(true);
    expect(again.item.carryoverCount).toBe(2);
    expect(again.item.carryoverOf).toBe(carried.item.id);
    expect(() => repo.carryover(carried.item.id)).toThrow(DispatchStateError);
  });
});

describe('SqliteDispatchRepository stats', () => {
  it('aggregates items, minutes, obstacle hits, and the most important item', () => {
    const { repo, clock } = setup();
    addItem(repo, clock, planInput({ description: 'a1', estimatedMinutes: 30 }));
    addItem(repo, clock, planInput({ description: 'a2', estimatedMinutes: 20 }));
    const day1 = repo.generatePlan({ date: '2026-12-08' });
    if (day1 === null) throw new Error('expected a plan');
    repo.confirmPlan(day1.plan.id);
    const a1 = day1.items.find((item) => item.description === 'a1');
    const a2 = day1.items.find((item) => item.description === 'a2');
    if (a1 === undefined || a2 === undefined) throw new Error('missing items');
    repo.closePlan({
      planId: day1.plan.id,
      items: [assessment(a1.id, 'done', 40, 'yes'), assessment(a2.id, 'missed', 0, 'no')],
    });

    addItem(repo, clock, planInput({ description: 'b1' }));
    const day2 = repo.generatePlan({ date: '2026-12-09' });
    if (day2 === null) throw new Error('expected a plan');
    repo.confirmPlan(day2.plan.id);
    const b1 = day2.items[0];
    if (b1 === undefined) throw new Error('missing item');
    repo.closePlan({ planId: day2.plan.id, items: [assessment(b1.id, 'partial', 5, 'partial')] });

    expect(repo.stats('2026-12-08', '2026-12-10')).toEqual({
      plans: 2,
      items: { done: 1, partial: 1, missed: 1 },
      estimateTotal: 60,
      actualTotal: 45,
      obstacleHits: { yes: 1, partial: 1, no: 1 },
      obstacleHitRate: 0.333,
      mostImportant: { total: 2, done: 1 },
    });
    expect(repo.stats('2026-12-01', '2026-12-07')).toEqual({
      plans: 0,
      items: { done: 0, partial: 0, missed: 0 },
      estimateTotal: 0,
      actualTotal: 0,
      obstacleHits: { yes: 0, partial: 0, no: 0 },
      obstacleHitRate: null,
      mostImportant: { total: 0, done: 0 },
    });
    expect(() => repo.stats('bad', '2026-12-10')).toThrow(DispatchValidationError);
  });
});
