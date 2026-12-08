import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFileTraceSink } from './trace.js';

const NOW = Date.parse('2026-12-08T08:00:00.000Z');
let dir: string | undefined;

afterEach(() => {
  if (dir !== undefined) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

describe('file trace sink', () => {
  it('appends one JSON line per record, per session, creating the directory', () => {
    dir = path.join(mkdtempSync(path.join(tmpdir(), 'marvis-inject-trace-')), 'inject-traces');
    const sink = createFileTraceSink({ dir, now: () => NOW });

    sink.write('session-1', {
      kind: 'inject',
      trace: {
        turn_id: 'turn-1',
        message_id: 'msg-1',
        scenario: 'chat',
        profile: { maxItems: 5, maxTokens: 600 },
        memory_ids: ['mem_1'],
        scores: [0.8],
        tokens: 20,
        result: 'injected',
      },
    });
    sink.write('session-1', {
      kind: 'replace',
      trace: {
        turn_id: 'turn-2',
        replaced_message_id: 'msg-1',
        replacement_message_id: 'msg-2',
        replaced_seq: 3,
        memory_ids: [],
        stale_ids: ['mem_1'],
        result: 'replaced',
      },
    });

    const lines = readFileSync(path.join(dir, 'session-1.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      v: 1,
      at: '2026-12-08T08:00:00.000Z',
      session_id: 'session-1',
      kind: 'inject',
      trace: { turn_id: 'turn-1', message_id: 'msg-1', memory_ids: ['mem_1'] },
    });
    expect(JSON.parse(lines[1] ?? '')).toMatchObject({
      kind: 'replace',
      trace: { replaced_seq: 3, stale_ids: ['mem_1'] },
    });
  });

  it('keeps opaque session ids as safe file names', () => {
    dir = mkdtempSync(path.join(tmpdir(), 'marvis-inject-trace-'));
    const sink = createFileTraceSink({ dir, now: () => NOW });

    sink.write('../evil', {
      kind: 'replace',
      trace: {
        turn_id: 't',
        replaced_message_id: 'a',
        replacement_message_id: 'b',
        replaced_seq: 0,
        memory_ids: [],
        stale_ids: [],
        result: 'replaced',
      },
    });

    expect(readFileSync(path.join(dir, '.._evil.jsonl'), 'utf8')).toContain(
      '"session_id":"../evil"',
    );
  });
});
