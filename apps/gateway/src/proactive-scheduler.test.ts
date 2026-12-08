import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openGatewayDatabase } from './db.js';
import {
  type ProactiveContentProvider,
  ProactiveScheduler,
  pausedCategories,
} from './proactive-scheduler.js';
import { SqliteProactiveRepository } from './proactive-store.js';

const dbs: DatabaseSync[] = [];
const STATS_FROM = '2026-01-01T00:00:00.000Z';
const STATS_TO = '2027-01-01T00:00:00.000Z';

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

const at = (year: number, month: number, day: number, hour = 0, minute = 0): number =>
  new Date(year, month - 1, day, hour, minute).getTime();

function setup(
  now: number,
  providers: Record<string, ProactiveContentProvider> = {},
): {
  db: DatabaseSync;
  store: SqliteProactiveRepository;
  scheduler: ProactiveScheduler;
} {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  const store = new SqliteProactiveRepository(db, { now: () => now });
  store.seedDefaultAuthorizations();
  return {
    db,
    store,
    scheduler: new ProactiveScheduler({ store, providers, now: () => now }),
  };
}

function skipReasonOf(db: DatabaseSync, triggerId: string): unknown {
  return db.prepare('SELECT skip_reason FROM push_log WHERE trigger_id = ?').get(triggerId) as
    | { skip_reason: string }
    | undefined;
}

describe('ProactiveScheduler', () => {
  it('does not schedule triggers without a content provider', async () => {
    const now = at(2026, 12, 8, 9, 0);
    const { store, scheduler } = setup(now);
    await scheduler.runOnce(now);
    expect(store.stats(STATS_FROM, STATS_TO).total).toBe(0);
  });

  it('queues provider payloads once per occurrence', async () => {
    const now = at(2026, 12, 8, 9, 0);
    const prepare = vi.fn<ProactiveContentProvider['prepare']>(async () => [
      { summary: '  plan the day  ', contentRef: 'plan:2026-12-08' },
    ]);
    const { store, scheduler } = setup(now, { morning_plan: { prepare } });
    await scheduler.runOnce(now);

    expect(prepare).toHaveBeenCalledTimes(1);
    const call = prepare.mock.calls[0]?.[0];
    expect(call?.date).toBe('2026-12-08');
    expect(call?.trigger.id).toBe('morning_plan');

    const [message] = store.inbox(now, 20, []);
    expect(message?.summary).toBe('plan the day');
    expect(message?.channel).toBe('web');
    expect(message?.priority).toBe('normal');
    expect(message?.contentRef).toBe('plan:2026-12-08');
    expect(message?.scheduledAt).toBe(new Date(at(2026, 12, 8, 8, 30)).toISOString());
    expect(message?.staleAfter).toBe(new Date(at(2026, 12, 8, 12, 30)).toISOString());

    // The occurrence ledger stops a second tick from re-running the provider.
    await scheduler.runOnce(now + 30_000);
    expect(prepare).toHaveBeenCalledTimes(1);

    // The next day is a new occurrence.
    const tomorrow = at(2026, 12, 9, 9, 0);
    await scheduler.runOnce(tomorrow);
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it('records a no_content skip once per occurrence', async () => {
    const now = at(2026, 12, 8, 9, 0);
    const prepare = vi.fn<ProactiveContentProvider['prepare']>(async () => []);
    const { db, store, scheduler } = setup(now, { morning_plan: { prepare } });
    await scheduler.runOnce(now);
    await scheduler.runOnce(now + 30_000);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(store.stats(STATS_FROM, STATS_TO).byStatus).toEqual({ skipped: 1 });
    expect(skipReasonOf(db, 'morning_plan')).toEqual({ skip_reason: 'no_content' });
  });

  it('re-checks staleness when a provider outlives the window', async () => {
    const start = at(2026, 12, 8, 9, 0);
    const db = openGatewayDatabase(':memory:');
    dbs.push(db);
    const store = new SqliteProactiveRepository(db, { now: () => start });
    store.seedDefaultAuthorizations();
    let clock = start;
    const scheduler = new ProactiveScheduler({
      store,
      providers: {
        morning_plan: {
          prepare: async () => {
            clock = at(2026, 12, 8, 13, 0);
            return [{ summary: 'late' }];
          },
        },
      },
      now: () => clock,
    });

    await scheduler.runOnce(start);
    expect(store.stats(STATS_FROM, STATS_TO).byStatus).toEqual({ skipped: 1 });
    expect(skipReasonOf(db, 'morning_plan')).toEqual({ skip_reason: 'stale' });
    expect(store.inbox(start, 20, [])).toEqual([]);
  });

  it('retries a failed provider on the next tick', async () => {
    const now = at(2026, 12, 8, 9, 0);
    const prepare = vi
      .fn<ProactiveContentProvider['prepare']>()
      .mockRejectedValueOnce(new Error('model down'))
      .mockResolvedValueOnce([{ summary: 'plan' }]);
    const { store, scheduler } = setup(now, { morning_plan: { prepare } });

    await scheduler.runOnce(now);
    expect(store.stats(STATS_FROM, STATS_TO).total).toBe(0);

    await scheduler.runOnce(now + 1_000);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(store.inbox(now + 1_000, 20, []).map((entry) => entry.summary)).toEqual(['plan']);
  });

  it('skips an occurrence that is already stale', async () => {
    // 08:30 occurrence, 4h window: stale after 12:30.
    const now = at(2026, 12, 8, 13, 0);
    const prepare = vi.fn<ProactiveContentProvider['prepare']>(async () => [{ summary: 'late' }]);
    const { db, scheduler } = setup(now, { morning_plan: { prepare } });
    await scheduler.runOnce(now);
    expect(prepare).not.toHaveBeenCalled();
    expect(skipReasonOf(db, 'morning_plan')).toEqual({ skip_reason: 'stale' });
  });

  it('skips when no authorization can receive the message', async () => {
    const now = at(2026, 12, 8, 9, 0);
    const prepare = vi.fn<ProactiveContentProvider['prepare']>(async () => [{ summary: 'plan' }]);
    const { db, store, scheduler } = setup(now, { morning_plan: { prepare } });
    for (const authorization of store.listAuthorizations()) {
      if (authorization.category === 'morning_plan') {
        store.revoke(authorization.id);
      }
    }
    await scheduler.runOnce(now);
    expect(prepare).not.toHaveBeenCalled();
    expect(skipReasonOf(db, 'morning_plan')).toEqual({ skip_reason: 'channel_unavailable' });
  });

  it('respects authorization weekdays and time windows', async () => {
    const now = at(2026, 12, 8, 9, 0); // Tuesday
    const prepare = vi.fn<ProactiveContentProvider['prepare']>(async () => [{ summary: 'plan' }]);
    const { db, store, scheduler } = setup(now, { morning_plan: { prepare } });
    // web only receives 10:00鈥?1:00; cli only receives on Saturdays.
    store.authorize({
      channel: 'web',
      category: 'morning_plan',
      windowStart: '10:00',
      windowEnd: '11:00',
    });
    store.authorize({ channel: 'cli', category: 'morning_plan', daysOfWeek: [6] });

    await scheduler.runOnce(now);
    expect(prepare).not.toHaveBeenCalled();
    expect(skipReasonOf(db, 'morning_plan')).toEqual({ skip_reason: 'channel_unavailable' });
  });

  it('enforces the daily routine cap', async () => {
    const now = at(2026, 12, 8, 22, 0); // evening_review occurrence today at 21:30
    const prepare = vi.fn<ProactiveContentProvider['prepare']>(async () => [{ summary: 'review' }]);
    const { db, store, scheduler } = setup(now, { evening_review: { prepare } });
    const nowIso = new Date(now).toISOString();
    store.enqueue({
      category: 'morning_plan',
      summary: 'pre',
      dedupeKey: 'pre-1',
      channel: 'web',
      scheduledAt: nowIso,
      staleAfter: new Date(now + 3_600_000).toISOString(),
    });
    store.enqueue({
      category: 'evening_review',
      summary: 'pre',
      dedupeKey: 'pre-2',
      channel: 'web',
      scheduledAt: nowIso,
      staleAfter: new Date(now + 3_600_000).toISOString(),
    });

    await scheduler.runOnce(now);
    expect(prepare).not.toHaveBeenCalled();
    expect(skipReasonOf(db, 'evening_review')).toEqual({ skip_reason: 'frequency' });
  });

  it('still enqueues for paused authorizations; the inbox hides them', async () => {
    const now = at(2026, 12, 8, 9, 0);
    const { store, scheduler } = setup(now, {
      morning_plan: { prepare: async () => [{ summary: 'plan' }] },
    });
    store.pause({ category: 'morning_plan' });
    await scheduler.runOnce(now);
    expect(store.inbox(now, 20, ['morning_plan'])).toEqual([]);
    expect(store.inbox(now, 20, [])).toHaveLength(1);
  });

  it('supports dedupe suffixes and sensitive payloads', async () => {
    const now = at(2026, 12, 8, 9, 0); // morning_plan occurrence today at 08:30
    const { store, scheduler } = setup(now, {
      morning_plan: {
        prepare: async () => [
          { summary: 'item 1', dedupeSuffix: 'item-1', priority: 'low' },
          { summary: 'item 2', dedupeSuffix: 'item-2', sensitivity: 'sensitive' },
          { summary: '   ' },
        ],
      },
    });
    await scheduler.runOnce(now);
    expect(store.stats(STATS_FROM, STATS_TO).total).toBe(2);

    const [visible] = store.inbox(now, 20, []);
    expect(visible?.summary).toBe('item 1');
    expect(visible?.priority).toBe('low');
    expect(store.countPendingConfirmation()).toBe(1);
    expect(store.listPendingConfirmation()[0]?.category).toBe('morning_plan');
  });

  it('enforces the cap per payload, not per trigger', async () => {
    const now = at(2026, 12, 8, 20, 30); // issue_followup occurrence today at 20:00
    const { db, store, scheduler } = setup(now, {
      issue_followup: {
        prepare: async () => [
          { summary: 'issue 1', dedupeSuffix: 'issue-1' },
          { summary: 'issue 2', dedupeSuffix: 'issue-2' },
        ],
      },
    });
    await scheduler.runOnce(now);
    expect(store.stats(STATS_FROM, STATS_TO).byStatus).toEqual({ queued: 1, skipped: 1 });
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM push_log WHERE skip_reason = 'frequency'").get(),
    ).toEqual({ n: 1 });
  });

  it('truncates long summaries and isolates rejected payloads', async () => {
    const now = at(2026, 12, 8, 9, 0);
    const { store, scheduler } = setup(now, {
      morning_plan: {
        prepare: async () => [
          { summary: 'x'.repeat(600), dedupeSuffix: 'long' },
          { summary: 'bad', dedupeSuffix: 'bad', priority: 'urgent' as never },
          { summary: 'ok', dedupeSuffix: 'ok' },
        ],
      },
    });
    await scheduler.runOnce(now);
    expect(store.stats(STATS_FROM, STATS_TO).byStatus).toEqual({ queued: 2 });
    const messages = store.inbox(now, 20, []);
    expect(messages).toHaveLength(2);
    expect(messages.find((entry) => entry.summary?.startsWith('x'))?.summary).toHaveLength(500);
    expect(messages.some((entry) => entry.summary === 'ok')).toBe(true);
  });

  it('schedules the weekly trigger on Saturday', async () => {
    const now = at(2026, 12, 5, 10, 0); // Saturday
    const prepare = vi.fn<ProactiveContentProvider['prepare']>(async () => [
      { summary: 'weekly review' },
    ]);
    const { store, scheduler } = setup(now, { weekly_review: { prepare } });
    await scheduler.runOnce(now);
    const [message] = store.inbox(now, 20, []);
    expect(message?.category).toBe('weekly_review');
    expect(message?.priority).toBe('high');
    expect(message?.scheduledAt).toBe(new Date(at(2026, 12, 5, 9, 0)).toISOString());
  });

  it('resumes a category once its pause expires', async () => {
    const now = at(2026, 12, 8, 9, 0);
    const { store, scheduler } = setup(now, {
      morning_plan: { prepare: async () => [{ summary: 'plan' }] },
    });
    store.pause({ category: 'morning_plan', until: new Date(now + 60_000).toISOString() });
    await scheduler.runOnce(now + 61_000);
    const morning = store.listAuthorizations().filter((entry) => entry.category === 'morning_plan');
    expect(morning.every((entry) => entry.status === 'active')).toBe(true);
    expect(store.inbox(now + 61_000, 20, [])).toHaveLength(1);
  });
});

describe('pausedCategories', () => {
  it('hides a category only when every authorization for it is paused', () => {
    const now = at(2026, 12, 8, 9, 0);
    const { store } = setup(now);
    expect(pausedCategories(store.listAuthorizations(), now)).toEqual([]);

    // One active adapter keeps the category visible.
    store.pause({ category: 'morning_plan', channel: 'web' });
    expect(pausedCategories(store.listAuthorizations(), now)).toEqual([]);

    store.pause({ category: 'morning_plan' });
    expect(pausedCategories(store.listAuthorizations(), now)).toEqual(['morning_plan']);
  });
});
