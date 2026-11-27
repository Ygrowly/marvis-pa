import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ToolPermissionError, ToolPolicy } from './permissions.js';

type ApprovalFake = { request: (request: unknown) => Promise<string> };

function fakeContext(approval?: ApprovalFake): Context {
  return {
    get: (name: string) => (name === 'approval' ? approval : undefined),
  } as unknown as Context;
}

function exec(): Pick<ToolExecution, 'agent' | 'callId' | 'signal'> {
  return {
    agent: { session: { id: 'sess-1' } },
    callId: 'call-1',
    signal: new AbortController().signal,
  } as unknown as Pick<ToolExecution, 'agent' | 'callId' | 'signal'>;
}

describe('tool policy', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'marvis-tools-policy-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function auditRecords(): unknown[] {
    return readFileSync(path.join(dir, 'tool-audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  }

  it('allows L1 without an approval service and audits it', async () => {
    const policy = new ToolPolicy(fakeContext(), { auditDir: dir });
    await policy.authorize('file_read', 'L1', exec(), 'a.txt');

    expect(auditRecords()).toEqual([
      expect.objectContaining({
        tool: 'file_read',
        level: 'L1',
        decision: 'allowed',
        sessionId: 'sess-1',
        detail: 'a.txt',
      }),
    ]);
  });

  it('fails L2/L3 closed when no approval service is mounted', async () => {
    const policy = new ToolPolicy(fakeContext(), { auditDir: dir });

    await expect(policy.authorize('memory_note', 'L2', exec())).rejects.toThrow(
      ToolPermissionError,
    );
    await expect(policy.authorize('web_search', 'L3', exec())).rejects.toThrow(
      'mounts no approval service',
    );
    expect(auditRecords().map((record) => (record as { decision: string }).decision)).toEqual([
      'no-approval-service',
      'no-approval-service',
    ]);
  });

  it('runs L2 when the approval service allows once', async () => {
    const requests: unknown[] = [];
    const policy = new ToolPolicy(
      fakeContext({
        request: async (request) => {
          requests.push(request);
          return 'allowed-once';
        },
      }),
      { auditDir: dir },
    );

    await policy.authorize('memory_note', 'L2', exec(), 'append 10 chars');

    expect(requests).toEqual([
      expect.objectContaining({
        toolName: 'memory_note',
        reason: 'L2 memory_note: append 10 chars',
      }),
    ]);
    expect(auditRecords()[0]).toMatchObject({ decision: 'allowed' });
  });

  it('records rejected and cancelled outcomes', async () => {
    for (const outcome of ['rejected', 'cancelled'] as const) {
      const policy = new ToolPolicy(fakeContext({ request: async () => outcome }), {
        auditDir: dir,
      });
      await expect(policy.authorize('web_search', 'L3', exec())).rejects.toThrow(outcome);
    }
    expect(auditRecords().map((record) => (record as { decision: string }).decision)).toEqual([
      'rejected',
      'cancelled',
    ]);
  });
});
