import { describe, expect, it } from 'vitest';
import { type FetchLike, GatewayClient } from './client.js';
import { type IssueCommand, issueUsage, parseIssueArgs, runIssue } from './issue.js';

function parse(args: readonly string[]): IssueCommand {
  const command = parseIssueArgs(args);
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

const issue = {
  id: 'issue-1',
  title: 'Interview stall',
  status: 'diagnosing',
  source_type: 'user',
  occurrence_count: 2,
  is_complex: true,
  is_stuck: false,
  diagnosis: {
    triage: 'other',
    route: null,
    procrastination_cause: 'self_deception',
    note: null,
  },
  success_condition: null,
  current_solution_id: null,
  follow_up_at: null,
  resolution_note: null,
};

const solution = {
  id: 'solution-1',
  status: 'proposed',
  description: 'Write a 30-second script',
  dose: null,
  follow_up_at: null,
  result_note: null,
};

describe('parseIssueArgs', () => {
  it('parses create, list, and get', () => {
    expect(
      parse([
        'create',
        'Interview stall',
        '--source',
        'review',
        '--ref',
        'review:1',
        '--evidence',
        'a',
        '--evidence',
        'b',
        '--json',
      ]),
    ).toEqual({
      kind: 'create',
      title: 'Interview stall',
      source: 'review',
      ref: 'review:1',
      evidence: ['a', 'b'],
      json: true,
    });
    expect(parse(['list', '--status', 'experimenting', '--limit', '10'])).toEqual({
      kind: 'list',
      status: 'experimenting',
      limit: 10,
    });
    expect(parse(['get', 'issue-1'])).toEqual({ kind: 'get', id: 'issue-1' });
    expect(parseIssueArgs(['list', '--status', 'nope'])).toContain('invalid value for --status');
    expect(parseIssueArgs(['list', '--limit', '0'])).toContain('invalid value for --limit');
    expect(parseIssueArgs(['get'])).toContain('usage: marvis issue get');
  });

  it('parses diagnose and solution patches', () => {
    expect(parse(['diagnose', 'issue-1', '--patch', '{"triage":"other"}'])).toEqual({
      kind: 'diagnose',
      id: 'issue-1',
      patch: { triage: 'other' },
    });
    expect(parseIssueArgs(['diagnose', 'issue-1', '--patch', '["x"]'])).toContain(
      'patch must be a JSON object',
    );
    expect(parse(['add-solutions', 'issue-1', '--patch', '[{"description":"one"}]'])).toEqual({
      kind: 'add-solutions',
      id: 'issue-1',
      solutions: [{ description: 'one' }],
    });
    expect(
      parse(['add-solutions', 'issue-1', '--patch', '{"solutions":[{"description":"one"}]}']),
    ).toEqual({
      kind: 'add-solutions',
      id: 'issue-1',
      solutions: [{ description: 'one' }],
    });
    expect(parseIssueArgs(['add-solutions', 'issue-1', '--patch', '[]'])).toContain(
      'non-empty JSON array',
    );
  });

  it('parses select, schedule, follow-up, close, due, and stats', () => {
    expect(
      parse([
        'select',
        'issue-1',
        'solution-1',
        '--success',
        'Under 30s',
        '--follow-up',
        '2026-12-15',
        '--dose',
        '7 days',
        '--json',
      ]),
    ).toEqual({
      kind: 'select',
      id: 'issue-1',
      solution: 'solution-1',
      success: 'Under 30s',
      followUp: '2026-12-15',
      dose: '7 days',
      json: true,
    });
    expect(parse(['schedule', 'issue-1', '--minutes', '20', '--obstacle', 'drifts'])).toEqual({
      kind: 'schedule',
      id: 'issue-1',
      minutes: 20,
      obstacle: 'drifts',
    });
    expect(
      parse([
        'follow-up',
        'issue-1',
        '--outcome',
        'continue',
        '--note',
        'not done',
        '--follow-up',
        '2026-12-18',
        '--evidence',
        'dispatch:1',
      ]),
    ).toEqual({
      kind: 'follow-up',
      id: 'issue-1',
      outcome: 'continue',
      note: 'not done',
      followUp: '2026-12-18',
      evidence: ['dispatch:1'],
    });
    expect(
      parse(['close', 'issue-1', '--outcome', 'dropped', '--note', 'not reproducible']),
    ).toEqual({
      kind: 'close',
      id: 'issue-1',
      outcome: 'dropped',
      note: 'not reproducible',
      evidence: [],
    });
    expect(parse(['due', '--date', '2026-12-15'])).toEqual({ kind: 'due', date: '2026-12-15' });
    expect(parse(['stats', '--from', '2026-12-01', '--to', '2026-12-31'])).toEqual({
      kind: 'stats',
      from: '2026-12-01',
      to: '2026-12-31',
    });
    expect(parseIssueArgs(['follow-up', 'issue-1', '--outcome', 'nope', '--note', 'x'])).toContain(
      'invalid value for --outcome',
    );
    expect(parseIssueArgs(['close', 'issue-1', '--outcome', 'resolve', '--note', 'x'])).toContain(
      'invalid value for --outcome',
    );
    expect(parseIssueArgs(['select', 'issue-1', 'solution-1'])).toContain(
      'usage: marvis issue select',
    );
    expect(parseIssueArgs(['schedule', 'issue-1', '--minutes', '0', '--obstacle', 'x'])).toContain(
      'invalid value for --minutes',
    );
  });

  it('prints usage for unknown subcommands', () => {
    expect(parseIssueArgs([])).toBe(issueUsage());
    expect(parseIssueArgs(['nope'])).toBe(issueUsage());
  });
});

describe('runIssue', () => {
  it('creates and lists issues', async () => {
    const created = io();
    const fakeCreated = clientFor(() => ({ issue, deduplicated: false }));
    expect(
      await runIssue(
        fakeCreated.client,
        {
          kind: 'create',
          title: 'Interview stall',
          source: 'user',
          ref: 'cli',
          evidence: ['review:1'],
        },
        created.io,
      ),
    ).toBe(0);
    expect(created.out.join('\n')).toContain('created issue');
    expect(created.out.join('\n')).toContain('issue-1');
    expect(created.out.join('\n')).toContain('repeats:2');
    expect(fakeCreated.calls[0]).toMatchObject({
      method: 'issue.create',
      params: {
        title: 'Interview stall',
        source_type: 'user',
        source_ref: 'cli',
        evidence_refs: ['review:1'],
      },
    });

    const listed = io();
    const fakeList = clientFor(() => ({ issues: [issue] }));
    expect(await runIssue(fakeList.client, { kind: 'list', status: 'diagnosing' }, listed.io)).toBe(
      0,
    );
    expect(listed.out.join('\n')).toContain('diagnosing');
    expect(listed.out.join('\n')).toContain('issue-1');

    const empty = io();
    const fakeEmpty = clientFor(() => ({ issues: [] }));
    expect(await runIssue(fakeEmpty.client, { kind: 'list' }, empty.io)).toBe(0);
    expect(empty.out).toEqual(['no issues']);
  });

  it('renders issue detail with solutions and diagnostics', async () => {
    const detail = io();
    const fake = clientFor(() => ({ issue, solutions: [solution] }));
    expect(await runIssue(fake.client, { kind: 'get', id: 'issue-1' }, detail.io)).toBe(0);
    const text = detail.out.join('\n');
    expect(text).toContain('issue issue-1 diagnosing repeats:2');
    expect(text).toContain('[complex]');
    expect(text).toContain('triage other');
    expect(text).toContain('procrastination:self_deception');
    expect(text).toContain('proposed');
    expect(text).toContain('solution-1');
  });

  it('handles experiments, due items, and stats', async () => {
    const selected = io();
    const fakeSelect = clientFor(() => ({
      issue: { ...issue, status: 'experimenting', follow_up_at: '2026-12-15' },
    }));
    expect(
      await runIssue(
        fakeSelect.client,
        {
          kind: 'select',
          id: 'issue-1',
          solution: 'solution-1',
          success: 'Under 30s',
          followUp: '2026-12-15',
          dose: '7 days',
        },
        selected.io,
      ),
    ).toBe(0);
    expect(selected.out.join('\n')).toContain('experimenting issue-1 until 2026-12-15');

    const due = io();
    const fakeDue = clientFor(() => ({
      issues: [
        { issue: { ...issue, status: 'experimenting', follow_up_at: '2026-12-15' }, overdue: true },
      ],
    }));
    expect(await runIssue(fakeDue.client, { kind: 'due', date: '2026-12-16' }, due.io)).toBe(0);
    expect(due.out.join('\n')).toContain('overdue');
    expect(due.out.join('\n')).toContain('2026-12-15');

    const stats = io();
    const fakeStats = clientFor(() => ({
      issues: {
        total: 1,
        open: 0,
        diagnosing: 0,
        experimenting: 1,
        resolved: 0,
        escalated: 0,
        dropped: 0,
        complex: 1,
        stuck: 0,
        average_survival_days: null,
        average_open_age_days: 2,
      },
      solutions: { total: 1, proposed: 0, trying: 1, worked: 0, ruled_out: 0, abandoned: 0 },
      by_source: { review: 0, dispatch: 0, user: 1, mastery: 0 },
    }));
    expect(
      await runIssue(
        fakeStats.client,
        { kind: 'stats', from: '2026-12-01', to: '2026-12-31' },
        stats.io,
      ),
    ).toBe(0);
    expect(stats.out.join('\n')).toContain('issues 1');
    expect(stats.out.join('\n')).toContain('solutions 1');
    expect(stats.out.join('\n')).toContain('user 1');
  });

  it('emits raw JSON with --json', async () => {
    const out = io();
    const fake = clientFor(() => ({ issue }));
    expect(
      await runIssue(
        fake.client,
        {
          kind: 'diagnose',
          id: 'issue-1',
          patch: { triage: 'other' },
          json: true,
        },
        out.io,
      ),
    ).toBe(0);
    expect(JSON.parse(out.out[0] ?? '{}')).toHaveProperty('issue.id', 'issue-1');
    expect(fake.calls[0]).toMatchObject({
      method: 'issue.diagnose',
      params: { id: 'issue-1', triage: 'other' },
    });
  });
});
