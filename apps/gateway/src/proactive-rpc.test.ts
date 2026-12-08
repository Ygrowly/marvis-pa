import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { SqliteProactiveRepository } from './proactive-store.js';
import { handleRpc, RPC_ERROR_CODES } from './rpc.js';

const dbs: DatabaseSync[] = [];
const HOUR = 60 * 60 * 1000;

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function deps(): { proactive: SqliteProactiveRepository } {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  const proactive = new SqliteProactiveRepository(db);
  proactive.seedDefaultAuthorizations();
  return { proactive };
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

function errorOf(response: Awaited<ReturnType<typeof handleRpc>>): {
  code: number;
  message: string;
} {
  if (!('error' in response)) {
    throw new Error('expected an RPC error');
  }
  return response.error;
}

function enqueue(
  proactive: SqliteProactiveRepository,
  overrides: Partial<Parameters<SqliteProactiveRepository['enqueue']>[0]> & {
    dedupeKey: string;
  },
) {
  const now = Date.now();
  return proactive.enqueue({
    category: 'morning_plan',
    channel: 'web',
    scheduledAt: new Date(now).toISOString(),
    staleAfter: new Date(now + HOUR).toISOString(),
    ...overrides,
  });
}

interface MessagePayload {
  id: string;
  category: string;
  summary: string | null;
  status: string;
  feedback_type: string | null;
}

describe('proactive RPC', () => {
  it('reports the proactive surface unavailable without a repository', async () => {
    const response = await handleRpc(request('proactive.inbox'), {});
    expect(errorOf(response).code).toBe(RPC_ERROR_CODES.proactiveUnavailable);
  });

  it('lists, authorizes, pauses, and resumes authorizations', async () => {
    const { proactive } = deps();
    const listed = resultOf<{ authorizations: Array<{ id: string; status: string }> }>(
      await handleRpc(request('proactive.list'), { proactive }),
    );
    expect(listed.authorizations).toHaveLength(10);

    const authorized = resultOf<{
      authorization: { channel: string; category: string; window_start: string | null };
    }>(
      await handleRpc(
        request('proactive.authorize', {
          channel: 'web',
          category: 'morning_plan',
          window_start: '08:00',
          window_end: '10:00',
          days_of_week: [1, 2, 3],
        }),
        { proactive },
      ),
    );
    expect(authorized.authorization.channel).toBe('web');
    expect(authorized.authorization.window_start).toBe('08:00');

    expect(
      errorOf(
        await handleRpc(
          request('proactive.authorize', { channel: 'feishu', category: 'morning_plan' }),
          { proactive },
        ),
      ).code,
    ).toBe(RPC_ERROR_CODES.invalidParams);

    const paused = resultOf<{ paused: number }>(
      await handleRpc(request('proactive.pause', { category: 'morning_plan' }), { proactive }),
    );
    expect(paused.paused).toBe(2);
    const resumed = resultOf<{ resumed: number }>(
      await handleRpc(request('proactive.resume', { category: 'morning_plan' }), { proactive }),
    );
    expect(resumed.resumed).toBe(2);
  });

  it('maps unknown and terminal pushes to their error codes', async () => {
    const { proactive } = deps();
    expect(
      errorOf(await handleRpc(request('proactive.revoke', { id: 'auth-missing' }), { proactive }))
        .code,
    ).toBe(RPC_ERROR_CODES.proactiveNotFound);

    const sent = enqueue(proactive, {
      dedupeKey: 'stale-read',
      staleAfter: new Date(Date.now() - 1_000).toISOString(),
    });
    proactive.expireStale(new Date().toISOString());
    const terminal = await handleRpc(request('proactive.read', { id: sent.record.id }), {
      proactive,
    });
    expect(errorOf(terminal).code).toBe(RPC_ERROR_CODES.proactiveState);

    const missing = await handleRpc(request('proactive.read', { id: 'push-missing' }), {
      proactive,
    });
    expect(errorOf(missing).code).toBe(RPC_ERROR_CODES.proactiveNotFound);
  });

  it('pulls messages and withholds sensitive content until confirmation', async () => {
    const { proactive } = deps();
    const normal = enqueue(proactive, { dedupeKey: 'rpc-normal', summary: 'plan' });
    const sensitive = enqueue(proactive, {
      dedupeKey: 'rpc-sensitive',
      category: 'issue_followup',
      summary: 'private',
      sensitivity: 'sensitive',
    });

    const inbox = resultOf<{
      messages: MessagePayload[];
      pending_confirmation: number;
      pending: Array<{ id: string; category: string }>;
      paused_categories: string[];
    }>(await handleRpc(request('proactive.inbox'), { proactive }));
    expect(inbox.messages.map((message) => message.id)).toEqual([normal.record.id]);
    expect(inbox.messages[0]?.status).toBe('delivered');
    expect(inbox.pending_confirmation).toBe(1);
    expect(inbox.pending).toEqual([
      {
        id: sensitive.record.id,
        category: 'issue_followup',
        trigger_id: null,
        scheduled_at: sensitive.record.scheduledAt,
      },
    ]);
    expect(inbox.paused_categories).toEqual([]);
    // The pending list deliberately carries no summary.
    expect(JSON.stringify(inbox.pending)).not.toContain('private');

    // There is no flag that bypasses the confirmation gate.
    const bypass = errorOf(
      await handleRpc(request('proactive.inbox', { include_sensitive: true }), { proactive }),
    );
    expect(bypass.code).toBe(RPC_ERROR_CODES.invalidParams);
    // Nor can read/answer/badcase reveal an unconfirmed sensitive row.
    for (const method of ['proactive.read', 'proactive.answer']) {
      const response = await handleRpc(request(method, { id: sensitive.record.id }), {
        proactive,
      });
      expect(errorOf(response).code).toBe(RPC_ERROR_CODES.proactiveState);
    }
    const badcase = await handleRpc(
      request('proactive.badcase', { id: sensitive.record.id, type: 'irrelevant' }),
      { proactive },
    );
    expect(errorOf(badcase).code).toBe(RPC_ERROR_CODES.proactiveState);

    const confirmed = resultOf<{ message: MessagePayload }>(
      await handleRpc(request('proactive.confirm', { id: sensitive.record.id }), { proactive }),
    );
    expect(confirmed.message.id).toBe(sensitive.record.id);

    const after = resultOf<{ messages: MessagePayload[]; pending_confirmation: number }>(
      await handleRpc(request('proactive.inbox'), { proactive }),
    );
    expect(after.pending_confirmation).toBe(0);
    expect(after.messages.map((message) => message.id).sort()).toEqual(
      [normal.record.id, sensitive.record.id].sort(),
    );
  });

  it('validates inbox and stats params', async () => {
    const { proactive } = deps();
    for (const params of [{ limit: 0 }, { limit: 500 }, { include_sensitive: true }]) {
      const response = await handleRpc(request('proactive.inbox', params), { proactive });
      expect(errorOf(response).code).toBe(RPC_ERROR_CODES.invalidParams);
    }
    for (const params of [{ days: 0 }, { days: 91 }]) {
      const response = await handleRpc(request('proactive.stats', params), { proactive });
      expect(errorOf(response).code).toBe(RPC_ERROR_CODES.invalidParams);
    }
    // Param-less methods reject any payload.
    for (const method of ['proactive.list', 'proactive.channels']) {
      const response = await handleRpc(request(method, { unexpected: true }), { proactive });
      expect(errorOf(response).code).toBe(RPC_ERROR_CODES.invalidParams);
    }
  });

  it('marks read and answered through the state machine', async () => {
    const { proactive } = deps();
    const sent = enqueue(proactive, { dedupeKey: 'rpc-machine', summary: 'plan' });

    const read = resultOf<{ message: MessagePayload }>(
      await handleRpc(request('proactive.read', { id: sent.record.id }), { proactive }),
    );
    expect(read.message.status).toBe('read');

    const answered = resultOf<{ message: MessagePayload }>(
      await handleRpc(request('proactive.answer', { id: sent.record.id }), { proactive }),
    );
    expect(answered.message.status).toBe('answered');
  });

  it('records badcase feedback and returns stats', async () => {
    const { proactive } = deps();
    const sent = enqueue(proactive, { dedupeKey: 'rpc-badcase', summary: 'plan' });

    const invalid = await handleRpc(
      request('proactive.badcase', { id: sent.record.id, type: 'nonsense' }),
      { proactive },
    );
    expect(errorOf(invalid).code).toBe(RPC_ERROR_CODES.invalidParams);

    const rated = resultOf<{ message: MessagePayload }>(
      await handleRpc(
        request('proactive.badcase', {
          id: sent.record.id,
          type: 'too_early',
          note: 'before coffee',
        }),
        { proactive },
      ),
    );
    expect(rated.message.feedback_type).toBe('too_early');

    const stats = resultOf<{
      total: number;
      by_status: Record<string, number>;
      feedback: Record<string, number>;
    }>(await handleRpc(request('proactive.stats', { days: 7 }), { proactive }));
    expect(stats.total).toBe(1);
    expect(stats.by_status).toEqual({ queued: 1 });
    expect(stats.feedback).toEqual({ too_early: 1 });
  });

  it('lists the v1 pull channels', async () => {
    const { proactive } = deps();
    const channels = resultOf<{ channels: Array<{ id: string; capabilities: unknown }> }>(
      await handleRpc(request('proactive.channels'), { proactive }),
    );
    expect(channels.channels.map((channel) => channel.id)).toEqual(['cli', 'web']);
  });
});
