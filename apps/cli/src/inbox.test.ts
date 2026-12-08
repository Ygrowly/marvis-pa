import { describe, expect, it } from 'vitest';
import { type FetchLike, GatewayClient } from './client.js';
import { type InboxCommand, parseInboxArgs, runInbox } from './inbox.js';

function parse(args: readonly string[]): InboxCommand {
  const command = parseInboxArgs(args);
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

const message = {
  id: 'push-1',
  category: 'morning_plan',
  trigger_id: 'morning_plan',
  summary: 'plan the day',
  channel: 'web',
  priority: 'normal',
  sensitivity: 'normal',
  confirmed_at: null,
  scheduled_at: '2026-12-08T00:30:00.000Z',
  status: 'queued',
  feedback_type: null,
};

describe('parseInboxArgs', () => {
  it('parses list options', () => {
    expect(parse([])).toEqual({ kind: 'list' });
    expect(parse(['--limit', '5', '--json'])).toEqual({ kind: 'list', limit: 5, json: true });
    expect(parseInboxArgs(['--limit', '0'])).toBe(
      'invalid value for --limit: expected an integer between 1 and 200',
    );
  });

  it('parses message transitions', () => {
    expect(parse(['read', 'push-1'])).toEqual({ kind: 'read', id: 'push-1' });
    expect(parse(['answer', 'push-1'])).toEqual({ kind: 'answer', id: 'push-1' });
    expect(parse(['confirm', 'push-1'])).toEqual({ kind: 'confirm', id: 'push-1' });
    expect(parseInboxArgs(['read'])).toBe('usage: marvis inbox read <id>');
  });

  it('parses badcase feedback', () => {
    expect(parse(['badcase', 'push-1', 'too_frequent', '--note', 'too noisy'])).toEqual({
      kind: 'badcase',
      id: 'push-1',
      type: 'too_frequent',
      note: 'too noisy',
    });
    expect(parseInboxArgs(['badcase', 'push-1', 'nonsense'])).toBe(
      'invalid badcase type: nonsense',
    );
    expect(parseInboxArgs(['badcase', 'push-1', 'good', '--note'])).toBe(
      'missing value for --note',
    );
  });

  it('parses stats, pause/resume, and auth', () => {
    expect(parse(['stats', '--days', '30', '--json'])).toEqual({
      kind: 'stats',
      days: 30,
      json: true,
    });
    expect(
      parse([
        'pause',
        '--category',
        'morning_plan',
        '--channel',
        'cli',
        '--until',
        '2026-12-10T00:00:00.000Z',
      ]),
    ).toEqual({
      kind: 'pause',
      category: 'morning_plan',
      channel: 'cli',
      until: '2026-12-10T00:00:00.000Z',
    });
    expect(parse(['resume', '--channel', 'web'])).toEqual({ kind: 'resume', channel: 'web' });
    expect(parse(['auth', '--json'])).toEqual({ kind: 'auth', json: true });
    expect(parseInboxArgs(['pause', '--channel', 'sms'])).toBe(
      'invalid value for --channel: expected cli or web',
    );
    expect(parseInboxArgs(['pause', '--category', 'nope'])).toBe(
      'invalid value for --category: expected morning_plan|evening_review|weekly_review|issue_followup|mastery_due',
    );
    expect(parseInboxArgs(['resume', '--until', '2026-12-10T00:00:00.000Z'])).toBe(
      '--until only applies to pause',
    );
    expect(parseInboxArgs(['stats', '--days', '0'])).toBe(
      'invalid value for --days: expected an integer between 1 and 90',
    );
    expect(parseInboxArgs(['nope'])).toBe('unknown inbox command: nope');
  });
});

describe('runInbox', () => {
  it('renders messages, pending confirmations, and paused categories', async () => {
    const { client, calls } = clientFor(() => ({
      messages: [message],
      pending_confirmation: 1,
      pending: [{ id: 'push-2', category: 'issue_followup' }],
      paused_categories: ['mastery_due'],
    }));
    const { out, io: streams } = io();
    const code = await runInbox(client, { kind: 'list', limit: 10 }, streams);
    expect(code).toBe(0);
    expect(calls).toEqual([{ method: 'proactive.inbox', params: { limit: 10 } }]);
    expect(out).toHaveLength(4);
    expect(out[0]).toContain('morning_plan: plan the day');
    expect(out[0]).toContain('[push-1]');
    expect(out[1]).toContain('1 sensitive message(s) waiting for confirmation');
    expect(out[2]).toContain('marvis inbox confirm push-2');
    expect(out[3]).toContain('paused: mastery_due');
  });

  it('prints empty inboxes and raw JSON', async () => {
    const empty = clientFor(() => ({
      messages: [],
      pending_confirmation: 0,
      pending: [],
      paused_categories: [],
    }));
    const emptyIo = io();
    expect(await runInbox(empty.client, { kind: 'list' }, emptyIo.io)).toBe(0);
    expect(emptyIo.out).toEqual(['inbox empty']);

    const json = clientFor(() => ({
      messages: [message],
      pending_confirmation: 0,
      pending: [],
      paused_categories: [],
    }));
    const jsonIo = io();
    expect(await runInbox(json.client, { kind: 'list', json: true }, jsonIo.io)).toBe(0);
    const parsed = JSON.parse(jsonIo.out[0] ?? '') as { messages: Array<{ id: string }> };
    expect(parsed.messages[0]?.id).toBe('push-1');
  });

  it('marks read, answered, and confirmed through the matching method', async () => {
    for (const kind of ['read', 'answer', 'confirm'] as const) {
      const { client, calls } = clientFor(() => ({
        message: { ...message, status: kind === 'read' ? 'read' : 'answered' },
      }));
      const { out, io: streams } = io();
      expect(await runInbox(client, { kind, id: 'push-1' }, streams)).toBe(0);
      expect(calls[0]?.method).toBe(`proactive.${kind}`);
      expect(out[0]).toContain('push-1');
    }
  });

  it('sends badcase feedback and renders stats', async () => {
    const badcase = clientFor(() => ({ message: { ...message, feedback_type: 'too_late' } }));
    const badcaseIo = io();
    expect(
      await runInbox(
        badcase.client,
        { kind: 'badcase', id: 'push-1', type: 'too_late', note: 'late' },
        badcaseIo.io,
      ),
    ).toBe(0);
    expect(badcase.calls[0]).toEqual({
      method: 'proactive.badcase',
      params: { id: 'push-1', type: 'too_late', note: 'late' },
    });

    const stats = clientFor(() => ({
      from: '2026-12-02T00:00:00.000Z',
      to: '2026-12-09T00:00:00.000Z',
      total: 3,
      by_status: { delivered: 2, answered: 1 },
      by_category: { morning_plan: 3 },
      feedback: { good: 1 },
    }));
    const statsIo = io();
    expect(await runInbox(stats.client, { kind: 'stats', days: 7 }, statsIo.io)).toBe(0);
    expect(statsIo.out[0]).toContain('proactive stats');
    expect(statsIo.out).toContain('  total 3');
    expect(statsIo.out).toContain('  delivered: 2');
    expect(statsIo.out).toContain('  feedback good: 1');
  });

  it('pauses, resumes, and lists authorizations', async () => {
    const pause = clientFor(() => ({ paused: 2 }));
    const pauseIo = io();
    expect(
      await runInbox(pause.client, { kind: 'pause', category: 'morning_plan' }, pauseIo.io),
    ).toBe(0);
    expect(pauseIo.out).toEqual(['paused 2 authorization(s)']);

    const resume = clientFor(() => ({ resumed: 2 }));
    const resumeIo = io();
    expect(await runInbox(resume.client, { kind: 'resume' }, resumeIo.io)).toBe(0);
    expect(resumeIo.out).toEqual(['resumed 2 authorization(s)']);

    const auth = clientFor(() => ({
      authorizations: [
        {
          id: 'auth-1',
          channel: 'web',
          category: 'morning_plan',
          status: 'paused',
          paused_until: null,
          granted_at: '2026-12-08T00:00:00.000Z',
        },
      ],
    }));
    const authIo = io();
    expect(await runInbox(auth.client, { kind: 'auth' }, authIo.io)).toBe(0);
    expect(authIo.out[0]).toMatch(/web\s+morning_plan\s+paused/);
    expect(authIo.out[0]).toContain('[auth-1]');
  });
});
