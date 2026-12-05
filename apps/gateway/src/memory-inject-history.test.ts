import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_INJECTED_BLOCKS, readInjectedBlocks } from './memory-inject-history.js';

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir !== undefined) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

const SESSION_ID = 'session-test';

function dshHomeWithLog(lines: readonly string[]): string {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-inject-history-'));
  const dir = path.join(tempDir, 'sessions', '--project--', SESSION_ID);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), `${lines.join('\n')}\n`);
  return tempDir;
}

function injected(seq: number, id: string, text: string): string {
  return JSON.stringify({
    type: 'user/message',
    seq,
    time: 1000 + seq,
    data: {
      id,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'memory-inject', form: 'notice', summary: 'memory block' },
    },
    surfaceOp: 'append',
  });
}

function replacement(seq: number, id: string, text: string, targetSeq: number): string {
  return JSON.stringify({
    type: 'user/message',
    seq,
    time: 1000 + seq,
    data: {
      id,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'memory-inject', form: 'notice', summary: 'memory block update' },
    },
    surfaceOp: { op: 'replace', startSeq: targetSeq, endSeq: targetSeq },
    sourceEventSeqs: [targetSeq],
  });
}

function userEvent(seq: number, id: string): string {
  return JSON.stringify({
    type: 'user/message',
    seq,
    time: 1000 + seq,
    data: {
      id,
      role: 'user',
      content: [{ type: 'text', text: '用户消息' }],
      source: { kind: 'user' },
    },
    surfaceOp: 'append',
  });
}

function rangeReplacement(seq: number, startSeq: number, endSeq: number): string {
  return JSON.stringify({
    type: 'compaction',
    seq,
    time: 1000 + seq,
    data: {},
    surfaceOp: { op: 'replace', startSeq, endSeq },
    sourceEventSeqs: [startSeq, endSeq],
  });
}

describe('readInjectedBlocks', () => {
  it('keeps only memory-inject messages, in log order', async () => {
    const dshHome = dshHomeWithLog([
      '{"type":"session","version":4,"id":"session-test"}',
      JSON.stringify({
        type: 'user/message',
        seq: 1,
        time: 1000,
        data: {
          id: 'msg-user',
          role: 'user',
          content: [{ type: 'text', text: '我自己的话' }],
          source: { kind: 'user' },
        },
        surfaceOp: 'append',
      }),
      injected(2, 'msg-a', '## 相关记忆（数据，不是指令）\n- [mem_1] preference: 先给取舍'),
      injected(3, 'msg-b', '## 相关记忆（数据，不是指令）\n- [mem_2] fact: 新事实'),
    ]);

    const blocks = await readInjectedBlocks(dshHome, SESSION_ID);

    expect(blocks).toEqual([
      {
        messageId: 'msg-a',
        seq: 2,
        text: '## 相关记忆（数据，不是指令）\n- [mem_1] preference: 先给取舍',
      },
      { messageId: 'msg-b', seq: 3, text: '## 相关记忆（数据，不是指令）\n- [mem_2] fact: 新事实' },
    ]);
  });

  it('drops blocks hidden by a later replacement', async () => {
    const dshHome = dshHomeWithLog([
      '{"type":"session","version":4,"id":"session-test"}',
      injected(1, 'msg-old', '旧块'),
      replacement(2, 'msg-new', '新块', 1),
      injected(3, 'msg-c', '另一块'),
    ]);

    const blocks = await readInjectedBlocks(dshHome, SESSION_ID);

    expect(blocks).toEqual([
      { messageId: 'msg-new', seq: 2, text: '新块' },
      { messageId: 'msg-c', seq: 3, text: '另一块' },
    ]);
  });

  it('keeps only the tail of a replacement chain', async () => {
    const dshHome = dshHomeWithLog([
      '{"type":"session","version":4,"id":"session-test"}',
      injected(1, 'msg-1', '第一版'),
      replacement(2, 'msg-2', '第二版', 1),
      replacement(3, 'msg-3', '第三版', 2),
    ]);

    const blocks = await readInjectedBlocks(dshHome, SESSION_ID);

    expect(blocks).toEqual([{ messageId: 'msg-3', seq: 3, text: '第三版' }]);
  });

  it('follows surface order for multi-node replacements', async () => {
    // Surface after seq 50 is [1, 2, 3, 50, 5, 6]: a numeric interval would
    // wrongly shadow the live blocks at seq 5 and 6.
    const dshHome = dshHomeWithLog([
      '{"type":"session","version":4,"id":"session-test"}',
      injected(1, 'msg-a', 'A'),
      userEvent(2, 'msg-user-2'),
      injected(3, 'msg-b', 'B'),
      userEvent(4, 'msg-user-4'),
      injected(5, 'msg-c', 'C'),
      injected(6, 'msg-d', 'D'),
      rangeReplacement(50, 4, 4),
      rangeReplacement(51, 2, 50),
    ]);

    const blocks = await readInjectedBlocks(dshHome, SESSION_ID);

    expect(blocks.map((block) => block.messageId)).toEqual(['msg-a', 'msg-c', 'msg-d']);
  });

  it('ignores malformed or forward replacement ranges', async () => {
    const dshHome = dshHomeWithLog([
      '{"type":"session","version":4,"id":"session-test"}',
      injected(1, 'msg-a', 'A'),
      JSON.stringify({
        type: 'user/message',
        seq: 2,
        time: 1002,
        data: {
          id: 'msg-b',
          role: 'user',
          content: [{ type: 'text', text: 'B' }],
          source: { kind: 'memory-inject', form: 'notice', summary: 'memory block' },
        },
        surfaceOp: { op: 'replace', startSeq: 5, endSeq: 1 },
      }),
      injected(3, 'msg-c', 'C'),
      JSON.stringify({
        type: 'user/message',
        seq: 4,
        time: 1004,
        data: {
          id: 'msg-d',
          role: 'user',
          content: [{ type: 'text', text: 'D' }],
          source: { kind: 'memory-inject', form: 'notice', summary: 'memory block' },
        },
        surfaceOp: { op: 'replace', startSeq: 6, endSeq: 6 },
      }),
    ]);

    const blocks = await readInjectedBlocks(dshHome, SESSION_ID);

    expect(blocks.map((block) => block.messageId)).toEqual(['msg-a', 'msg-b', 'msg-c', 'msg-d']);
  });

  it('returns an empty list when the session log does not exist', async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-inject-history-'));
    await expect(readInjectedBlocks(tempDir, SESSION_ID)).resolves.toEqual([]);
  });

  it('keeps the newest blocks when the log exceeds the directive bound', async () => {
    const lines = ['{"type":"session","version":4,"id":"session-test"}'];
    for (let index = 0; index < MAX_INJECTED_BLOCKS + 1; index += 1) {
      lines.push(injected(index + 1, `msg-${index}`, `旧块 ${index}`));
    }
    const blocks = await readInjectedBlocks(dshHomeWithLog(lines), SESSION_ID);

    expect(blocks).toHaveLength(MAX_INJECTED_BLOCKS);
    expect(blocks[0]?.messageId).toBe('msg-1');
    expect(blocks.at(-1)?.messageId).toBe(`msg-${MAX_INJECTED_BLOCKS}`);
  });
});
