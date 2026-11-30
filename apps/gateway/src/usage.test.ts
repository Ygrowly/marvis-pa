import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { localDayKey, scanUsageDays } from './usage.js';

const dirs: string[] = [];

function createDshHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-usage-'));
  dirs.push(dir);
  return dir;
}

function writeSession(root: string, id: string, lines: readonly unknown[]): void {
  const dir = path.join(root, 'sessions', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl'),
    lines.map((l) => JSON.stringify(l)).join('\n'),
  );
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('scanUsageDays', () => {
  it('groups billed events by local day and folds cache into input tokens', async () => {
    const root = createDshHome();
    const dayA = new Date(2026, 10, 29, 12).getTime();
    const dayB = new Date(2026, 10, 30, 9).getTime();
    const outside = new Date(2026, 10, 28, 12).getTime();
    const now = new Date(2026, 10, 30, 13).getTime();

    writeSession(root, 's1', [
      {
        type: 'assistant/message',
        time: dayA,
        data: { usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 } },
      },
      {
        type: 'assistant/attempt',
        time: dayA,
        data: {
          stream: [
            { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 3, outputTokens: 1 } } },
          ],
        },
      },
      { type: 'user/message', time: dayB, data: {} },
      { type: 'assistant/message', time: dayB, data: {} },
      // totalTokens wins over the parts, so input = 9 - 2 = 7.
      {
        type: 'compaction/summary',
        time: dayB,
        data: { usage: { inputTokens: 5, outputTokens: 2, totalTokens: 9 } },
      },
      {
        type: 'assistant/message',
        time: outside,
        data: { usage: { inputTokens: 99, outputTokens: 99 } },
      },
    ]);
    writeSession(root, 's2', [
      {
        type: 'assistant/message',
        time: dayB,
        data: { usage: { inputTokens: 1, outputTokens: 1, cacheWriteTokens: 4 } },
      },
    ]);

    expect(await scanUsageDays(root, 2, now)).toEqual([
      { day: '2026-11-29', requests: 2, inputTokens: 15, outputTokens: 6, costUsd: null },
      { day: '2026-11-30', requests: 2, inputTokens: 12, outputTokens: 3, costUsd: null },
    ]);
  });

  it('skips invalid lines and returns an empty list for a missing directory', async () => {
    const root = createDshHome();
    const now = new Date(2026, 10, 30, 13).getTime();
    const dir = path.join(root, 'sessions', 's1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'session.v4.jsonl'),
      ['not json', JSON.stringify({ type: 'assistant/message', time: now, data: {} })].join('\n'),
    );

    expect(await scanUsageDays(root, 1, now)).toEqual([]);
    expect(await scanUsageDays(path.join(root, 'missing'), 1, now)).toEqual([]);
  });
});

describe('localDayKey', () => {
  it('uses the host-local calendar date', () => {
    expect(localDayKey(new Date(2026, 0, 2, 23, 59).getTime())).toBe('2026-01-02');
    expect(localDayKey(new Date(2026, 0, 3, 0, 1).getTime())).toBe('2026-01-03');
  });
});
