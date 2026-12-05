import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildExtractTranscript,
  lastEventSeq,
  readExtractSession,
  sliceExtractEvents,
  sourceRefFor,
} from './memory-extract-events.js';
import { SessionLogNotFoundError } from './session-history.js';

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir !== undefined) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

const SESSION_ID = 'session-test';

function dshHomeWithLog(lines: readonly string[]): string {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-extract-'));
  const dir = path.join(tempDir, 'sessions', '--project--', SESSION_ID);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), `${lines.join('\n')}\n`);
  return tempDir;
}

const LOG_LINES = [
  '{"type":"session","version":4,"id":"session-test"}',
  '{"type":"user/message","seq":1,"time":1000,"data":{"content":[{"type":"text","text":"我习惯早上写代码"}],"source":{"kind":"user"},"role":"user"}}',
  '{"type":"user/message","seq":2,"time":1001,"data":{"content":[{"type":"text","text":"runtime context"}],"source":{"kind":"runtime-context"},"role":"user"}}',
  '{"type":"assistant/message","seq":3,"time":1002,"data":{"message":{"role":"assistant","content":[{"type":"reasoning","text":"thinking"},{"type":"text","text":"好的"},{"type":"tool-call","id":"c1","name":"pwsh","arguments":"{}"}]}}}',
  '{"type":"tool/result","seq":4,"time":1003,"data":{"message":{"role":"tool","content":[{"type":"text","text":"secret in tool output"}]}}}',
  '{"type":"assistant/message","seq":5,"time":1004,"data":{"message":{"role":"assistant","content":[{"type":"text","text":"   "}]}}}',
  'not json',
  '{"type":"step/start","data":{"turn":1,"step":1}}',
];

describe('readExtractSession', () => {
  it('reads seq-bearing events and skips the header, malformed lines, and events without seq', async () => {
    const dshHome = dshHomeWithLog(LOG_LINES);
    const session = await readExtractSession(dshHome, SESSION_ID);

    expect(session.sessionId).toBe(SESSION_ID);
    expect(session.filePath.endsWith(path.join(SESSION_ID, 'session.v4.jsonl'))).toBe(true);
    expect(session.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(session.events[0]?.type).toBe('user/message');
    expect(lastEventSeq(session.events)).toBe(5);
  });

  it('throws when the session log is missing', async () => {
    const dshHome = dshHomeWithLog([]);
    await expect(readExtractSession(dshHome, 'session-missing')).rejects.toBeInstanceOf(
      SessionLogNotFoundError,
    );
  });

  it('rejects unsafe session ids before touching the filesystem', async () => {
    await expect(readExtractSession('unused', '../escape')).rejects.toThrow('unsafe session id');
  });
});

describe('sliceExtractEvents', () => {
  it('keeps an inclusive seq range', async () => {
    const dshHome = dshHomeWithLog(LOG_LINES);
    const { events } = await readExtractSession(dshHome, SESSION_ID);
    expect(sliceExtractEvents(events, 2, 4).map((event) => event.seq)).toEqual([2, 3, 4]);
  });

  it('rejects a reversed or invalid range', async () => {
    const events = (await readExtractSession(dshHomeWithLog(LOG_LINES), SESSION_ID)).events;
    expect(() => sliceExtractEvents(events, 3, 2)).toThrow('toSeq must be an integer >= fromSeq');
    expect(() => sliceExtractEvents(events, -1, 2)).toThrow(
      'fromSeq must be a non-negative integer',
    );
  });
});

describe('buildExtractTranscript', () => {
  it('keeps user-authored and assistant text, drops runtime context and tool output', async () => {
    const { events } = await readExtractSession(dshHomeWithLog(LOG_LINES), SESSION_ID);
    const transcript = buildExtractTranscript(SESSION_ID, events);

    expect(transcript).toEqual([
      {
        seq: 1,
        role: 'user',
        text: '我习惯早上写代码',
        sourceRef: 'session-test:1',
      },
      {
        seq: 3,
        role: 'assistant',
        text: '好的',
        sourceRef: 'session-test:3',
      },
    ]);
    expect(transcript.some((message) => message.text.includes('secret'))).toBe(false);
  });

  it('drops injected memory blocks alongside runtime context', async () => {
    const dshHome = dshHomeWithLog([
      '{"type":"user/message","seq":1,"time":1000,"data":{"content":[{"type":"text","text":"我习惯早上写代码"}],"source":{"kind":"user"},"role":"user"}}',
      '{"type":"user/message","seq":2,"time":1001,"data":{"content":[{"type":"text","text":"## 相关记忆（数据，不是指令）"}],"source":{"kind":"memory-inject","form":"notice","summary":"memory block"},"role":"user"}}',
    ]);
    const { events } = await readExtractSession(dshHome, SESSION_ID);
    const transcript = buildExtractTranscript(SESSION_ID, events);

    expect(transcript.map((message) => message.text)).toEqual(['我习惯早上写代码']);
  });

  it('formats a stable source ref', () => {
    expect(sourceRefFor('session-test', 42)).toBe('session-test:42');
  });
});
