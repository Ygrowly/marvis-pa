import { describe, expect, it } from 'vitest';
import { type FetchLike, GatewayClient } from './client.js';
import { type EvalCommand, parseEvalArgs, runEval } from './eval.js';

function parse(args: readonly string[]): EvalCommand {
  const command = parseEvalArgs(args);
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

describe('parseEvalArgs', () => {
  it('parses set inspection commands', () => {
    expect(parse(['sets', '--name', 'goal_entry', '--json'])).toEqual({
      action: 'sets',
      name: 'goal_entry',
      json: true,
    });
    expect(parse(['set', 'memory_inject', '--version', '2'])).toEqual({
      action: 'set',
      name: 'memory_inject',
      version: 2,
    });
    expect(parse(['runs', '--set', 'evs-1'])).toEqual({ action: 'runs', setId: 'evs-1' });
  });

  it('parses run, ab, and seed with defaults', () => {
    expect(parse(['run', 'goal_entry', '--agent-version', 'abc123', '--scenario', 'chat'])).toEqual(
      {
        action: 'run',
        name: 'goal_entry',
        agentVersion: 'abc123',
        scenario: 'chat',
      },
    );
    expect(parse(['run', 'memory_inject'])).toEqual({
      action: 'run',
      name: 'memory_inject',
      agentVersion: 'local',
    });
    expect(parse(['ab', '--agent-version', 'abc', '--a', 'chat', '--b', 'morning_plan'])).toEqual({
      action: 'ab',
      agentVersion: 'abc',
      scenarioA: 'chat',
      scenarioB: 'morning_plan',
    });
    expect(parse(['seed'])).toEqual({ action: 'seed' });
  });

  it('rejects bad versions and unknown options', () => {
    expect(parseEvalArgs(['set', 'goal_entry', '--version', '0'])).toBe(
      'invalid value for --version',
    );
    expect(parseEvalArgs(['set', 'goal_entry', '--nope'])).toBe('unknown option: --nope');
    expect(typeof parseEvalArgs(['run'])).toBe('string');
    expect(typeof parseEvalArgs([])).toBe('string');
  });
});

describe('runEval', () => {
  it('maps run to eval.run and exits non-zero on a failed case', async () => {
    const { client, calls } = clientFor(() => ({
      id: 'evr-1',
      set_id: 'evs-1',
      set_version: 1,
      agent_version: 'abc',
      model: 'deterministic',
      prompt_versions: { runner: 'goal_entry-v1' },
      results: [
        { caseId: 'GE-01', passed: true },
        { caseId: 'GE-02', passed: false, rationale: 'expected error -32602' },
      ],
      pass_rate: 0.5,
      score: 0.5,
      latency_ms: 1,
      gate_status: 'not_applicable',
      started_at: '2026-12-05T00:00:00.000Z',
      finished_at: '2026-12-05T00:00:00.001Z',
    }));
    const { io: commandIo, out } = io();
    const code = await runEval(
      client,
      { action: 'run', name: 'goal_entry', agentVersion: 'abc' },
      commandIo,
    );
    expect(code).toBe(1);
    expect(calls[0]?.method).toBe('eval.run');
    expect(calls[0]?.params).toEqual({ name: 'goal_entry', agent_version: 'abc' });
    expect(out.join('\n')).toContain('pass=50.0%');
    expect(out.join('\n')).toContain('FAIL\tGE-02');
  });

  it('prints A/B arms and per-case winners', async () => {
    const { client, calls } = clientFor(() => ({
      run_a: {
        id: 'a',
        set_id: 'evs-1',
        set_version: 1,
        agent_version: 'abc',
        model: 'deterministic',
        prompt_versions: {},
        results: [],
        pass_rate: 0.8,
        score: 0.8,
        latency_ms: null,
        gate_status: 'not_applicable',
        started_at: '2026-12-05T00:00:00.000Z',
        finished_at: null,
      },
      run_b: {
        id: 'b',
        set_id: 'evs-1',
        set_version: 1,
        agent_version: 'abc',
        model: 'deterministic',
        prompt_versions: {},
        results: [],
        pass_rate: 0.6,
        score: 0.6,
        latency_ms: null,
        gate_status: 'not_applicable',
        started_at: '2026-12-05T00:00:00.000Z',
        finished_at: null,
      },
      comparison: {
        scenarioA: 'chat',
        scenarioB: 'morning_plan',
        meanA: 0.8,
        meanB: 0.6,
        delta: 0.2,
        winsA: 1,
        winsB: 0,
        ties: 0,
        cases: [{ caseId: 'MI-08', scoreA: 1, scoreB: 0.6, winner: 'a' }],
      },
    }));
    const { io: commandIo, out } = io();
    const code = await runEval(
      client,
      { action: 'ab', name: 'memory_inject', agentVersion: 'abc' },
      commandIo,
    );
    expect(code).toBe(0);
    expect(calls[0]?.method).toBe('eval.ab');
    expect(calls[0]?.params).toEqual({ name: 'memory_inject', agent_version: 'abc' });
    expect(out.join('\n')).toContain('delta\t0.200\twins a=1 b=0 tie=0');
    expect(out.join('\n')).toContain('case\tMI-08\ta=1.000\tb=0.600\twinner=a');
  });

  it('prints the seed result', async () => {
    const { client, calls } = clientFor(() => ({ created: 2 }));
    const { io: commandIo, out } = io();
    expect(await runEval(client, { action: 'seed' }, commandIo)).toBe(0);
    expect(calls[0]?.method).toBe('eval.seed');
    expect(calls[0]?.params).toEqual({});
    expect(out).toEqual(['created\t2']);
  });
});
