import { describe, expect, it } from 'vitest';
import { formatReplaySummary, replaySession } from './replay.js';

const HEADER = {
  type: 'session',
  version: 4,
  id: 'session-test',
  createdAt: 0,
  cwd: 'E:\\tmp',
  isSeeded: false,
  delegationDepth: 0,
};

function event(seq: number, type: string, data: Record<string, unknown> = {}) {
  return { type, seq, time: seq, data };
}

function jsonl(records: unknown[]): string {
  return records.map((record) => JSON.stringify(record)).join('\n');
}

function failureStream(message: string) {
  return [
    {
      type: 'chunk',
      chunk: { type: 'finish', reason: { kind: 'error', failure: { message } } },
    },
  ];
}

describe('replaySession', () => {
  it('replays a closed session and keeps the final error', () => {
    const summary = replaySession(
      jsonl([
        HEADER,
        event(0, 'turn/start', { turn: 1 }),
        event(1, 'step/start', { turn: 1, step: 1 }),
        event(2, 'system/message', { turn: 1, step: 1 }),
        event(3, 'user/message', {}),
        event(4, 'assistant/attempt', { turn: 1, step: 1, stream: failureStream('missing key') }),
        event(5, 'step/end', { turn: 1, step: 1 }),
        event(6, 'turn/end', {
          turn: 1,
          reason: { kind: 'error', error: { message: 'missing key' } },
        }),
      ]),
    );

    expect(summary.id).toBe('session-test');
    expect(summary.eventCount).toBe(7);
    expect(summary.lastSeq).toBe(6);
    expect(summary.turns).toBe(1);
    expect(summary.steps).toBe(1);
    expect(summary.openTurns).toEqual([]);
    expect(summary.messages).toEqual({ system: 1, user: 1, assistant: 0 });
    expect(summary.outcome).toEqual({ kind: 'error', message: 'missing key' });
    expect(summary.warnings).toEqual([]);
  });

  it('reports a truncated session as an open turn', () => {
    const summary = replaySession(
      jsonl([
        HEADER,
        event(0, 'turn/start', { turn: 1 }),
        event(1, 'step/start', { turn: 1, step: 1 }),
      ]),
    );

    expect(summary.openTurns).toEqual([1]);
    expect(summary.warnings).toContain('turn 1 started but not closed');
    expect(summary.warnings).toContain('step 1.1 started but not closed');
  });

  it('warns on sequence gaps and malformed lines', () => {
    const summary = replaySession(
      `${jsonl([HEADER, event(0, 'turn/start', { turn: 1 }), event(2, 'turn/end', { turn: 1 })])}\nnot json\n`,
    );

    expect(summary.warnings).toContain('line 3: seq gap, expected 1, got 2');
    expect(summary.warnings).toContain('line 4: invalid JSON');
  });

  it('warns when the header is missing', () => {
    const summary = replaySession(jsonl([event(0, 'turn/start', { turn: 1 })]));

    expect(summary.id).toBe('unknown');
    expect(summary.warnings).toContain('line 1: first record is not a session header');
  });

  it('formats a readable summary', () => {
    const text = formatReplaySummary(
      replaySession(
        jsonl([
          HEADER,
          event(0, 'turn/start', { turn: 1 }),
          event(1, 'turn/end', { turn: 1, reason: { kind: 'stop' } }),
        ]),
      ),
    );

    expect(text).toContain('session session-test');
    expect(text).toContain('events 2, last seq 1');
    expect(text).toContain('outcome stop');
    expect(text).toContain('warnings: none');
  });
});
