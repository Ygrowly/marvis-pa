import type { MemoryDetail, MemorySummary } from '@marvis/shared';
import { describe, expect, it } from 'vitest';
import { type FetchLike, GatewayClient } from './client.js';
import { type MemoryCommand, parseMemoryArgs, runMemory } from './memory.js';

function parse(args: readonly string[]): MemoryCommand {
  const command = parseMemoryArgs(args);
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

function summary(overrides: Partial<MemorySummary> = {}): MemorySummary {
  return {
    id: 'mem-1',
    kind: 'preference',
    content: '面试时不喜欢被问八股',
    origin: 'inferred',
    sensitivity: 'normal',
    scope_type: 'user',
    scope_id: 'owner',
    authority: 'agent',
    pinned: false,
    subject_type: null,
    subject_id: null,
    importance: 6,
    confidence: 0.3,
    status: 'candidate',
    supersedes_id: null,
    superseded_at: null,
    created_at: '2026-11-20T08:00:00.000Z',
    updated_at: '2026-11-20T08:00:00.000Z',
    last_retrieved_at: null,
    retrieved_count: 0,
    last_used_at: null,
    used_count: 0,
    feedback_score: 0,
    evidence_count: 1,
    ...overrides,
  };
}

function detail(overrides: Partial<MemorySummary> = {}): MemoryDetail {
  return {
    memory: summary(overrides),
    evidence: [
      {
        id: 'mev-1',
        memory_id: 'mem-1',
        source_ref: 'evt-1',
        observed_at: '2026-11-20',
        session_ref: 'session-a',
        excerpt: null,
        created_at: '2026-11-20T08:00:00.000Z',
      },
    ],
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

describe('parseMemoryArgs', () => {
  it('defaults list to candidate and parses filters', () => {
    expect(parse(['list'])).toEqual({ action: 'list', status: 'candidate' });
    expect(
      parse([
        'list',
        '--status',
        'all',
        '--kind',
        'fact',
        '--scope',
        'project',
        '--scope-id',
        'p1',
        '--limit',
        '10',
        '--offset',
        '2',
        '--json',
      ]),
    ).toEqual({
      action: 'list',
      status: 'all',
      kind: 'fact',
      scopeType: 'project',
      scopeId: 'p1',
      limit: 10,
      offset: 2,
      json: true,
    });
  });

  it('requires scope and scope-id together', () => {
    expect(parseMemoryArgs(['list', '--scope', 'project'])).toContain('together');
    expect(parseMemoryArgs(['list', '--scope-id', 'p1'])).toContain('together');
  });

  it('parses search, supersede, and update', () => {
    expect(parse(['search', '面试技巧', '--limit', '5'])).toEqual({
      action: 'search',
      query: '面试技巧',
      limit: 5,
    });
    expect(parse(['supersede', 'mem-old', 'mem-new', '--reason', 'changed'])).toEqual({
      action: 'supersede',
      oldId: 'mem-old',
      newId: 'mem-new',
      reason: 'changed',
    });
    expect(parse(['update', 'mem-1', '--content', '新内容', '--importance', '3'])).toEqual({
      action: 'update',
      id: 'mem-1',
      content: '新内容',
      importance: 3,
    });
  });

  it('rejects bad update and unknown options', () => {
    expect(parseMemoryArgs(['update', 'mem-1'])).toContain('at least one');
    expect(parseMemoryArgs(['update', 'mem-1', '--importance', '0'])).toContain('between 1 and 10');
    expect(parseMemoryArgs(['list', '--nope'])).toContain('unknown option');
    expect(parseMemoryArgs(['list', '--offset', '100001'])).toContain('between 0 and 100000');
    expect(parseMemoryArgs(['nope'])).toContain('usage: marvis memory');
  });

  it('parses include-sensitive on actions and show', () => {
    expect(parse(['confirm', 'mem-1', '--include-sensitive'])).toEqual({
      action: 'confirm',
      id: 'mem-1',
      includeSensitive: true,
    });
    expect(parse(['show', 'mem-1', '--include-sensitive'])).toEqual({
      action: 'show',
      id: 'mem-1',
      includeSensitive: true,
    });
  });

  it('parses extract with an optional range and scope', () => {
    expect(parse(['extract', 'session-1'])).toEqual({
      action: 'extract',
      sessionId: 'session-1',
    });
    expect(
      parse([
        'extract',
        'session-1',
        '--from',
        '2',
        '--to',
        '5',
        '--scope',
        'project',
        '--scope-id',
        'p1',
        '--json',
      ]),
    ).toEqual({
      action: 'extract',
      sessionId: 'session-1',
      fromSeq: 2,
      toSeq: 5,
      scopeType: 'project',
      scopeId: 'p1',
      json: true,
    });
    expect(parseMemoryArgs(['extract'])).toContain('usage: marvis memory extract');
    expect(parseMemoryArgs(['extract', 'session-1', '--from', '5', '--to', '2'])).toContain(
      'less than',
    );
    expect(parseMemoryArgs(['extract', 'session-1', '--scope', 'project'])).toContain('together');
    expect(parseMemoryArgs(['extract', 'session-1', '--from', '-1'])).toContain('non-negative');
  });
});

describe('runMemory', () => {
  it('lists candidates through memory.list', async () => {
    const { client, calls } = clientFor(() => ({ memories: [summary()] }));
    const { io: commandIo, out } = io();

    await expect(runMemory(client, parse(['list']), commandIo)).resolves.toBe(0);
    expect(calls[0]).toMatchObject({ method: 'memory.list', params: { status: 'candidate' } });
    expect(out.join('\n')).toContain('mem-1');
    expect(out.join('\n')).toContain('candidate');
  });

  it('confirms a candidate and prints the new status', async () => {
    const { client, calls } = clientFor(() => detail({ status: 'active', authority: 'user' }));
    const { io: commandIo, out } = io();

    await expect(runMemory(client, parse(['confirm', 'mem-1']), commandIo)).resolves.toBe(0);
    expect(calls[0]).toEqual({ method: 'memory.confirm', params: { id: 'mem-1' } });
    expect(out.join('\n')).toBe('confirmed mem-1 (active)');
  });

  it('sends include_sensitive for actions when requested', async () => {
    const { client, calls } = clientFor(() => detail({ status: 'active', authority: 'user' }));
    const { io: commandIo } = io();

    await expect(
      runMemory(client, parse(['confirm', 'mem-1', '--include-sensitive']), commandIo),
    ).resolves.toBe(0);
    expect(calls[0]).toEqual({
      method: 'memory.confirm',
      params: { id: 'mem-1', include_sensitive: true },
    });
  });

  it('shows a memory with evidence and supports JSON', async () => {
    const { client, calls } = clientFor(() => detail());
    const { io: commandIo, out } = io();

    await expect(
      runMemory(client, parse(['show', 'mem-1', '--include-sensitive']), commandIo),
    ).resolves.toBe(0);
    expect(calls[0]).toEqual({
      method: 'memory.get',
      params: { id: 'mem-1', include_sensitive: true },
    });
    expect(out.join('\n')).toContain('evidence    1');
    expect(out.join('\n')).toContain('evt-1');

    out.length = 0;
    await expect(runMemory(client, parse(['show', 'mem-1', '--json']), commandIo)).resolves.toBe(0);
    const parsed = JSON.parse(out.join('\n')) as MemoryDetail;
    expect(parsed.memory.id).toBe('mem-1');
    expect(parsed.evidence).toHaveLength(1);
  });

  it('sends supersede old and new ids', async () => {
    const { client, calls } = clientFor(() => ({
      superseded: detail({ status: 'superseded' }),
      active: detail({ id: 'mem-2', status: 'active' }),
    }));
    const { io: commandIo, out } = io();

    await expect(
      runMemory(client, parse(['supersede', 'mem-1', 'mem-2']), commandIo),
    ).resolves.toBe(0);
    expect(calls[0]).toEqual({
      method: 'memory.supersede',
      params: { old_id: 'mem-1', new_id: 'mem-2' },
    });
    expect(out.join('\n')).toBe('superseded mem-1 -> mem-2 (active)');
  });

  it('runs extraction and reports the run record', async () => {
    const run = {
      id: 'mex-1',
      session_id: 'session-1',
      from_event_id: 'session-1:1',
      to_event_id: 'session-1:3',
      trigger: 'manual',
      status: 'completed',
      counts: {
        candidates_created: 1,
        candidates_merged: 0,
        conflicts_proposed: 0,
        skipped_count: 0,
      },
      model: 'fake-model',
      cost_usd: null,
      error: null,
      skip_reason: null,
      started_at: '2026-12-02T00:00:00.000Z',
      finished_at: '2026-12-02T00:00:01.000Z',
    };
    const { client, calls } = clientFor(() => run);
    const { io: commandIo, out } = io();

    await expect(
      runMemory(client, parse(['extract', 'session-1', '--from', '1']), commandIo),
    ).resolves.toBe(0);
    expect(calls[0]).toEqual({
      method: 'memory.extract',
      params: { session_id: 'session-1', from_seq: 1 },
    });
    expect(out.join('\n')).toContain('created=1');
    expect(out.join('\n')).toContain('session-1:1 -> session-1:3');
  });

  it('returns 1 when the extraction run failed', async () => {
    const { client } = clientFor(() => ({
      id: 'mex-1',
      session_id: 'session-1',
      from_event_id: 'session-1:0',
      to_event_id: 'session-1:3',
      trigger: 'manual',
      status: 'failed',
      counts: {
        candidates_created: 0,
        candidates_merged: 0,
        conflicts_proposed: 0,
        skipped_count: 0,
      },
      model: 'fake-model',
      cost_usd: null,
      error: 'model_error',
      skip_reason: null,
      started_at: '2026-12-02T00:00:00.000Z',
      finished_at: '2026-12-02T00:00:01.000Z',
    }));
    const { io: commandIo, out } = io();

    await expect(runMemory(client, parse(['extract', 'session-1']), commandIo)).resolves.toBe(1);
    expect(out.join('\n')).toContain('error: model_error');
  });
});
