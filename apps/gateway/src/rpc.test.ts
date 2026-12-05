import { describe, expect, it } from 'vitest';
import { BudgetExtraError } from './budget.js';
import type { MemoryExtractRunner } from './memory-extract-service.js';
import { handleRpc, RPC_ERROR_CODES } from './rpc.js';
import { SessionLogNotFoundError } from './session-history.js';
import type { SessionListOptions, SessionRecord, SessionRepository } from './session-store.js';
import {
  CancelUnavailableError,
  type ChatCancelResult,
  type ChatSendInput,
  type ChatSendResult,
  type ChatService,
  ClientMsgInUseError,
  SessionBusyError,
  SessionNotFoundError,
  TurnNotFoundError,
} from './turn-runner.js';

type TestRepository = SessionRepository & { readonly listOptions: SessionListOptions[] };

function session(id: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id,
    dshSessionId: id,
    title: null,
    status: 'active',
    lastEventAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function createRepository(records: readonly SessionRecord[] = []): TestRepository {
  const rows = new Map(records.map((record) => [record.id, record]));
  const listOptions: SessionListOptions[] = [];

  return {
    listOptions,
    async upsertSession(input) {
      const existing = rows.get(input.dshSessionId);
      const now = new Date().toISOString();
      rows.set(input.dshSessionId, {
        id: input.dshSessionId,
        dshSessionId: input.dshSessionId,
        title: input.title ?? existing?.title ?? null,
        status: existing?.status ?? 'active',
        lastEventAt: input.lastEventAt ?? existing?.lastEventAt ?? null,
        createdAt: existing?.createdAt ?? input.createdAt ?? now,
        updatedAt: now,
      });
    },
    async getSession(id) {
      return rows.get(id) ?? null;
    },
    async listSessions(options = {}) {
      listOptions.push(options);
      const filtered = [...rows.values()].filter(
        (record) => options.status === undefined || record.status === options.status,
      );
      return filtered
        .sort((a, b) => (b.lastEventAt ?? '').localeCompare(a.lastEventAt ?? ''))
        .slice(0, options.limit ?? 100);
    },
    async archiveSession(id) {
      const record = rows.get(id);
      if (record === undefined || record.status === 'archived') {
        return false;
      }
      rows.set(id, { ...record, status: 'archived' });
      return true;
    },
    async markMissing() {
      return 0;
    },
    async countSessions() {
      return rows.size;
    },
    async replaceUsageDaily() {},
    async listUsageDaily() {
      return [];
    },
    async close() {},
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

describe('handleRpc session methods', () => {
  it('lists sessions and exposes snake_case fields', async () => {
    const repo = createRepository([
      session('s1', { title: 'First', lastEventAt: '2026-01-01T00:00:00.000Z' }),
      session('s2', { title: 'Second', lastEventAt: '2026-01-02T00:00:00.000Z' }),
    ]);

    const response = await handleRpc(request('session.list'), { sessions: repo });
    expect(response).toMatchObject({
      jsonrpc: '2.0',
      id: 'req-1',
      result: {
        sessions: [
          {
            id: 's2',
            dsh_session_id: 's2',
            title: 'Second',
            status: 'active',
            last_event_at: '2026-01-02T00:00:00.000Z',
          },
          { id: 's1', title: 'First' },
        ],
      },
    });
  });

  it('passes status and limit filters through', async () => {
    const repo = createRepository([session('s1')]);
    const response = await handleRpc(request('session.list', { status: 'archived', limit: 5 }), {
      sessions: repo,
    });

    expect(response).toMatchObject({ result: { sessions: [] } });
    expect(repo.listOptions).toEqual([{ status: 'archived', limit: 5 }]);
  });

  it('rejects invalid list params', async () => {
    const repo = createRepository();
    for (const params of [
      { status: 'deleted' },
      { limit: 0 },
      { limit: 501 },
      { limit: 1.5 },
      { limit: '5' },
      [],
    ]) {
      const response = await handleRpc(request('session.list', params), { sessions: repo });
      expect(response).toMatchObject({ error: { code: RPC_ERROR_CODES.invalidParams } });
    }
  });

  it('archives a session idempotently and rejects unsafe ids', async () => {
    const repo = createRepository([session('s1')]);

    await expect(
      handleRpc(request('session.archive', { session_id: 's1' }), { sessions: repo }),
    ).resolves.toMatchObject({ result: { archived: true } });
    await expect(
      handleRpc(request('session.archive', { session_id: 's1' }), { sessions: repo }),
    ).resolves.toMatchObject({ result: { archived: false } });
    await expect(
      handleRpc(request('session.archive', { session_id: '../s1' }), { sessions: repo }),
    ).resolves.toMatchObject({ error: { code: RPC_ERROR_CODES.invalidParams } });
  });

  it('triggers session_end extraction only on the archive transition', async () => {
    const repo = createRepository([session('s1')]);
    const seen: string[] = [];
    const extract: MemoryExtractRunner = {
      async extractSession() {
        throw new Error('not used by session.archive');
      },
      extractOnSessionEnd(sessionId) {
        seen.push(sessionId);
      },
    };

    await handleRpc(request('session.archive', { session_id: 's1' }), {
      sessions: repo,
      extract,
    });
    await handleRpc(request('session.archive', { session_id: 's1' }), {
      sessions: repo,
      extract,
    });

    expect(seen).toEqual(['s1']);
  });

  it('resumes an indexed session and reports missing ones', async () => {
    const repo = createRepository([session('s1')]);

    await expect(
      handleRpc(request('session.resume', { session_id: 's1' }), { sessions: repo }),
    ).resolves.toMatchObject({ result: { session_id: 's1', resumed: true } });
    await expect(
      handleRpc(request('session.resume', { session_id: 's2' }), { sessions: repo }),
    ).resolves.toMatchObject({
      error: { code: RPC_ERROR_CODES.sessionNotFound, data: { session_id: 's2' } },
    });
  });

  it('requires a session repository', async () => {
    for (const method of ['session.list', 'session.archive', 'session.resume']) {
      const response = await handleRpc(request(method, { session_id: 's1' }), {});
      expect(response).toMatchObject({
        error: { code: RPC_ERROR_CODES.sessionUnavailable },
      });
    }
  });

  it('maps repository failures to sessionUnavailable', async () => {
    const repo: SessionRepository = {
      ...createRepository(),
      async listSessions() {
        throw new Error('db closed');
      },
    };
    const response = await handleRpc(request('session.list'), { sessions: repo });
    expect(response).toMatchObject({
      error: { code: RPC_ERROR_CODES.sessionUnavailable },
    });
  });
});

describe('handleRpc session.history', () => {
  it('returns the transcript with a snake_case envelope', async () => {
    const calls: Array<[string, number]> = [];
    const response = await handleRpc(request('session.history', { session_id: 'session-1' }), {
      history: (sessionId, limit) => {
        calls.push([sessionId, limit]);
        return {
          messages: [{ role: 'assistant', text: 'hi', seq: 4, time: 1_004 }],
          lastSeq: 6,
        };
      },
    });

    expect(calls).toEqual([['session-1', 50]]);
    expect(response).toEqual({
      jsonrpc: '2.0',
      id: 'req-1',
      result: {
        session_id: 'session-1',
        messages: [{ role: 'assistant', text: 'hi', seq: 4, time: 1_004 }],
        last_seq: 6,
      },
    });
  });

  it('passes an explicit limit and rejects invalid params', async () => {
    const calls: number[] = [];
    const history = (_sessionId: string, limit: number) => {
      calls.push(limit);
      return { messages: [], lastSeq: null };
    };

    await handleRpc(request('session.history', { session_id: 'session-1', limit: 5 }), { history });
    expect(calls).toEqual([5]);

    for (const params of [
      undefined,
      {},
      { session_id: '../bad' },
      { session_id: 'session-1', limit: 0 },
      { session_id: 'session-1', limit: 201 },
      { session_id: 'session-1', limit: 1.5 },
      { session_id: 'session-1', limit: '5' },
      [],
    ]) {
      const response = await handleRpc(request('session.history', params), { history });
      expect(response).toMatchObject({ error: { code: RPC_ERROR_CODES.invalidParams } });
    }
    expect(calls).toEqual([5]);
  });

  it('maps a missing log to sessionNotFound and read failures to unavailable', async () => {
    const missing = await handleRpc(request('session.history', { session_id: 'session-404' }), {
      history: () => {
        throw new SessionLogNotFoundError('session-404');
      },
    });
    expect(missing).toMatchObject({
      error: {
        code: RPC_ERROR_CODES.sessionNotFound,
        data: { session_id: 'session-404' },
      },
    });

    const broken = await handleRpc(request('session.history', { session_id: 'session-1' }), {
      history: () => {
        throw new Error('disk');
      },
    });
    expect(broken).toMatchObject({
      error: { code: RPC_ERROR_CODES.sessionUnavailable },
    });

    await expect(
      handleRpc(request('session.history', { session_id: 'session-1' }), {}),
    ).resolves.toMatchObject({
      error: { code: RPC_ERROR_CODES.sessionUnavailable },
    });
  });
});

describe('handleRpc protocol errors', () => {
  it('rejects non-object bodies and missing jsonrpc', async () => {
    for (const body of [null, [], 'x', {}, { id: 1, method: 'session.list' }]) {
      const response = await handleRpc(body, {});
      expect(response).toMatchObject({
        jsonrpc: '2.0',
        error: { code: RPC_ERROR_CODES.invalidRequest },
      });
    }
  });

  it('rejects a missing or unknown method', async () => {
    for (const method of [undefined, '', 'unknown.method']) {
      const response = await handleRpc(
        { jsonrpc: '2.0', id: 'req-1', ...(method === undefined ? {} : { method }) },
        {},
      );
      expect(response).toMatchObject({
        jsonrpc: '2.0',
        id: 'req-1',
        error: {
          code:
            method === undefined || method === ''
              ? RPC_ERROR_CODES.invalidRequest
              : RPC_ERROR_CODES.methodNotFound,
        },
      });
    }
  });

  it('preserves string and numeric ids and rejects invalid ids', async () => {
    const repo = createRepository();
    await expect(
      handleRpc({ jsonrpc: '2.0', id: 7, method: 'session.list' }, { sessions: repo }),
    ).resolves.toMatchObject({ id: 7 });
    await expect(
      handleRpc({ jsonrpc: '2.0', id: { bad: true }, method: 'session.list' }, { sessions: repo }),
    ).resolves.toMatchObject({ id: null, error: { code: RPC_ERROR_CODES.invalidRequest } });
  });
});

function createChat(overrides: Partial<ChatService> = {}): ChatService & {
  readonly sends: ChatSendInput[];
  readonly cancels: string[];
} {
  const sends: ChatSendInput[] = [];
  const cancels: string[] = [];
  return {
    sends,
    cancels,
    send: async (input): Promise<ChatSendResult> => {
      sends.push(input);
      return { turnId: 'turn-1', sessionId: input.sessionId ?? 'session-new' };
    },
    cancel(turnId): ChatCancelResult {
      cancels.push(turnId);
      return { cancelled: true };
    },
    ...overrides,
  };
}

describe('handleRpc chat methods', () => {
  it('accepts chat.send and maps extra_budget to the runner input', async () => {
    const chat = createChat();
    const response = await handleRpc(
      request('chat.send', {
        text: 'hello',
        session_id: 'session-1',
        client_msg_id: 'msg-1',
        extra_budget: { steps: 2, minutes: 3, tokens: 1000 },
      }),
      { chat },
    );

    expect(response).toEqual({
      jsonrpc: '2.0',
      id: 'req-1',
      result: { turn_id: 'turn-1', session_id: 'session-1' },
    });
    expect(chat.sends).toEqual([
      {
        text: 'hello',
        sessionId: 'session-1',
        clientMsgId: 'msg-1',
        extraBudget: { steps: 2, minutes: 3, tokens: 1000 },
      },
    ]);
  });

  it('reports a replayed turn without inventing a new one', async () => {
    const chat = createChat({
      send: async () => ({ turnId: 'turn-9', sessionId: 'session-1', replayed: true }),
    });
    const response = await handleRpc(request('chat.send', { text: 'hi' }), { chat });
    expect(response).toMatchObject({
      result: { turn_id: 'turn-9', session_id: 'session-1', replayed: true },
    });
  });

  it('rejects invalid chat.send params', async () => {
    const chat = createChat();
    const invalid = [
      undefined,
      {},
      { text: '   ' },
      { text: 'hi', session_id: '../bad' },
      { text: 'hi', client_msg_id: 'bad id' },
      { text: 'hi', extra_budget: { steps: 0 } },
      { text: 'hi', extra_budget: { tokens: 1.5 } },
      { text: 'hi', extra_budget: [] },
    ];
    for (const params of invalid) {
      const response = await handleRpc(request('chat.send', params), { chat });
      expect(response).toMatchObject({ error: { code: RPC_ERROR_CODES.invalidParams } });
    }
    expect(chat.sends).toHaveLength(0);
  });

  it('maps runner errors to application codes', async () => {
    const cases: readonly [Error, number][] = [
      [new BudgetExtraError('too much'), RPC_ERROR_CODES.invalidParams],
      [new SessionBusyError('session-1'), RPC_ERROR_CODES.sessionBusy],
      [new SessionNotFoundError('session-missing'), RPC_ERROR_CODES.sessionNotFound],
      [new ClientMsgInUseError('msg-1'), RPC_ERROR_CODES.clientMsgInUse],
      [new Error('boom'), RPC_ERROR_CODES.sessionUnavailable],
    ];
    for (const [error, code] of cases) {
      const chat = createChat({
        send: async () => {
          throw error;
        },
      });
      const response = await handleRpc(request('chat.send', { text: 'hi' }), { chat });
      expect(response).toMatchObject({ error: { code } });
    }
  });

  it('reports which explicit session was not found', async () => {
    const chat = createChat({
      send: async () => {
        throw new SessionNotFoundError('session-missing');
      },
    });
    const response = await handleRpc(request('chat.send', { text: 'hi' }), { chat });
    expect(response).toMatchObject({
      error: { code: RPC_ERROR_CODES.sessionNotFound, data: { session_id: 'session-missing' } },
    });
  });

  it('returns unavailable when the runner is not wired', async () => {
    await expect(handleRpc(request('chat.send', { text: 'hi' }), {})).resolves.toMatchObject({
      error: { code: RPC_ERROR_CODES.sessionUnavailable },
    });
    await expect(
      handleRpc(request('chat.cancel', { turn_id: 'turn-1' }), {}),
    ).resolves.toMatchObject({ error: { code: RPC_ERROR_CODES.sessionUnavailable } });
  });

  it('accepts chat.cancel and maps unknown turns', async () => {
    const chat = createChat();
    await expect(
      handleRpc(request('chat.cancel', { turn_id: 'turn-1' }), { chat }),
    ).resolves.toEqual({ jsonrpc: '2.0', id: 'req-1', result: { cancelled: true } });
    expect(chat.cancels).toEqual(['turn-1']);

    const missing = createChat({
      cancel: () => {
        throw new TurnNotFoundError('turn-404');
      },
    });
    await expect(
      handleRpc(request('chat.cancel', { turn_id: 'turn-404' }), { chat: missing }),
    ).resolves.toMatchObject({
      error: { code: RPC_ERROR_CODES.sessionNotFound, data: { turn_id: 'turn-404' } },
    });

    const unavailable = createChat({
      cancel: () => {
        throw new CancelUnavailableError('disk');
      },
    });
    await expect(
      handleRpc(request('chat.cancel', { turn_id: 'turn-1' }), { chat: unavailable }),
    ).resolves.toMatchObject({ error: { code: RPC_ERROR_CODES.sessionUnavailable } });
  });

  it('rejects invalid chat.cancel params', async () => {
    const chat = createChat();
    for (const params of [undefined, {}, { turn_id: '' }, { turn_id: 'bad id' }]) {
      const response = await handleRpc(request('chat.cancel', params), { chat });
      expect(response).toMatchObject({ error: { code: RPC_ERROR_CODES.invalidParams } });
    }
    expect(chat.cancels).toHaveLength(0);
  });
});
