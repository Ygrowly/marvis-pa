import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { EveningReviewProvider, MorningPlanProvider } from './dispatch-providers.js';
import { SqliteDispatchRepository } from './dispatch-store.js';
import { ProactiveScheduler } from './proactive-scheduler.js';
import { SqliteProactiveRepository } from './proactive-store.js';
import { type ProactiveTriggerDefinition, V1_TRIGGERS } from './proactive-timing.js';

const NOW = Date.parse('2026-12-08T04:00:00.000Z');
const dbs: DatabaseSync[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function setup(): { repo: SqliteDispatchRepository } {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  return { repo: new SqliteDispatchRepository(db, { now: () => NOW }) };
}

function trigger(id: string): ProactiveTriggerDefinition {
  const found = V1_TRIGGERS.find((entry) => entry.id === id);
  if (found === undefined) {
    throw new Error(`missing trigger ${id}`);
  }
  return found;
}

function addItem(repo: SqliteDispatchRepository, description: string, category = 'work') {
  return repo.addItem({
    description,
    category: category as 'work' | 'life',
    estimatedMinutes: 20,
    prewrittenObstacle: 'Phone',
  });
}

function closedPlan(repo: SqliteDispatchRepository, date: string): string {
  const item = addItem(repo, `closed ${date}`);
  const detail = repo.generatePlan({ date });
  if (detail === null) throw new Error('expected a plan');
  repo.confirmPlan(detail.plan.id);
  repo.closePlan({
    planId: detail.plan.id,
    items: [{ itemId: item.id, status: 'done', actualMinutes: 20, obstacleHit: 'yes' }],
  });
  return detail.plan.id;
}

describe('MorningPlanProvider', () => {
  it('returns no content when the pool has no eligible items', async () => {
    const { repo } = setup();
    const provider = new MorningPlanProvider(repo);
    const payloads = await provider.prepare({
      trigger: trigger('morning_plan'),
      date: '2026-12-08',
      now: NOW,
    });
    expect(payloads).toEqual([]);
    expect(repo.getPlanByDate('2026-12-08')).toBeNull();
  });

  it('generates and confirms a draft plan before pushing it', async () => {
    const { repo } = setup();
    addItem(repo, 'Write report');
    addItem(repo, 'Buy groceries', 'life');
    const provider = new MorningPlanProvider(repo);

    const payloads = await provider.prepare({
      trigger: trigger('morning_plan'),
      date: '2026-12-08',
      now: NOW,
    });
    expect(payloads).toHaveLength(1);
    const plan = repo.getPlanByDate('2026-12-08');
    expect(plan?.plan.status).toBe('confirmed');
    expect(payloads[0]).toMatchObject({
      contentRef: plan?.plan.id,
      dedupeSuffix: plan?.plan.id,
    });
    expect(payloads[0]?.summary).toContain('2 件');
    expect(payloads[0]?.summary).toContain('Write report');
  });

  it('confirms an existing draft without regenerating', async () => {
    const { repo } = setup();
    addItem(repo, 'Write report');
    const draft = repo.generatePlan({ date: '2026-12-08' });
    if (draft === null) throw new Error('expected a plan');

    const provider = new MorningPlanProvider(repo);
    const payloads = await provider.prepare({
      trigger: trigger('morning_plan'),
      date: '2026-12-08',
      now: NOW,
    });
    const after = repo.getPlanByDate('2026-12-08');
    expect(after?.plan.id).toBe(draft.plan.id);
    expect(after?.plan.status).toBe('confirmed');
    expect(payloads[0]?.contentRef).toBe(draft.plan.id);
  });

  it('does not push a closed plan', async () => {
    const { repo } = setup();
    closedPlan(repo, '2026-12-08');
    const provider = new MorningPlanProvider(repo);
    const payloads = await provider.prepare({
      trigger: trigger('morning_plan'),
      date: '2026-12-08',
      now: NOW,
    });
    expect(payloads).toEqual([]);
  });
});

describe('EveningReviewProvider', () => {
  it('pushes one payload per confirmed, unclosed plan due today or earlier', async () => {
    const { repo } = setup();
    addItem(repo, 'Yesterday task');
    const okYesterday = repo.generatePlan({ date: '2026-12-07' });
    if (okYesterday === null) throw new Error('expected a plan');
    repo.confirmPlan(okYesterday.plan.id);

    addItem(repo, 'Today task');
    const today = repo.generatePlan({ date: '2026-12-08' });
    if (today === null) throw new Error('expected a plan');
    repo.confirmPlan(today.plan.id);

    addItem(repo, 'Tomorrow draft');
    repo.generatePlan({ date: '2026-12-09' });

    closedPlan(repo, '2026-12-06');

    const provider = new EveningReviewProvider(repo);
    const payloads = await provider.prepare({
      trigger: trigger('evening_review'),
      date: '2026-12-08',
      now: NOW,
    });
    expect(payloads.map((payload) => payload.dedupeSuffix)).toEqual([
      today.plan.id,
      okYesterday.plan.id,
    ]);
    expect(payloads[0]?.summary).toContain('2026-12-08');
    expect(payloads[0]?.summary).toContain('1 件');
    expect(payloads[0]?.contentRef).toBe(today.plan.id);
  });

  it('returns no content when nothing is open', async () => {
    const { repo } = setup();
    const provider = new EveningReviewProvider(repo);
    const payloads = await provider.prepare({
      trigger: trigger('evening_review'),
      date: '2026-12-08',
      now: NOW,
    });
    expect(payloads).toEqual([]);
  });
});

describe('dispatch providers under the proactive routine cap', () => {
  it("keeps today's evening review when a morning message already spent a slot", async () => {
    const db = openGatewayDatabase(':memory:');
    dbs.push(db);
    const at = (year: number, month: number, day: number, hour: number, minute: number): number =>
      new Date(year, month - 1, day, hour, minute).getTime();
    let clock = at(2026, 12, 8, 9, 0);
    const dispatch = new SqliteDispatchRepository(db, { now: () => clock });
    const proactive = new SqliteProactiveRepository(db, { now: () => clock });
    proactive.seedDefaultAuthorizations();

    addItem(dispatch, 'Yesterday task');
    const yesterday = dispatch.generatePlan({ date: '2026-12-07' });
    if (yesterday === null) throw new Error('expected a plan');
    dispatch.confirmPlan(yesterday.plan.id);

    addItem(dispatch, 'Today task');
    const today = dispatch.generatePlan({ date: '2026-12-08' });
    if (today === null) throw new Error('expected a plan');
    dispatch.confirmPlan(today.plan.id);

    const scheduler = new ProactiveScheduler({
      store: proactive,
      providers: {
        morning_plan: new MorningPlanProvider(dispatch),
        evening_review: new EveningReviewProvider(dispatch),
      },
      now: () => clock,
    });

    await scheduler.runOnce(clock);
    const morning = proactive.inbox(clock, 20, []);
    expect(morning.map((message) => message.category)).toEqual(['morning_plan']);

    clock = at(2026, 12, 8, 21, 30);
    await scheduler.runOnce(clock);
    const evening = proactive
      .inbox(clock, 20, [])
      .filter((message) => message.category === 'evening_review');
    expect(evening.map((message) => message.contentRef)).toEqual([today.plan.id]);

    const rows = db
      .prepare(
        `SELECT dedupe_key, status, skip_reason FROM push_log
         WHERE trigger_id = 'evening_review' ORDER BY created_at, rowid`,
      )
      .all() as unknown as Array<{
      dedupe_key: string;
      status: string;
      skip_reason: string | null;
    }>;
    expect(
      rows.some((row) => row.status === 'delivered' && row.dedupe_key.includes(today.plan.id)),
    ).toBe(true);
    expect(
      rows.some(
        (row) => row.skip_reason === 'frequency' && row.dedupe_key.includes(yesterday.plan.id),
      ),
    ).toBe(true);
  });
});
