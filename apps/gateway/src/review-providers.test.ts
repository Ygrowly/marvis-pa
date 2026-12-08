import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { SqliteDispatchRepository } from './dispatch-store.js';
import { ProactiveScheduler } from './proactive-scheduler.js';
import { SqliteProactiveRepository } from './proactive-store.js';
import { type ProactiveTriggerDefinition, V1_TRIGGERS } from './proactive-timing.js';
import { WeeklyReviewProvider } from './review-providers.js';
import { SqliteReviewRepository } from './review-store.js';

const SATURDAY_9AM = new Date(2026, 11, 12, 9, 0, 0).getTime();
const WEEK_START = '2026-12-05';
const dbs: DatabaseSync[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function setup(): {
  db: DatabaseSync;
  reviews: SqliteReviewRepository;
} {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  const dispatch = new SqliteDispatchRepository(db, { now: () => SATURDAY_9AM });
  return { db, reviews: new SqliteReviewRepository(db, dispatch, { now: () => SATURDAY_9AM }) };
}

function trigger(id: string): ProactiveTriggerDefinition {
  const found = V1_TRIGGERS.find((entry) => entry.id === id);
  if (found === undefined) {
    throw new Error(`missing trigger ${id}`);
  }
  return found;
}

describe('WeeklyReviewProvider', () => {
  it('prepares and sends the completed week, then pushes one summary', async () => {
    const { reviews } = setup();
    reviews.addMistake({
      type: 'careless',
      description: 'Picked easy task',
      cause: 'Chose simple task',
    });
    const provider = new WeeklyReviewProvider(reviews);
    const payloads = await provider.prepare({
      trigger: trigger('weekly_review'),
      date: '2026-12-12',
      now: SATURDAY_9AM,
    });

    expect(payloads).toHaveLength(1);
    const review = reviews.getByWeek(WEEK_START);
    expect(review?.status).toBe('sent');
    expect(review?.sentAt).not.toBeNull();
    expect(payloads[0]).toMatchObject({
      contentRef: review?.id,
      dedupeSuffix: review?.id,
    });
    expect(payloads[0]?.summary).toContain(WEEK_START);
    expect(payloads[0]?.summary).toContain('2026-12-11');
    expect(payloads[0]?.summary).toContain('1 条未消灭错题');
  });

  it('sends an existing draft and keeps an in-progress review', async () => {
    const { reviews } = setup();
    const draft = reviews.prepare({ weekStart: WEEK_START });
    const provider = new WeeklyReviewProvider(reviews);
    const first = await provider.prepare({
      trigger: trigger('weekly_review'),
      date: '2026-12-12',
      now: SATURDAY_9AM,
    });
    expect(first[0]?.contentRef).toBe(draft.id);
    expect(reviews.get(draft.id)?.status).toBe('sent');

    reviews.update(draft.id, { wins: ['started early'] });
    const second = await provider.prepare({
      trigger: trigger('weekly_review'),
      date: '2026-12-12',
      now: SATURDAY_9AM,
    });
    expect(second[0]?.contentRef).toBe(draft.id);
    expect(reviews.get(draft.id)?.status).toBe('in_progress');
  });

  it('records sent_at when an in-progress review is pushed', async () => {
    const { reviews } = setup();
    const draft = reviews.prepare({ weekStart: WEEK_START });
    reviews.update(draft.id, { wins: ['answered early'] });
    const provider = new WeeklyReviewProvider(reviews);
    const payloads = await provider.prepare({
      trigger: trigger('weekly_review'),
      date: '2026-12-12',
      now: SATURDAY_9AM,
    });
    expect(payloads[0]?.contentRef).toBe(draft.id);
    expect(reviews.get(draft.id)).toMatchObject({
      status: 'in_progress',
      sentAt: expect.any(String),
    });
  });

  it('pushes nothing for closed or skipped reviews', async () => {
    const { reviews } = setup();
    const closed = reviews.prepare({ weekStart: WEEK_START });
    reviews.close(closed.id);
    const provider = new WeeklyReviewProvider(reviews);
    expect(
      await provider.prepare({
        trigger: trigger('weekly_review'),
        date: '2026-12-12',
        now: SATURDAY_9AM,
      }),
    ).toEqual([]);

    const skippedSetup = setup();
    const skipped = skippedSetup.reviews.prepare({ weekStart: WEEK_START });
    skippedSetup.reviews.skip(skipped.id, 'travel');
    const skippedProvider = new WeeklyReviewProvider(skippedSetup.reviews);
    expect(
      await skippedProvider.prepare({
        trigger: trigger('weekly_review'),
        date: '2026-12-12',
        now: SATURDAY_9AM,
      }),
    ).toEqual([]);
  });
});

describe('weekly review under the proactive scheduler', () => {
  it('delivers the weekly payload at Saturday 09:00', async () => {
    const { db } = setup();
    const dispatch = new SqliteDispatchRepository(db, { now: () => SATURDAY_9AM });
    const reviews = new SqliteReviewRepository(db, dispatch, { now: () => SATURDAY_9AM });
    const proactive = new SqliteProactiveRepository(db, { now: () => SATURDAY_9AM });
    proactive.seedDefaultAuthorizations();
    const scheduler = new ProactiveScheduler({
      store: proactive,
      providers: { weekly_review: new WeeklyReviewProvider(reviews) },
      now: () => SATURDAY_9AM,
    });

    await scheduler.runOnce(SATURDAY_9AM);
    const messages = proactive.inbox(SATURDAY_9AM, 20, []);
    expect(messages.map((message) => message.category)).toEqual(['weekly_review']);
    expect(messages[0]?.priority).toBe('high');
    expect(reviews.getByWeek(WEEK_START)?.status).toBe('sent');
  });
});
