import { describe, expect, it } from 'vitest';
import { type FetchLike, GatewayClient } from './client.js';
import { parseReviewArgs, type ReviewCommand, runReview } from './review.js';

function parse(args: readonly string[]): ReviewCommand {
  const command = parseReviewArgs(args);
  if (typeof command === 'string') {
    throw new Error(command);
  }
  return command;
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { out: (text: string) => out.push(text), err: (text: string) => err.push(text) },
  };
}

function clientFor(handler: (body: { method: string; params?: unknown }) => unknown): {
  client: GatewayClient;
  calls: Array<{ method: string; params?: unknown }>;
} {
  const calls: Array<{ method: string; params?: unknown }> = [];
  const fetchImpl: FetchLike = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      id?: string;
      method: string;
      params?: unknown;
    };
    calls.push({
      method: body.method,
      ...(body.params === undefined ? {} : { params: body.params }),
    });
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 'id', result: handler(body) }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  return { client: new GatewayClient({ baseUrl: 'http://gw', fetchImpl }), calls };
}

const review = {
  id: 'review-1',
  week_start: '2026-12-05',
  week_end: '2026-12-11',
  status: 'draft',
  goal_snapshot: { goals: [] },
  stats: {
    dispatch: { plans: 0, items: { done: 0, partial: 0, missed: 0 } },
    mistakes: { open: 0 },
  },
  threshold_check: { checks: [] },
  errors: [],
  solutions: [],
  skip_reason: null,
  closed_at: null,
};

const mistake = {
  id: 'mistake-1',
  type: 'careless',
  description: 'Picked easy task',
  cause: 'Chose simple task',
  elimination_action: null,
  occurrence_count: 1,
  status: 'open',
  upgrade_suggested: false,
  upgraded_rule_ref: null,
};

describe('parseReviewArgs', () => {
  it('parses prepare, get, send, update, close, skip, due, and stats', () => {
    expect(parse(['prepare', '--week', '2026-12-05', '--json'])).toEqual({
      kind: 'prepare',
      week: '2026-12-05',
      json: true,
    });
    expect(parse(['get', '--week', '2026-12-05'])).toEqual({
      kind: 'get',
      week: '2026-12-05',
    });
    expect(parse(['send', 'review-1'])).toEqual({ kind: 'send', id: 'review-1' });
    expect(parse(['update', 'review-1', '--patch', '{"wins":["x"]}'])).toEqual({
      kind: 'update',
      id: 'review-1',
      patch: { wins: ['x'] },
    });
    expect(parse(['close', 'review-1', '--json'])).toEqual({
      kind: 'close',
      id: 'review-1',
      json: true,
    });
    expect(parse(['skip', 'review-1', '--reason', 'travel'])).toEqual({
      kind: 'skip',
      id: 'review-1',
      reason: 'travel',
    });
    expect(parse(['due', '--date', '2026-12-12'])).toEqual({
      kind: 'due',
      date: '2026-12-12',
    });
    expect(parse(['stats', '--from', '2026-11-01', '--to', '2026-12-12'])).toEqual({
      kind: 'stats',
      from: '2026-11-01',
      to: '2026-12-12',
    });
  });

  it('parses mistake commands', () => {
    expect(
      parse([
        'mistake-add',
        '--type',
        'careless',
        '--description',
        'Picked easy task',
        '--cause',
        'Chose simple task',
        '--action',
        'First 90m',
        '--label',
        'entry',
      ]),
    ).toEqual({
      kind: 'mistake-add',
      type: 'careless',
      description: 'Picked easy task',
      cause: 'Chose simple task',
      action: 'First 90m',
      label: 'entry',
    });
    expect(
      parse(['mistake-list', '--type', 'unknown', '--status', 'open', '--limit', '5']),
    ).toEqual({ kind: 'mistake-list', type: 'unknown', status: 'open', limit: 5 });
    expect(parse(['mistake-update', 'mistake-1', '--patch', '{"status":"upgraded"}'])).toEqual({
      kind: 'mistake-update',
      id: 'mistake-1',
      patch: { status: 'upgraded' },
    });
  });

  it('rejects usage errors', () => {
    expect(parseReviewArgs(['prepare', '--week', '2026-12-08'])).toBe(
      'invalid value for --week: expected a Saturday (YYYY-MM-DD)',
    );
    expect(parseReviewArgs(['get'])).toContain('usage: marvis review get');
    expect(parseReviewArgs(['get', '--id', 'x', '--week', '2026-12-05'])).toContain(
      'usage: marvis review get',
    );
    expect(parseReviewArgs(['send'])).toContain('usage: marvis review send');
    expect(parseReviewArgs(['update', 'review-1'])).toBe(
      'provide exactly one of --file or --patch',
    );
    expect(parseReviewArgs(['update', 'review-1', '--patch', 'not json'])).toBe(
      'patch is not valid JSON',
    );
    expect(parseReviewArgs(['update', 'review-1', '--patch', '[]'])).toBe(
      'patch must be a JSON object',
    );
    expect(parseReviewArgs(['skip', 'review-1'])).toContain('usage: marvis review skip');
    expect(parseReviewArgs(['stats', '--from', '2026-12-01'])).toContain(
      'usage: marvis review stats',
    );
    expect(
      parseReviewArgs(['mistake-add', '--type', 'nope', '--description', 'x', '--cause', 'y']),
    ).toBe('invalid value for --type: expected careless|others_wrong|unknown|others_right');
    expect(parseReviewArgs(['mistake-add', '--type', 'careless'])).toContain(
      'usage: marvis review mistake-add',
    );
    expect(parseReviewArgs(['mistake-list', '--limit', '0'])).toBe(
      'invalid value for --limit: expected an integer between 1 and 200',
    );
  });
});

describe('runReview', () => {
  it('runs prepare/get/send/update/close/skip/due/stats through RPC', async () => {
    const { client, calls } = clientFor((body) => {
      switch (body.method) {
        case 'review.prepare':
        case 'review.send':
        case 'review.update':
        case 'review.close':
          return {
            review: {
              ...review,
              status: body.method === 'review.prepare' ? 'draft' : 'in_progress',
            },
          };
        case 'review.get':
          return { review };
        case 'review.skip':
          return { review: { ...review, status: 'skipped', skip_reason: 'travel' } };
        case 'review.due':
          return { reviews: [{ review, overdue: true }] };
        case 'review.stats':
          return {
            reviews: {
              total: 1,
              draft: 1,
              sent: 0,
              in_progress: 0,
              closed: 0,
              skipped: 0,
              closed_rate: 0,
            },
            mistakes: {
              total: 0,
              open: 0,
              eliminated: 0,
              upgraded: 0,
              high_occurrence: 0,
            },
          };
        default:
          throw new Error(`unexpected method ${body.method}`);
      }
    });
    const sink = io();

    expect(await runReview(client, parse(['prepare', '--week', '2026-12-05']), sink.io)).toBe(0);
    expect(sink.out[0]).toContain('review 2026-12-05..2026-12-11 draft');
    expect(await runReview(client, parse(['get', '--week', '2026-12-05']), sink.io)).toBe(0);
    expect(await runReview(client, parse(['send', 'review-1']), sink.io)).toBe(0);
    expect(
      await runReview(
        client,
        parse(['update', 'review-1', '--patch', '{"id":"other","wins":["Taught a peer"]}']),
        sink.io,
      ),
    ).toBe(0);
    expect(await runReview(client, parse(['close', 'review-1']), sink.io)).toBe(0);
    expect(
      await runReview(client, parse(['skip', 'review-1', '--reason', 'travel']), sink.io),
    ).toBe(0);
    expect(await runReview(client, parse(['due', '--date', '2026-12-12']), sink.io)).toBe(0);
    expect(
      await runReview(
        client,
        parse(['stats', '--from', '2026-11-01', '--to', '2026-12-12']),
        sink.io,
      ),
    ).toBe(0);
    expect(sink.out.some((line) => line.includes('overdue'))).toBe(true);
    expect(calls.map((call) => call.method)).toEqual([
      'review.prepare',
      'review.get',
      'review.send',
      'review.update',
      'review.close',
      'review.skip',
      'review.due',
      'review.stats',
    ]);
    expect(calls[0]?.params).toEqual({ week_start: '2026-12-05' });
    expect(calls[3]?.params).toEqual({ id: 'review-1', wins: ['Taught a peer'] });
    expect(calls[6]?.params).toEqual({ date: '2026-12-12' });
  });

  it('distinguishes a missing week from a missing id', async () => {
    const { client } = clientFor((body) => {
      if (body.method !== 'review.get') {
        throw new Error(`unexpected method ${body.method}`);
      }
      return { review: null };
    });
    const weekSink = io();
    expect(await runReview(client, parse(['get', '--week', '2026-12-05']), weekSink.io)).toBe(0);
    expect(weekSink.out).toEqual(['no review for that week']);

    const idSink = io();
    expect(await runReview(client, parse(['get', '--id', 'missing']), idSink.io)).toBe(1);
    expect(idSink.out).toEqual(['no review with id missing']);
  });

  it('prints JSON when requested', async () => {
    const { client } = clientFor(() => ({ review }));
    const sink = io();
    expect(await runReview(client, parse(['prepare', '--json']), sink.io)).toBe(0);
    expect(JSON.parse(sink.out[0] ?? '')).toMatchObject({ review: { id: 'review-1' } });
  });

  it('runs mistake add/list/update through RPC', async () => {
    const { client, calls } = clientFor((body) => {
      if (body.method === 'review.mistake_add') {
        return { mistake, deduplicated: false, upgrade_suggested: false };
      }
      if (body.method === 'review.mistake_list') {
        return { mistakes: [mistake] };
      }
      if (body.method === 'review.mistake_update') {
        return { mistake: { ...mistake, status: 'upgraded', upgraded_rule_ref: 'rule-1' } };
      }
      throw new Error(`unexpected method ${body.method}`);
    });
    const sink = io();
    expect(
      await runReview(
        client,
        parse([
          'mistake-add',
          '--type',
          'careless',
          '--description',
          'Picked easy task',
          '--cause',
          'Chose simple task',
        ]),
        sink.io,
      ),
    ).toBe(0);
    expect(sink.out[0]).toContain('added mistake mistake-1');
    expect(await runReview(client, parse(['mistake-list', '--status', 'open']), sink.io)).toBe(0);
    expect(
      await runReview(
        client,
        parse(['mistake-update', 'mistake-1', '--patch', '{"status":"upgraded"}']),
        sink.io,
      ),
    ).toBe(0);
    expect(calls.map((call) => call.method)).toEqual([
      'review.mistake_add',
      'review.mistake_list',
      'review.mistake_update',
    ]);
    expect(calls[0]?.params).toEqual({
      type: 'careless',
      description: 'Picked easy task',
      cause: 'Chose simple task',
    });
  });
});
