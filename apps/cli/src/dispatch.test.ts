import { describe, expect, it } from 'vitest';
import { type FetchLike, GatewayClient } from './client.js';
import { type DispatchCommand, parseDispatchArgs, runDispatch } from './dispatch.js';

function parse(args: readonly string[]): DispatchCommand {
  const command = parseDispatchArgs(args);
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

const item = {
  id: 'item-1',
  plan_id: null,
  description: 'Write report',
  category: 'work',
  goal_id: null,
  strategy_id: null,
  breakpoint_id: null,
  issue_id: null,
  is_most_important: false,
  most_important_reason: null,
  estimated_minutes: 30,
  prewritten_obstacle: 'Phone',
  status: 'pool',
  actual_minutes: null,
  obstacle_hit: null,
  carryover_count: 0,
  carryover_of: null,
};

const plan = {
  id: 'plan-1',
  plan_date: '2026-12-08',
  main_obstacle_id: 'o1',
  capacity: 'normal',
  capacity_minutes: 120,
  status: 'draft',
};

describe('parseDispatchArgs', () => {
  it('parses item commands', () => {
    expect(
      parse([
        'item-add',
        'Write report',
        '--category',
        'work',
        '--estimate',
        '30',
        '--obstacle',
        'Phone',
        '--goal',
        'g1',
        '--strategy',
        's1',
        '--breakpoint',
        'b1',
        '--issue',
        'i1',
        '--source',
        'dump',
        '--note',
        'note',
      ]),
    ).toEqual({
      kind: 'item-add',
      description: 'Write report',
      category: 'work',
      estimate: 30,
      obstacle: 'Phone',
      goal: 'g1',
      strategy: 's1',
      breakpoint: 'b1',
      issue: 'i1',
      source: 'dump',
      note: 'note',
    });
    expect(parseDispatchArgs(['item-add'])).toContain('usage: marvis dispatch item-add');
    expect(parseDispatchArgs(['item-add', 'x', '--category', 'chore'])).toBe(
      'invalid value for --category: expected work|life|project|learning|other',
    );
    expect(parseDispatchArgs(['item-add', 'x', '--estimate', '0'])).toBe(
      'invalid value for --estimate: expected an integer between 1 and 1440',
    );
    expect(parse(['item-list', '--status', 'pool', '--limit', '5', '--json'])).toEqual({
      kind: 'item-list',
      status: 'pool',
      limit: 5,
      json: true,
    });
    expect(parseDispatchArgs(['item-list', '--status', 'nope'])).toBe(
      'invalid value for --status: expected pool|pending|done|partial|missed|dropped',
    );
    expect(parse(['item-update', 'item-1', '--estimate', '10'])).toEqual({
      kind: 'item-update',
      id: 'item-1',
      estimate: 10,
    });
    expect(parseDispatchArgs(['item-update', 'item-1'])).toBe(
      'item-update needs at least one field to change',
    );
    expect(parseDispatchArgs(['item-update', 'item-1', '--source', 'x'])).toBe(
      '--source only applies to item-add',
    );
    expect(parse(['item-drop', 'item-1'])).toEqual({ kind: 'item-drop', id: 'item-1' });
    expect(parse(['item-carryover', 'item-1', '--json'])).toEqual({
      kind: 'item-carryover',
      id: 'item-1',
      json: true,
    });
  });

  it('parses plan commands', () => {
    expect(
      parse(['plan-generate', '--date', '2026-12-08', '--capacity', 'low', '--minutes', '90']),
    ).toEqual({
      kind: 'plan-generate',
      date: '2026-12-08',
      capacity: 'low',
      minutes: 90,
    });
    expect(parseDispatchArgs(['plan-generate', '--capacity', 'huge'])).toBe(
      'invalid value for --capacity: expected low|normal|high',
    );
    expect(parseDispatchArgs(['plan-generate', '--date', '12/08'])).toBe(
      'invalid value for --date: expected YYYY-MM-DD',
    );
    expect(parseDispatchArgs(['plan-generate', '--date', '2026-02-30'])).toBe(
      'invalid value for --date: expected YYYY-MM-DD',
    );
    expect(parse(['plan-get', '--id', 'plan-1'])).toEqual({ kind: 'plan-get', id: 'plan-1' });
    expect(parse(['plan-get', '--date', '2026-12-08', '--json'])).toEqual({
      kind: 'plan-get',
      date: '2026-12-08',
      json: true,
    });
    expect(parseDispatchArgs(['plan-get'])).toContain('usage: marvis dispatch plan-get');
    expect(parseDispatchArgs(['plan-get', '--id', 'p', '--date', '2026-12-08'])).toContain(
      'usage: marvis dispatch plan-get',
    );
    expect(parse(['plan-confirm', 'plan-1'])).toEqual({ kind: 'plan-confirm', id: 'plan-1' });
    expect(parse(['overdue', '--date', '2026-12-08'])).toEqual({
      kind: 'overdue',
      date: '2026-12-08',
    });
  });

  it('parses plan-close assessments', () => {
    expect(
      parse([
        'plan-close',
        'plan-1',
        '--assess',
        'item-1=done:30:yes',
        '--assess',
        'item-2=partial:10:no',
        '--json',
      ]),
    ).toEqual({
      kind: 'plan-close',
      id: 'plan-1',
      assessments: [
        { item_id: 'item-1', status: 'done', actual_minutes: 30, obstacle_hit: 'yes' },
        { item_id: 'item-2', status: 'partial', actual_minutes: 10, obstacle_hit: 'no' },
      ],
      json: true,
    });
    expect(parseDispatchArgs(['plan-close', 'plan-1'])).toBe(
      'plan-close needs at least one --assess',
    );
    expect(parseDispatchArgs(['plan-close', 'plan-1', '--assess', 'item-1=weird:1:yes'])).toBe(
      'invalid assessment status: weird',
    );
    expect(parseDispatchArgs(['plan-close', 'plan-1', '--assess', 'item-1=done:1:maybe'])).toBe(
      'invalid obstacle hit: maybe',
    );
    expect(parseDispatchArgs(['plan-close', 'plan-1', '--assess', 'item-1=done:9999:yes'])).toBe(
      'invalid assessment minutes: expected an integer between 0 and 1440',
    );
    expect(parseDispatchArgs(['plan-close', 'plan-1', '--assess', 'garbage'])).toBe(
      'invalid --assess: expected <item_id>=<done|partial|missed>:<minutes>:<yes|partial|no>',
    );
  });

  it('requires a stats range', () => {
    expect(parse(['stats', '--from', '2026-12-01', '--to', '2026-12-08'])).toEqual({
      kind: 'stats',
      from: '2026-12-01',
      to: '2026-12-08',
    });
    expect(parseDispatchArgs(['stats', '--from', '2026-12-01'])).toContain(
      'usage: marvis dispatch stats',
    );
  });
});

describe('runDispatch', () => {
  it('lists items and prints JSON on request', async () => {
    const { client, calls } = clientFor(() => ({ items: [item] }));
    const human = io();
    expect(await runDispatch(client, parse(['item-list']), human.io)).toBe(0);
    expect(calls[0]).toEqual({ method: 'dispatch.item_list', params: {} });
    expect(human.out[0]).toContain('Write report');

    const json = io();
    expect(await runDispatch(client, parse(['item-list', '--json']), json.io)).toBe(0);
    expect(JSON.parse(json.out[0] ?? '')).toEqual({ items: [item] });
  });

  it('adds items through the gateway', async () => {
    const { client, calls } = clientFor(() => ({ item }));
    const output = io();
    expect(
      await runDispatch(
        client,
        parse(['item-add', 'Write report', '--category', 'work', '--estimate', '30']),
        output.io,
      ),
    ).toBe(0);
    expect(calls[0]).toEqual({
      method: 'dispatch.item_add',
      params: { description: 'Write report', category: 'work', estimated_minutes: 30 },
    });
    expect(output.out[0]).toContain('added item-1');
  });

  it('fetches and confirms a plan', async () => {
    const fetchClient = clientFor(() => ({ plan, items: [item] }));
    const fetched = io();
    expect(
      await runDispatch(
        fetchClient.client,
        parse(['plan-get', '--date', '2026-12-08']),
        fetched.io,
      ),
    ).toBe(0);
    expect(fetchClient.calls[0]).toEqual({
      method: 'dispatch.plan_get',
      params: { date: '2026-12-08' },
    });
    expect(fetched.out[0]).toContain('plan 2026-12-08 draft');

    const confirmClient = clientFor(() => ({
      plan: { ...plan, status: 'confirmed' },
      items: [{ ...item, plan_id: plan.id, status: 'pending' }],
    }));
    const confirmed = io();
    expect(
      await runDispatch(confirmClient.client, parse(['plan-confirm', 'plan-1']), confirmed.io),
    ).toBe(0);
    expect(confirmClient.calls[0]).toEqual({
      method: 'dispatch.plan_confirm',
      params: { id: 'plan-1' },
    });
    expect(confirmed.out[0]).toContain('plan 2026-12-08 confirmed');
  });

  it('generates a plan and renders it', async () => {
    const { client, calls } = clientFor(() => ({
      generated: true,
      plan,
      items: [{ ...item, plan_id: plan.id, status: 'pending', is_most_important: true }],
    }));
    const output = io();
    expect(
      await runDispatch(
        client,
        parse(['plan-generate', '--date', '2026-12-08', '--capacity', 'normal']),
        output.io,
      ),
    ).toBe(0);
    expect(calls[0]).toEqual({
      method: 'dispatch.plan_generate',
      params: { date: '2026-12-08', capacity: 'normal' },
    });
    expect(output.out[0]).toContain('plan 2026-12-08 draft');
    expect(output.out[1]).toContain('Write report');
  });

  it('reports an empty generation', async () => {
    const { client } = clientFor(() => ({ generated: false, plan: null, items: [] }));
    const output = io();
    expect(await runDispatch(client, parse(['plan-generate']), output.io)).toBe(0);
    expect(output.out).toEqual(['no eligible items; no plan generated']);
  });

  it('sends close assessments', async () => {
    const { client, calls } = clientFor(() => ({
      plan: { ...plan, status: 'closed' },
      items: [{ ...item, status: 'done', actual_minutes: 30 }],
    }));
    const output = io();
    expect(
      await runDispatch(
        client,
        parse(['plan-close', 'plan-1', '--assess', 'item-1=done:30:yes']),
        output.io,
      ),
    ).toBe(0);
    expect(calls[0]).toEqual({
      method: 'dispatch.plan_close',
      params: {
        id: 'plan-1',
        items: [{ item_id: 'item-1', status: 'done', actual_minutes: 30, obstacle_hit: 'yes' }],
      },
    });
  });

  it('renders carryover flags', async () => {
    const { client } = clientFor(() => ({
      item: { ...item, carryover_count: 2, carryover_of: 'item-0' },
      flagged: true,
    }));
    const output = io();
    expect(await runDispatch(client, parse(['item-carryover', 'item-1']), output.io)).toBe(0);
    expect(output.out[0]).toContain('carried over item-1 -> item-1');
    expect(output.out[0]).toContain('count 2, flagged');
  });

  it('prints dispatch stats', async () => {
    const { client, calls } = clientFor(() => ({
      plans: 2,
      items: { done: 1, partial: 1, missed: 1 },
      estimate_total: 60,
      actual_total: 45,
      obstacle_hits: { yes: 1, partial: 1, no: 1 },
      obstacle_hit_rate: 0.333,
      most_important: { total: 2, done: 1 },
    }));
    const output = io();
    expect(
      await runDispatch(
        client,
        parse(['stats', '--from', '2026-12-08', '--to', '2026-12-10']),
        output.io,
      ),
    ).toBe(0);
    expect(calls[0]).toEqual({
      method: 'dispatch.stats',
      params: { from: '2026-12-08', to: '2026-12-10' },
    });
    expect(output.out.join('\n')).toContain('obstacle hit 0.333');
  });
});
