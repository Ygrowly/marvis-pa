import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_HISTORY_LIMIT,
  readSessionHistory,
  SessionLogNotFoundError,
} from './session-history.js';

const dirs: string[] = [];

function fixture(events: readonly unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-history-'));
  dirs.push(dir);
  const logDir = path.join(dir, 'sessions', 'project-a', 'session-1');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'session.v4.jsonl'),
    events.map((event) => JSON.stringify(event)).join('\n'),
  );
  return dir;
}

const user = (text: string, seq: number) => ({
  type: 'user/message',
  seq,
  time: 1_000 + seq,
  data: { role: 'user', content: [{ type: 'text', text }] },
});

const assistant = (text: string, seq: number) => ({
  type: 'assistant/message',
  seq,
  time: 1_000 + seq,
  data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } },
});

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('readSessionHistory', () => {
  it('extracts user and assistant text and reports the last sequence', async () => {
    const dshHome = fixture([
      { type: 'session', version: 4, id: 'session-1', createdAt: 1 },
      user('hello', 2),
      { type: 'step/start', seq: 3, time: 1_003, data: { turn: 1, step: 1 } },
      assistant('hi there', 4),
      {
        type: 'assistant/message',
        seq: 5,
        time: 1_005,
        data: {
          turn: 1,
          step: 2,
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'first part' },
              { type: 'tool_call', name: 'noop' },
              { type: 'text', text: 'second part' },
            ],
          },
        },
      },
      { type: 'turn/end', seq: 6, time: 1_006, data: { turn: 1, reason: { kind: 'completed' } } },
    ]);

    await expect(readSessionHistory(dshHome, 'session-1')).resolves.toEqual({
      messages: [
        { role: 'user', text: 'hello', seq: 2, time: 1_002 },
        { role: 'assistant', text: 'hi there', seq: 4, time: 1_004 },
        { role: 'assistant', text: 'first part\nsecond part', seq: 5, time: 1_005 },
      ],
      lastSeq: 6,
    });
  });

  it('skips injected runtime context in the user transcript', async () => {
    const dshHome = fixture([
      user('hello', 1),
      {
        type: 'user/message',
        seq: 2,
        time: 1_002,
        data: {
          role: 'user',
          source: { kind: 'runtime-context', form: 'snapshot' },
          content: [{ type: 'text', text: '<system-reminder>cwd</system-reminder>' }],
        },
      },
      assistant('hi', 3),
    ]);

    await expect(readSessionHistory(dshHome, 'session-1')).resolves.toEqual({
      messages: [
        { role: 'user', text: 'hello', seq: 1, time: 1_001 },
        { role: 'assistant', text: 'hi', seq: 3, time: 1_003 },
      ],
      lastSeq: 3,
    });
  });

  it('returns only the last N messages', async () => {
    const dshHome = fixture([
      user('one', 1),
      assistant('two', 2),
      user('three', 3),
      assistant('four', 4),
    ]);

    const result = await readSessionHistory(dshHome, 'session-1', 2);
    expect(result.messages).toEqual([
      { role: 'user', text: 'three', seq: 3, time: 1_003 },
      { role: 'assistant', text: 'four', seq: 4, time: 1_004 },
    ]);
  });

  it('skips malformed lines and messages without text', async () => {
    const dir = fixture([user('kept', 1)]);
    const log = path.join(dir, 'sessions', 'project-a', 'session-1', 'session.v4.jsonl');
    fs.appendFileSync(
      log,
      `\n{"broken":\n${JSON.stringify({
        type: 'assistant/message',
        seq: 2,
        data: { message: { role: 'assistant', content: [{ type: 'tool_call', name: 'x' }] } },
      })}\n`,
    );

    await expect(readSessionHistory(dir, 'session-1')).resolves.toMatchObject({
      messages: [{ role: 'user', text: 'kept' }],
      lastSeq: 2,
    });
  });

  it('reports a missing log and rejects unsafe ids or limits', async () => {
    const dshHome = fixture([]);

    await expect(readSessionHistory(dshHome, 'session-missing')).rejects.toBeInstanceOf(
      SessionLogNotFoundError,
    );
    await expect(readSessionHistory(dshHome, '../session-1')).rejects.toThrow('unsafe session id');
    await expect(readSessionHistory(dshHome, 'session-1', 0)).rejects.toThrow('history limit');
    await expect(readSessionHistory(dshHome, 'session-1', MAX_HISTORY_LIMIT + 1)).rejects.toThrow(
      'history limit',
    );
  });

  it('does not report an unreadable store as a missing session', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-history-broken-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'sessions'), 'not a directory');

    const error = await readSessionHistory(dir, 'session-1').catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SessionLogNotFoundError);
  });
});
