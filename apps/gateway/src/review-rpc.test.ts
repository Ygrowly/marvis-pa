import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { SqliteDispatchRepository } from './dispatch-store.js';
import { SqliteReviewRepository } from './review-store.js';
import { handleRpc, RPC_ERROR_CODES } from './rpc.js';

const NOW = new Date(2026, 11, 12, 9, 0, 0).getTime();
const WEEK_START = '2026-12-05';
const dbs: DatabaseSync[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function deps(): { reviews: SqliteReviewRepository } {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  const dispatch = new SqliteDispatchRepository(db, { now: () => NOW });
  return { reviews: new SqliteReviewRepository(db, dispatch, { now: () => NOW }) };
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

interface ApiReview {
  id: string;
  week_start: string;
  week_end: string;
  status: string;
  wins: string[];
  errors: unknown[];
  threshold_check: { checks: Array<{ strategy_id: string; status: string }> };
}

async function prepare(
  reviews: SqliteReviewRepository,
  weekStart = WEEK_START,
): Promise<ApiReview> {
  return resultOf<{ review: ApiReview }>(
    await handleRpc(request('review.prepare', { week_start: weekStart }), { reviews }),
  ).review;
}

describe('review RPC', () => {
  it('reports the review surface unavailable without a repository', async () => {
    const response = await handleRpc(request('review.prepare'), {});
    expect(errorOf(response).code).toBe(RPC_ERROR_CODES.reviewUnavailable);
  });

  it('prepares and fetches by id or week', async () => {
    const { reviews } = deps();
    const review = await prepare(reviews);
    expect(review).toMatchObject({ week_start: WEEK_START, week_end: '2026-12-11' });

    const byWeek = resultOf<{ review: ApiReview }>(
      await handleRpc(request('review.get', { week_start: WEEK_START }), { reviews }),
    );
    expect(byWeek.review.id).toBe(review.id);
    const byId = resultOf<{ review: ApiReview }>(
      await handleRpc(request('review.get', { id: review.id }), { reviews }),
    );
    expect(byId.review.id).toBe(review.id);
    const missing = resultOf<{ review: ApiReview | null }>(
      await handleRpc(request('review.get', { week_start: '2026-11-28' }), { reviews }),
    );
    expect(missing.review).toBeNull();
    expect(
      errorOf(await handleRpc(request('review.get', { id: 'missing' }), { reviews })).code,
    ).toBe(RPC_ERROR_CODES.reviewNotFound);

    expect(errorOf(await handleRpc(request('review.get', {}), { reviews })).code).toBe(
      RPC_ERROR_CODES.invalidParams,
    );
    expect(
      errorOf(
        await handleRpc(request('review.get', { id: review.id, week_start: WEEK_START }), {
          reviews,
        }),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(await handleRpc(request('review.prepare', { week_start: '2026-12-08' }), { reviews }))
        .code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(await handleRpc(request('review.get', { week_start: '2026-12-08' }), { reviews }))
        .code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
  });

  it('sends, updates, closes, and rejects state conflicts', async () => {
    const { reviews } = deps();
    const review = await prepare(reviews);
    const sent = resultOf<{ review: ApiReview }>(
      await handleRpc(request('review.send', { id: review.id }), { reviews }),
    );
    expect(sent.review.status).toBe('sent');

    const updated = resultOf<{ review: ApiReview }>(
      await handleRpc(request('review.update', { id: review.id, wins: ['Taught a peer'] }), {
        reviews,
      }),
    );
    expect(updated.review).toMatchObject({ status: 'in_progress', wins: ['Taught a peer'] });

    const closed = resultOf<{ review: ApiReview }>(
      await handleRpc(request('review.close', { id: review.id }), { reviews }),
    );
    expect(closed.review.status).toBe('closed');

    expect(
      errorOf(await handleRpc(request('review.update', { id: review.id, wins: [] }), { reviews }))
        .code,
    ).toBe(RPC_ERROR_CODES.reviewState);
    expect(
      errorOf(await handleRpc(request('review.close', { id: review.id }), { reviews })).code,
    ).toBe(RPC_ERROR_CODES.reviewState);
    expect(
      errorOf(await handleRpc(request('review.send', { id: 'missing' }), { reviews })).code,
    ).toBe(RPC_ERROR_CODES.reviewNotFound);
  });

  it('validates update and skip params', async () => {
    const { reviews } = deps();
    const review = await prepare(reviews);
    expect(
      errorOf(
        await handleRpc(request('review.update', { id: review.id, bogus: true }), { reviews }),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(
        await handleRpc(
          request('review.update', {
            id: review.id,
            threshold_judgements: [{ strategy_id: 'missing', status: 'valid' }],
          }),
          { reviews },
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(
        await handleRpc(request('review.update', { id: review.id, next_main_obstacle_id: true }), {
          reviews,
        }),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(await handleRpc(request('review.skip', { id: review.id }), { reviews })).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);

    const skipped = resultOf<{ review: ApiReview }>(
      await handleRpc(request('review.skip', { id: review.id, reason: 'travel' }), { reviews }),
    );
    expect(skipped.review.status).toBe('skipped');
  });

  it('serves due and stats', async () => {
    const { reviews } = deps();
    const review = await prepare(reviews);
    const sunday = resultOf<{ reviews: Array<{ review: ApiReview; overdue: boolean }> }>(
      await handleRpc(request('review.due', { date: '2026-12-13' }), { reviews }),
    );
    expect(sunday.reviews[0]?.overdue).toBe(false);
    const due = resultOf<{ reviews: Array<{ review: ApiReview; overdue: boolean }> }>(
      await handleRpc(request('review.due', { date: '2026-12-14' }), { reviews }),
    );
    expect(due.reviews.map((entry) => entry.review.id)).toEqual([review.id]);
    expect(due.reviews[0]?.overdue).toBe(true);

    const stats = resultOf<{ reviews: { total: number; draft: number } }>(
      await handleRpc(request('review.stats', { from: WEEK_START, to: WEEK_START }), { reviews }),
    );
    expect(stats.reviews).toMatchObject({ total: 1, draft: 1 });
    expect(
      errorOf(
        await handleRpc(request('review.stats', { from: '2026-12-12', to: WEEK_START }), {
          reviews,
        }),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
  });

  it('adds, deduplicates, lists, and updates mistakes', async () => {
    const { reviews } = deps();
    const added = resultOf<{
      mistake: { id: string; occurrence_count: number };
      deduplicated: boolean;
    }>(
      await handleRpc(
        request('review.mistake_add', {
          type: 'careless',
          description: 'Picked easy task',
          cause: 'Chose simple task',
        }),
        { reviews },
      ),
    );
    expect(added).toMatchObject({ deduplicated: false });
    expect(added.mistake.occurrence_count).toBe(1);

    const deduped = resultOf<{
      mistake: { id: string; occurrence_count: number };
      deduplicated: boolean;
      upgrade_suggested: boolean;
    }>(
      await handleRpc(
        request('review.mistake_add', {
          type: 'careless',
          description: 'Picked easy task again',
          cause: 'chose   simple task',
        }),
        { reviews },
      ),
    );
    expect(deduped.deduplicated).toBe(true);
    expect(deduped.mistake.id).toBe(added.mistake.id);
    expect(deduped.mistake.occurrence_count).toBe(2);

    const list = resultOf<{ mistakes: Array<{ id: string; upgrade_suggested: boolean }> }>(
      await handleRpc(request('review.mistake_list', { status: 'open' }), { reviews }),
    );
    expect(list.mistakes.map((mistake) => mistake.id)).toEqual([added.mistake.id]);

    expect(
      errorOf(
        await handleRpc(
          request('review.mistake_update', { id: added.mistake.id, status: 'upgraded' }),
          { reviews },
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    const upgraded = resultOf<{ mistake: { status: string; upgraded_rule_ref: string } }>(
      await handleRpc(
        request('review.mistake_update', {
          id: added.mistake.id,
          status: 'upgraded',
          upgraded_rule_ref: 'rule-1',
        }),
        { reviews },
      ),
    );
    expect(upgraded.mistake).toMatchObject({ status: 'upgraded', upgraded_rule_ref: 'rule-1' });

    expect(
      errorOf(
        await handleRpc(
          request('review.mistake_add', {
            type: 'nope',
            description: 'x',
            cause: 'y',
          }),
          { reviews },
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);
    expect(
      errorOf(
        await handleRpc(request('review.mistake_update', { id: 'missing', description: 'x' }), {
          reviews,
        }),
      ).code,
    ).toBe(RPC_ERROR_CODES.reviewNotFound);
  });
});
