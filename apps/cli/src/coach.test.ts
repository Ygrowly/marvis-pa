import { describe, expect, it } from 'vitest';
import { type FetchLike, GatewayClient } from './client.js';
import { type CoachCommand, parseCoachArgs, runCoach } from './coach.js';

function parse(args: readonly string[]): CoachCommand {
  const command = parseCoachArgs(args);
  if (typeof command === 'string') throw new Error(command);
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

describe('parseCoachArgs', () => {
  it('parses goal-create and goal-update', () => {
    expect(
      parse([
        'goal-create',
        '--title',
        '讲清 RAG',
        '--deadline',
        '2026-12-31',
        '--metric',
        '10 次对话',
        '--action',
        '提交录音',
        '--status',
        'active',
        '--json',
      ]),
    ).toEqual({
      action: 'goal-create',
      title: '讲清 RAG',
      deadline: '2026-12-31',
      targetMetric: '10 次对话',
      verifiableAction: '提交录音',
      status: 'active',
      json: true,
    });

    expect(parse(['goal-update', 'goal-1', '--title', '新标题', '--status', 'paused'])).toEqual({
      action: 'goal-update',
      goalId: 'goal-1',
      patch: { title: '新标题', status: 'paused' },
    });
  });

  it('parses obstacle, strategy, breakpoint, and summary commands', () => {
    expect(parse(['obstacle-add', 'goal-1', '有资料但没练'])).toEqual({
      action: 'obstacle-add',
      goalId: 'goal-1',
      description: '有资料但没练',
    });
    expect(parse(['obstacle-main', 'obs-1', '--week-start', '2026-12-01'])).toEqual({
      action: 'obstacle-main',
      obstacleId: 'obs-1',
      weekStart: '2026-12-01',
    });
    expect(
      parse([
        'strategy-add',
        'goal-1',
        'obs-1',
        '闭卷讲 + 改错',
        '--dose',
        '3 次/周',
        '--review',
        '2026-12-15',
      ]),
    ).toEqual({
      action: 'strategy-add',
      goalId: 'goal-1',
      obstacleId: 'obs-1',
      description: '闭卷讲 + 改错',
      dose: '3 次/周',
      reviewDate: '2026-12-15',
    });
    expect(
      parse(['breakpoint-propose', 'goal-1', 'RAG 三段机制', '--profile', 'technical']),
    ).toEqual({
      action: 'breakpoint-propose',
      goalId: 'goal-1',
      title: 'RAG 三段机制',
      profileId: 'technical',
    });
    expect(parse(['summary', 'goal-1', '--json'])).toEqual({
      action: 'summary',
      goalId: 'goal-1',
      json: true,
    });
  });

  it('rejects malformed commands', () => {
    expect(parseCoachArgs(['goal-create', '--title', 'x'])).toContain('usage: marvis coach');
    expect(parseCoachArgs(['goal-update', 'goal-1'])).toContain('at least one field');
    expect(parseCoachArgs(['strategy-add', 'goal-1', 'obs-1'])).toContain('usage: marvis coach');
    expect(parseCoachArgs(['unknown'])).toContain('usage: marvis coach');
  });
});

describe('runCoach', () => {
  it('maps goal-create and summary to the coach RPC methods', async () => {
    const responses: Record<string, unknown> = {
      'coach.goal_create': {
        id: 'goal-1',
        title: '讲清 RAG',
        deadline: '2026-12-31',
        status: 'draft',
      },
      'coach.summary': {
        goal: { id: 'goal-1', title: '讲清 RAG', deadline: '2026-12-31', status: 'draft' },
        obstacles: [],
        strategies: [],
        mastery: null,
      },
    };
    const { client, calls } = clientFor((body) => responses[body.method]);
    const output = io();

    expect(
      await runCoach(
        client,
        parse([
          'goal-create',
          '--title',
          '讲清 RAG',
          '--deadline',
          '2026-12-31',
          '--metric',
          '10 次对话',
          '--action',
          '提交录音',
        ]),
        output.io,
      ),
    ).toBe(0);
    expect(calls[0]).toEqual({
      method: 'coach.goal_create',
      params: {
        title: '讲清 RAG',
        deadline: '2026-12-31',
        target_metric: '10 次对话',
        verifiable_action: '提交录音',
      },
    });
    expect(output.out[0]).toContain('goal-1');

    expect(await runCoach(client, parse(['summary', 'goal-1']), output.io)).toBe(0);
    expect(calls[1]).toEqual({
      method: 'coach.summary',
      params: { goal_id: 'goal-1' },
    });
    expect(output.out).toContain('breakpoints\t0');
  });

  it('maps breakpoint-propose and prints the breakpoint id', async () => {
    const { client, calls } = clientFor(() => ({
      breakpoint: { id: 'bp-1', current_stage: 'K0', status: 'learning' },
      obstacle_id: 'obs-1',
    }));
    const output = io();

    expect(
      await runCoach(
        client,
        parse([
          'breakpoint-propose',
          'goal-1',
          'RAG 三段机制',
          '--profile',
          'technical',
          '--obstacle',
          'obs-1',
        ]),
        output.io,
      ),
    ).toBe(0);
    expect(calls[0]).toEqual({
      method: 'coach.breakpoint_propose',
      params: {
        goal_id: 'goal-1',
        title: 'RAG 三段机制',
        profile_id: 'technical',
        obstacle_id: 'obs-1',
      },
    });
    expect(output.out[0]).toContain('bp-1');
  });
});
