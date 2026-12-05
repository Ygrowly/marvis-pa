import type { DatabaseSync } from 'node:sqlite';
import type { MemoryDetail, MemorySearchHit, MemorySummary } from '@marvis/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import type { ExtractRunRecord } from './memory-extract-runs.js';
import type { MemoryExtractRunner } from './memory-extract-service.js';
import {
  type MemoryCreateInput,
  type MemoryEvidenceInput,
  SqliteMemoryRepository,
} from './memory-store.js';
import { handleRpc, RPC_ERROR_CODES } from './rpc.js';
import { SessionLogNotFoundError } from './session-history.js';

const dbs: DatabaseSync[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) {
    db.close();
  }
});

function memoryStore(now = Date.parse('2026-11-30T08:00:00.000Z')): SqliteMemoryRepository {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  return new SqliteMemoryRepository(db, { now: () => now });
}

function evidence(sourceRef: string, observedAt: string, sessionRef?: string): MemoryEvidenceInput {
  return {
    sourceRef,
    observedAt,
    ...(sessionRef === undefined ? {} : { sessionRef }),
  };
}

function memoryInput(overrides: Partial<MemoryCreateInput> = {}): MemoryCreateInput {
  return {
    kind: 'preference',
    content: '面试时不喜欢被问八股',
    origin: 'inferred',
    importance: 6,
    evidence: [evidence('evt-1', '2026-11-20', 'session-a')],
    ...overrides,
  };
}

function request(method: string, params?: unknown, id: string | number = 'req-1') {
  return {
    jsonrpc: '2.0',
    id,
    method,
    ...(params === undefined ? {} : { params }),
  };
}

function resultOf<T>(response: Awaited<ReturnType<typeof handleRpc>>): T {
  if ('error' in response) {
    throw new Error(`RPC failed: ${response.error.message}`);
  }
  return response.result as T;
}

function extractRun(overrides: Partial<ExtractRunRecord> = {}): ExtractRunRecord {
  return {
    id: 'mex-1',
    sessionId: 'session-a',
    fromEventId: 'session-a:0',
    toEventId: 'session-a:3',
    trigger: 'manual',
    status: 'completed',
    counts: {
      candidatesCreated: 1,
      candidatesMerged: 0,
      conflictsProposed: 0,
      skippedCount: 0,
    },
    model: 'fake-model',
    costUsd: null,
    error: null,
    skipReason: null,
    startedAt: '2026-12-02T00:00:00.000Z',
    finishedAt: '2026-12-02T00:00:01.000Z',
    ...overrides,
  };
}

describe('handleRpc memory methods', () => {
  it('lists the default user scope and redacts sensitive content', async () => {
    const memory = memoryStore();
    const candidate = await memory.create(memoryInput({ content: '候选记忆' }));
    await memory.create(memoryInput({ content: '活跃记忆', origin: 'user_stated' }));
    const sensitive = await memory.create(
      memoryInput({ content: '敏感内容', sensitivity: 'sensitive' }),
    );
    await memory.create(
      memoryInput({
        content: '项目记忆',
        scopeType: 'project',
        scopeId: 'project-1',
      }),
    );

    const response = await handleRpc(request('memory.list', { status: 'candidate' }), { memory });
    const result = resultOf<{ memories: MemorySummary[] }>(response);
    expect(new Set(result.memories.map((item) => item.id))).toEqual(
      new Set([candidate.id, sensitive.id]),
    );
    expect(result.memories.map((item) => item.content)).toContain('[redacted:sensitive]');
    expect(result.memories.map((item) => item.content)).not.toContain('敏感内容');
    expect(result.memories.every((item) => item.scope_type === 'user')).toBe(true);

    const original = await handleRpc(
      request('memory.list', { status: 'candidate', include_sensitive: true }),
      { memory },
    );
    expect(
      resultOf<{ memories: MemorySummary[] }>(original).memories.map((item) => item.content),
    ).toContain('敏感内容');
  });

  it('returns a memory with evidence and maps unknown ids', async () => {
    const memory = memoryStore();
    const created = await memory.create(memoryInput({ content: '要点' }));

    const response = await handleRpc(request('memory.get', { id: created.id }), { memory });
    const detail = resultOf<MemoryDetail>(response);
    expect(detail.memory.id).toBe(created.id);
    expect(detail.evidence).toHaveLength(1);

    const missing = await handleRpc(request('memory.get', { id: 'mem-missing' }), { memory });
    expect(missing).toMatchObject({
      error: { code: RPC_ERROR_CODES.memoryNotFound, data: { memory_id: 'mem-missing' } },
    });
  });

  it('only returns sensitive content with include_sensitive', async () => {
    const memory = memoryStore();
    const created = await memory.create(
      memoryInput({ content: '敏感内容', sensitivity: 'sensitive' }),
    );

    const redacted = await handleRpc(request('memory.get', { id: created.id }), { memory });
    expect(resultOf<MemoryDetail>(redacted).memory.content).toBe('[redacted:sensitive]');

    const original = await handleRpc(
      request('memory.get', { id: created.id, include_sensitive: true }),
      { memory },
    );
    expect(resultOf<MemoryDetail>(original).memory.content).toBe('敏感内容');
  });

  it('returns sensitive content from mutations only with include_sensitive', async () => {
    const memory = memoryStore();
    const created = await memory.create(
      memoryInput({ content: '敏感候选', sensitivity: 'sensitive' }),
    );

    const redacted = await handleRpc(request('memory.confirm', { id: created.id }), { memory });
    expect(resultOf<MemoryDetail>(redacted).memory.content).toBe('[redacted:sensitive]');

    const original = await handleRpc(
      request('memory.confirm', { id: created.id, include_sensitive: true }),
      { memory },
    );
    expect(resultOf<MemoryDetail>(original).memory.content).toBe('敏感候选');
  });

  it('searches with filters and rejects bad search params', async () => {
    const memory = memoryStore();
    await memory.create(memoryInput({ content: '面试技巧需要复盘' }));

    const response = await handleRpc(request('memory.search', { query: '面试技巧' }), { memory });
    const result = resultOf<{ results: MemorySearchHit[] }>(response);
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.results[0]?.memory.content).toContain('面试技巧');
    expect(typeof result.results[0]?.score).toBe('number');

    for (const params of [{}, { query: '' }, { query: '面试', limit: 101 }]) {
      const bad = await handleRpc(request('memory.search', params), { memory });
      expect(bad).toMatchObject({ error: { code: RPC_ERROR_CODES.invalidParams } });
    }
  });

  it('confirms, rejects, archives, and forgets with user authority', async () => {
    const memory = memoryStore();
    const candidate = await memory.create(memoryInput({ content: '待确认' }));
    const confirmed = await handleRpc(request('memory.confirm', { id: candidate.id }), { memory });
    expect(resultOf<MemoryDetail>(confirmed).memory).toMatchObject({
      status: 'active',
      authority: 'user',
    });

    const rejected = await memory.create(memoryInput({ content: '待拒绝' }));
    const rejectedResponse = await handleRpc(
      request('memory.reject', { id: rejected.id, reason: 'not true' }),
      { memory },
    );
    expect(resultOf<MemoryDetail>(rejectedResponse).memory.status).toBe('archived');
    expect(await memory.listRejections({ includeLifted: true })).toHaveLength(1);

    const archived = await memory.create(memoryInput({ content: '待归档' }));
    const archivedResponse = await handleRpc(request('memory.archive', { id: archived.id }), {
      memory,
    });
    expect(resultOf<MemoryDetail>(archivedResponse).memory.status).toBe('archived');
    expect(await memory.listRejections({ includeLifted: true })).toHaveLength(1);

    const forgotten = await memory.create(
      memoryInput({ content: '要遗忘', origin: 'user_stated' }),
    );
    const forgottenResponse = await handleRpc(request('memory.forget', { id: forgotten.id }), {
      memory,
    });
    expect(resultOf<MemoryDetail>(forgottenResponse).memory.status).toBe('archived');
    expect(await memory.listRejections({ includeLifted: true })).toHaveLength(2);
  });

  it('pins and unpins active memories', async () => {
    const memory = memoryStore();
    const created = await memory.create(
      memoryInput({ content: '方案先给取舍', origin: 'user_stated' }),
    );

    const pinned = await handleRpc(request('memory.pin', { id: created.id }), { memory });
    expect(resultOf<MemoryDetail>(pinned).memory).toMatchObject({
      pinned: true,
      authority: 'user',
    });

    const unpinned = await handleRpc(request('memory.unpin', { id: created.id }), { memory });
    expect(resultOf<MemoryDetail>(unpinned).memory.pinned).toBe(false);
  });

  it('updates content, importance, and sensitivity through JSON-RPC', async () => {
    const memory = memoryStore();
    const created = await memory.create(memoryInput({ content: '旧内容' }));

    const response = await handleRpc(
      request('memory.update', {
        id: created.id,
        content: '新内容',
        importance: 3,
        sensitivity: 'sensitive',
      }),
      { memory },
    );
    expect(resultOf<MemoryDetail>(response).memory.content).toBe('[redacted:sensitive]');

    const stored = await memory.get(created.id, { includeSensitive: true });
    expect(stored?.content).toBe('新内容');
    expect(stored?.importance).toBe(3);
    expect(stored?.sensitivity).toBe('sensitive');

    for (const params of [
      { id: created.id },
      { id: created.id, importance: 0 },
      { id: created.id, sensitivity: 'secret' },
    ]) {
      const bad = await handleRpc(request('memory.update', params), { memory });
      expect(bad).toMatchObject({ error: { code: RPC_ERROR_CODES.invalidParams } });
    }
  });

  it('supersedes with user confirmation and writes the old value tombstone', async () => {
    const memory = memoryStore();
    const old = await memory.create(
      memoryInput({
        kind: 'fact',
        content: '目标岗位是后端',
        origin: 'user_stated',
        subjectType: 'goal',
        subjectId: 'job',
      }),
    );
    const replacement = await memory.create(
      memoryInput({
        kind: 'fact',
        content: '目标岗位是 AI 产品',
        subjectType: 'goal',
        subjectId: 'job',
        supersedesId: old.id,
        evidence: [evidence('evt-2', '2026-11-30', 'session-b')],
      }),
    );

    const response = await handleRpc(
      request('memory.supersede', { old_id: old.id, new_id: replacement.id }),
      { memory },
    );
    const result = resultOf<{ superseded: MemoryDetail; active: MemoryDetail }>(response);
    expect(result.superseded.memory.status).toBe('superseded');
    expect(result.active.memory.status).toBe('active');
    expect(result.active.memory.authority).toBe('user');
    expect(await memory.listRejections({ includeLifted: true })).toHaveLength(1);
  });

  it('maps state, rejected-value, and missing-store errors', async () => {
    const memory = memoryStore();
    const candidate = await memory.create(memoryInput({ content: '会被拒绝' }));
    await handleRpc(request('memory.reject', { id: candidate.id }), { memory });

    const state = await handleRpc(request('memory.confirm', { id: candidate.id }), { memory });
    expect(state).toMatchObject({ error: { code: RPC_ERROR_CODES.memoryState } });

    const other = await memory.create(memoryInput({ content: '另一个候选' }));
    const rejected = await handleRpc(
      request('memory.update', { id: other.id, content: '会被拒绝' }),
      { memory },
    );
    expect(rejected).toMatchObject({ error: { code: RPC_ERROR_CODES.memoryRejected } });

    const missing = await handleRpc(request('memory.list'), {});
    expect(missing).toMatchObject({ error: { code: RPC_ERROR_CODES.memoryUnavailable } });
  });

  it('rejects malformed memory params', async () => {
    const memory = memoryStore();
    for (const [method, params] of [
      ['memory.list', { status: 'deleted' }],
      ['memory.list', { limt: 5 }],
      ['memory.list', { scope_type: 'project' }],
      ['memory.list', { limit: 501 }],
      ['memory.get', {}],
      ['memory.get', { id: 'mem-1', extra: true }],
      ['memory.search', { query: '面试', offset: 0 }],
      ['memory.confirm', { id: '' }],
      ['memory.confirm', { id: 'mem-1', include_sensitiv: true }],
      ['memory.supersede', { old_id: 'a', new_id: 'a' }],
    ] as const) {
      const response = await handleRpc(request(method, params), { memory });
      expect(response).toMatchObject({ error: { code: RPC_ERROR_CODES.invalidParams } });
    }
  });

  it('runs memory.extract and returns the run record', async () => {
    const calls: Array<{ sessionId: string; trigger: string; options: unknown }> = [];
    const extract: MemoryExtractRunner = {
      async extractSession(sessionId, trigger, options) {
        calls.push({ sessionId, trigger, options });
        return extractRun();
      },
      extractOnSessionEnd() {},
    };

    const response = await handleRpc(
      request('memory.extract', { session_id: 'session-a', from_seq: 1, to_seq: 3 }),
      { extract },
    );
    const result = resultOf<Record<string, unknown>>(response);

    expect(result).toMatchObject({
      id: 'mex-1',
      session_id: 'session-a',
      status: 'completed',
      counts: { candidates_created: 1, skipped_count: 0 },
    });
    expect(calls).toEqual([
      { sessionId: 'session-a', trigger: 'manual', options: { fromSeq: 1, toSeq: 3 } },
    ]);
  });

  it('rejects malformed memory.extract params', async () => {
    const extract: MemoryExtractRunner = {
      async extractSession() {
        return extractRun();
      },
      extractOnSessionEnd() {},
    };
    for (const params of [
      {},
      { session_id: '../escape' },
      { session_id: 'session-a', from_seq: 3, to_seq: 2 },
      { session_id: 'session-a', scope_type: 'project' },
      { session_id: 'session-a', scope_id: 'owner' },
      { session_id: 'session-a', extra: true },
    ]) {
      const response = await handleRpc(request('memory.extract', params), { extract });
      expect(response).toMatchObject({ error: { code: RPC_ERROR_CODES.invalidParams } });
    }
  });

  it('reports extraction as unavailable without a runner or a missing log', async () => {
    const missing = await handleRpc(request('memory.extract', { session_id: 'session-a' }), {});
    expect(missing).toMatchObject({ error: { code: RPC_ERROR_CODES.memoryUnavailable } });

    const extract: MemoryExtractRunner = {
      async extractSession(sessionId) {
        throw new SessionLogNotFoundError(sessionId);
      },
      extractOnSessionEnd() {},
    };
    const notFound = await handleRpc(request('memory.extract', { session_id: 'session-a' }), {
      extract,
    });
    expect(notFound).toMatchObject({ error: { code: RPC_ERROR_CODES.sessionNotFound } });
  });
});
