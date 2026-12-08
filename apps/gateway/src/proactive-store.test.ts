import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import {
  ProactiveNotFoundError,
  ProactiveStateError,
  ProactiveValidationError,
  SqliteProactiveRepository,
} from './proactive-store.js';
import type { FeedbackType } from './proactive-timing.js';

const NOW = Date.parse('2026-12-08T04:00:00.000Z');
const LATER = NOW + 24 * 60 * 60 * 1000;
const dbs: DatabaseSync[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function store(now: () => number = () => NOW): SqliteProactiveRepository {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  return new SqliteProactiveRepository(db, { now });
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

describe('SqliteProactiveRepository authorizations', () => {
  it('seeds one default authorization per v1 channel and category', () => {
    const repo = store();
    expect(repo.seedDefaultAuthorizations()).toBe(10);
    expect(repo.seedDefaultAuthorizations()).toBe(0);
    const all = repo.listAuthorizations();
    expect(all).toHaveLength(10);
    expect(new Set(all.map((entry) => `${entry.channel}:${entry.category}`)).size).toBe(10);
    expect(all.every((entry) => entry.status === 'active')).toBe(true);
    expect(all.every((entry) => entry.windowStart === null && entry.windowEnd === null)).toBe(true);

    // A revoked row is not resurrected by another seed.
    const target = all[0];
    if (target === undefined) {
      throw new Error('missing seed');
    }
    repo.revoke(target.id);
    expect(repo.seedDefaultAuthorizations()).toBe(0);
    expect(repo.listAuthorizations().find((entry) => entry.id === target.id)?.status).toBe(
      'revoked',
    );
  });

  it('upserts authorizations per channel and category', () => {
    const repo = store();
    repo.seedDefaultAuthorizations();
    const updated = repo.authorize({
      channel: 'web',
      category: 'morning_plan',
      windowStart: '08:00',
      windowEnd: '10:00',
      daysOfWeek: [5, 2, 2],
      note: '  morning only  ',
    });
    expect(updated.status).toBe('active');
    expect(updated.windowStart).toBe('08:00');
    expect(updated.windowEnd).toBe('10:00');
    expect(updated.daysOfWeek).toEqual([2, 5]);
    expect(updated.note).toBe('morning only');
    expect(repo.listAuthorizations()).toHaveLength(10);
  });

  it('rejects malformed authorization inputs', () => {
    const repo = store();
    expect(() => repo.authorize({ channel: 'feishu', category: 'morning_plan' })).toThrow(
      ProactiveValidationError,
    );
    expect(() =>
      repo.authorize({ channel: 'web', category: 'morning_plan', windowStart: '08:00' }),
    ).toThrow(ProactiveValidationError);
    expect(() =>
      repo.authorize({
        channel: 'web',
        category: 'morning_plan',
        windowStart: '8:00',
        windowEnd: '10:00',
      }),
    ).toThrow(ProactiveValidationError);
    expect(() =>
      repo.authorize({ channel: 'web', category: 'morning_plan', daysOfWeek: [0] }),
    ).toThrow(ProactiveValidationError);
  });

  it('pauses and resumes matching authorizations', () => {
    const repo = store();
    repo.seedDefaultAuthorizations();
    expect(repo.pause({ category: 'morning_plan' })).toBe(2);
    const paused = repo.listAuthorizations().filter((entry) => entry.category === 'morning_plan');
    expect(paused.every((entry) => entry.status === 'paused')).toBe(true);
    expect(paused.every((entry) => entry.pausedUntil === null)).toBe(true);

    expect(repo.resume({ category: 'morning_plan' })).toBe(2);
    const until = iso(NOW + 2 * 24 * 60 * 60 * 1000);
    expect(repo.pause({ channel: 'cli', until })).toBe(5);
    const cli = repo.listAuthorizations().filter((entry) => entry.channel === 'cli');
    expect(cli.every((entry) => entry.status === 'paused' && entry.pausedUntil === until)).toBe(
      true,
    );
    expect(repo.resume({ channel: 'cli' })).toBe(5);
  });

  it('falls back to active when a pause expires', () => {
    const repo = store();
    repo.seedDefaultAuthorizations();
    const until = iso(NOW + 60_000);
    expect(repo.pause({ category: 'morning_plan', until })).toBe(2);

    expect(repo.expirePauses(iso(NOW))).toBe(0);
    expect(repo.expirePauses(iso(NOW + 60_000))).toBe(2);
    const morning = repo.listAuthorizations().filter((entry) => entry.category === 'morning_plan');
    expect(morning.every((entry) => entry.status === 'active' && entry.pausedUntil === null)).toBe(
      true,
    );
  });

  it('revokes by id and reports unknown ids', () => {
    const repo = store();
    repo.seedDefaultAuthorizations();
    const target = repo.listAuthorizations()[0];
    if (target === undefined) {
      throw new Error('missing seed');
    }
    repo.revoke(target.id);
    expect(repo.listAuthorizations().find((entry) => entry.id === target.id)?.status).toBe(
      'revoked',
    );
    expect(() => repo.revoke('auth-missing')).toThrow(ProactiveNotFoundError);
  });
});

describe('SqliteProactiveRepository push log', () => {
  it('dedupes enqueued messages by dedupe key', () => {
    const repo = store();
    const first = repo.enqueue({
      category: 'morning_plan',
      triggerId: 'morning_plan',
      summary: 'plan the day',
      contentRef: 'plan:2026-12-08',
      dedupeKey: 'morning_plan:_:2026-12-08',
      channel: 'web',
      scheduledAt: iso(NOW),
      staleAfter: iso(NOW + 4 * 60 * 60 * 1000),
    });
    expect(first.queued).toBe(true);
    expect(first.record.status).toBe('queued');
    expect(first.record.summary).toBe('plan the day');
    expect(first.record.contentRef).toBe('plan:2026-12-08');

    const second = repo.enqueue({
      category: 'morning_plan',
      dedupeKey: 'morning_plan:_:2026-12-08',
      channel: 'cli',
      scheduledAt: iso(NOW),
      staleAfter: iso(NOW + 4 * 60 * 60 * 1000),
    });
    expect(second.queued).toBe(false);
    expect(second.record.id).toBe(first.record.id);
    expect(second.record.channel).toBe('web');
  });

  it('rejects invalid enqueue inputs', () => {
    const repo = store();
    expect(() =>
      repo.enqueue({
        category: 'morning_plan',
        dedupeKey: '',
        channel: 'web',
        scheduledAt: iso(NOW),
        staleAfter: iso(NOW),
      }),
    ).toThrow(ProactiveValidationError);
    expect(() =>
      repo.enqueue({
        category: 'morning_plan',
        dedupeKey: 'key',
        channel: 'web',
        scheduledAt: 'not-a-date',
        staleAfter: iso(NOW),
      }),
    ).toThrow(ProactiveValidationError);
  });

  it('expires stale queued messages', () => {
    const repo = store();
    const nowIso = iso(NOW);
    const stale = repo.enqueue({
      category: 'morning_plan',
      dedupeKey: 'stale',
      channel: 'web',
      scheduledAt: nowIso,
      staleAfter: nowIso,
    });
    const fresh = repo.enqueue({
      category: 'morning_plan',
      dedupeKey: 'fresh',
      channel: 'web',
      scheduledAt: nowIso,
      staleAfter: iso(NOW + 60_000),
    });
    expect(repo.expireStale(nowIso)).toBe(1);
    expect(repo.getPush(stale.record.id).status).toBe('skipped');
    expect(repo.getPush(stale.record.id).skipReason).toBe('stale');
    expect(repo.getPush(fresh.record.id).status).toBe('queued');

    // Delivered rows are not touched by expiry.
    repo.inbox(NOW, 20, []);
    expect(repo.getPush(fresh.record.id).status).toBe('delivered');
    expect(repo.expireStale(iso(NOW + 120_000))).toBe(0);
    expect(repo.getPush(fresh.record.id).status).toBe('delivered');
  });

  it('delivers queued messages on pull and hides sensitive ones until confirmed', () => {
    const repo = store();
    const nowIso = iso(NOW);
    const normal = repo.enqueue({
      category: 'evening_review',
      summary: 'review the day',
      dedupeKey: 'normal',
      channel: 'web',
      scheduledAt: nowIso,
      staleAfter: iso(NOW + 60_000),
    });
    const sensitive = repo.enqueue({
      category: 'issue_followup',
      summary: 'private content',
      dedupeKey: 'sensitive',
      channel: 'web',
      sensitivity: 'sensitive',
      scheduledAt: nowIso,
      staleAfter: iso(NOW + 60_000),
    });

    const pulled = repo.inbox(NOW, 20, []);
    expect(pulled.map((entry) => entry.id)).toEqual([normal.record.id]);
    expect(pulled[0]?.status).toBe('delivered');
    expect(pulled[0]?.deliveredAt).toBe(nowIso);
    expect(repo.countPendingConfirmation()).toBe(1);
    expect(repo.listPendingConfirmation()).toEqual([
      {
        id: sensitive.record.id,
        category: 'issue_followup',
        triggerId: null,
        scheduledAt: nowIso,
      },
    ]);

    // Delivered rows keep surfacing across pulls.
    expect(repo.inbox(NOW, 20, []).map((entry) => entry.id)).toEqual([normal.record.id]);

    // Confirmation is the only unlock; no flag and no transition bypasses it.
    expect(() => repo.markRead(sensitive.record.id, NOW)).toThrow(ProactiveStateError);
    expect(() => repo.markAnswered(sensitive.record.id, NOW)).toThrow(ProactiveStateError);
    expect(() => repo.badcase(sensitive.record.id, 'irrelevant')).toThrow(ProactiveStateError);

    repo.confirm(sensitive.record.id, NOW);
    expect(repo.countPendingConfirmation()).toBe(0);
    const visible = repo.inbox(NOW, 20, []).map((entry) => entry.id);
    expect(visible.sort()).toEqual([normal.record.id, sensitive.record.id].sort());
  });

  it('hides paused categories without losing their queued rows', () => {
    const repo = store();
    const record = repo.enqueue({
      category: 'morning_plan',
      summary: 'plan',
      dedupeKey: 'paused',
      channel: 'web',
      scheduledAt: iso(NOW),
      staleAfter: iso(NOW + 600_000),
    });
    expect(repo.inbox(NOW, 20, ['morning_plan'])).toEqual([]);
    expect(repo.getPush(record.record.id).status).toBe('queued');
    expect(repo.inbox(NOW, 20, []).map((entry) => entry.id)).toEqual([record.record.id]);
    expect(() => repo.inbox(NOW, 0, [])).toThrow(ProactiveValidationError);
  });

  it('runs the push status machine and rejects terminal rows', () => {
    const repo = store();
    const nowIso = iso(NOW);
    const record = repo.enqueue({
      category: 'morning_plan',
      summary: 'plan',
      dedupeKey: 'machine',
      channel: 'web',
      scheduledAt: nowIso,
      staleAfter: iso(NOW + 600_000),
    });

    const read = repo.markRead(record.record.id, NOW);
    expect(read.status).toBe('read');
    expect(read.deliveredAt).toBe(nowIso);
    expect(read.readAt).toBe(nowIso);

    const answered = repo.markAnswered(record.record.id, LATER);
    expect(answered.status).toBe('answered');
    expect(answered.answeredAt).toBe(iso(LATER));
    // Re-answering an answered row is idempotent.
    expect(repo.markAnswered(record.record.id, LATER).status).toBe('answered');

    // Answering directly from queued also records read_at.
    const direct = repo.enqueue({
      category: 'morning_plan',
      summary: 'direct',
      dedupeKey: 'direct-answer',
      channel: 'web',
      scheduledAt: nowIso,
      staleAfter: iso(NOW + 600_000),
    });
    const directAnswered = repo.markAnswered(direct.record.id, LATER);
    expect(directAnswered.status).toBe('answered');
    expect(directAnswered.readAt).toBe(iso(LATER));
    expect(directAnswered.answeredAt).toBe(iso(LATER));

    const stale = repo.enqueue({
      category: 'morning_plan',
      summary: 'late',
      dedupeKey: 'terminal',
      channel: 'web',
      scheduledAt: nowIso,
      staleAfter: nowIso,
    });
    repo.expireStale(nowIso);
    expect(() => repo.markRead(stale.record.id, NOW)).toThrow(ProactiveStateError);
    expect(() => repo.markRead('push-missing', NOW)).toThrow(ProactiveNotFoundError);
  });

  it('records badcase feedback and aggregates stats', () => {
    const repo = store();
    const record = repo.enqueue({
      category: 'evening_review',
      summary: 'review',
      dedupeKey: 'feedback',
      channel: 'web',
      scheduledAt: iso(NOW),
      staleAfter: iso(NOW + 600_000),
    });
    expect(() => repo.badcase(record.record.id, 'nonsense' as FeedbackType)).toThrow(
      ProactiveValidationError,
    );
    const rated = repo.badcase(record.record.id, 'too_frequent', '  too noisy  ');
    expect(rated.feedbackType).toBe('too_frequent');
    expect(rated.feedbackNote).toBe('too noisy');

    const stats = repo.stats(iso(NOW), iso(LATER));
    expect(stats.total).toBe(1);
    expect(stats.byStatus).toEqual({ queued: 1 });
    expect(stats.byCategory).toEqual({ evening_review: 1 });
    expect(stats.feedback).toEqual({ too_frequent: 1 });
  });

  it('counts active messages per category for the frequency caps', () => {
    const repo = store();
    const nowIso = iso(NOW);
    repo.enqueue({
      category: 'morning_plan',
      dedupeKey: 'active-a',
      channel: 'web',
      scheduledAt: nowIso,
      staleAfter: iso(NOW + 600_000),
    });
    repo.enqueue({
      category: 'evening_review',
      dedupeKey: 'active-b',
      channel: 'web',
      scheduledAt: nowIso,
      staleAfter: iso(NOW + 600_000),
    });
    repo.enqueue({
      category: 'morning_plan',
      dedupeKey: 'stale-c',
      channel: 'web',
      scheduledAt: nowIso,
      staleAfter: nowIso,
    });
    repo.expireStale(nowIso);

    const bounds = SqliteProactiveRepository.localDayBounds(NOW);
    expect(
      repo.countActiveForCategories(bounds.from, bounds.to, ['morning_plan', 'evening_review']),
    ).toBe(2);
    expect(repo.countActiveForCategories(bounds.from, bounds.to, ['issue_followup'])).toBe(0);
  });
});
