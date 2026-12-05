import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { extractMemories } from './memory-extract.js';
import type { ExtractLogEvent } from './memory-extract-events.js';
import {
  type ExtractModel,
  ExtractModelError,
  type ExtractModelRequest,
} from './memory-extract-model.js';
import { SqliteExtractRunRepository } from './memory-extract-runs.js';
import { type MemoryCreateInput, SqliteMemoryRepository } from './memory-store.js';

const SESSION_ID = 'session-t';
const BASE_TIME = Date.parse('2026-11-30T08:00:00.000Z');

let db: DatabaseSync;
let store: SqliteMemoryRepository;
let runs: SqliteExtractRunRepository;
let now: number;

beforeEach(() => {
  now = Date.parse('2026-12-02T08:00:00.000Z');
  db = openGatewayDatabase(':memory:');
  store = new SqliteMemoryRepository(db, { now: () => now });
  runs = new SqliteExtractRunRepository(db, { now: () => now });
});

afterEach(() => {
  db.close();
});

class FakeModel implements ExtractModel {
  readonly name = 'fake-model';
  readonly calls: ExtractModelRequest[] = [];
  costUsd: number | null = null;
  private readonly responses: Array<string | Error>;

  constructor(...responses: Array<string | Error>) {
    this.responses = responses;
  }

  async complete(request: ExtractModelRequest) {
    this.calls.push(request);
    const next = this.responses.shift();
    if (next === undefined) {
      throw new Error('no fake response left');
    }
    if (next instanceof Error) {
      throw next;
    }
    return { text: next, model: this.name, costUsd: this.costUsd };
  }
}

function userEvent(seq: number, text: string): ExtractLogEvent {
  return {
    seq,
    type: 'user/message',
    time: BASE_TIME + seq * 1_000,
    data: {
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    },
  };
}

function assistantEvent(seq: number, text: string): ExtractLogEvent {
  return {
    seq,
    type: 'assistant/message',
    time: BASE_TIME + seq * 1_000,
    data: {
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    },
  };
}

function candidate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'preference',
    content: '面试时不喜欢被问八股',
    origin: 'user_stated',
    sensitivity: 'normal',
    importance: 6,
    observed_at: '2026-11-30',
    source_event_ids: [`${SESSION_ID}:1`],
    action: 'create',
    target_memory_id: null,
    ...overrides,
  };
}

function output(memories: readonly unknown[], skipped: readonly string[] = []): string {
  return JSON.stringify({ memories, skipped });
}

async function extract(fake: FakeModel, events: readonly ExtractLogEvent[]) {
  return extractMemories(
    {
      memory: store,
      runs,
      model: fake,
      logger: { warn: () => {} },
    },
    { sessionId: SESSION_ID, events, trigger: 'manual' },
  );
}

async function seedActive(content: string, overrides: Partial<MemoryCreateInput> = {}) {
  return store.create({
    kind: 'fact',
    content,
    origin: 'user_stated',
    importance: 6,
    evidence: [{ sourceRef: 'session-old:1', observedAt: '2026-11-01', sessionRef: 'session-old' }],
    ...overrides,
  });
}

describe('extractMemories', () => {
  it('lets store activate a user_stated normal preference', async () => {
    const fake = new FakeModel(output([candidate()]));
    const run = await extract(fake, [userEvent(1, '我面试时不喜欢被问八股')]);

    expect(run.status).toBe('completed');
    expect(run.counts).toEqual({
      candidatesCreated: 1,
      candidatesMerged: 0,
      conflictsProposed: 0,
      skippedCount: 0,
    });

    const active = await store.list({ status: 'active', includeSensitive: true });
    expect(active).toHaveLength(1);
    expect(active[0]?.content).toBe('面试时不喜欢被问八股');
    expect(active[0]?.authority).toBe('user');
    expect(fake.calls[0]?.user).toContain(`[${SESSION_ID}:1] user:`);
    expect(fake.calls[0]?.user).toContain('我面试时不喜欢被问八股');
  });

  it('records the model cost, including both retry attempts', async () => {
    const fake = new FakeModel('not json', output([candidate()]));
    fake.costUsd = 0.01;
    const run = await extract(fake, [userEvent(1, '我面试时不喜欢被问八股')]);

    expect(run.status).toBe('completed');
    expect(run.costUsd).toBeCloseTo(0.02);
  });

  it('keeps an inferred preference as candidate', async () => {
    const fake = new FakeModel(output([candidate({ origin: 'inferred' })]));
    const run = await extract(fake, [userEvent(1, '我面试时不喜欢被问八股')]);

    expect(run.status).toBe('completed');
    expect(await store.list({ status: 'active' })).toHaveLength(0);
    const candidates = await store.list({ status: 'candidate' });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.origin).toBe('inferred');
    expect(candidates[0]?.authority).toBe('agent');
  });

  it('merges a duplicate into an existing memory as evidence', async () => {
    const existing = await seedActive('目标岗位是 AI 产品');
    const fake = new FakeModel(
      output([
        candidate({
          kind: 'fact',
          content: '目标岗位是 AI 产品',
          action: 'merge',
          target_memory_id: existing.id,
        }),
      ]),
    );

    const run = await extract(fake, [userEvent(1, '我还是想做 AI 产品')]);

    expect(run.counts.candidatesMerged).toBe(1);
    expect(run.counts.candidatesCreated).toBe(0);
    const detail = await store.get(existing.id);
    expect(detail?.evidence).toHaveLength(2);
    expect(detail?.status).toBe('active');
    expect(fake.calls[0]?.user).toContain(`id=${existing.id}`);
  });

  it('proposes a supersede without touching the old active memory', async () => {
    const old = await seedActive('目标岗位是后端');
    const fake = new FakeModel(
      output([
        candidate({
          kind: 'fact',
          content: '目标岗位是 AI 产品',
          action: 'supersede',
          target_memory_id: old.id,
        }),
      ]),
    );

    const run = await extract(fake, [userEvent(1, '我改主意了，目标岗位是 AI 产品')]);

    expect(run.counts.candidatesCreated).toBe(1);
    expect(run.counts.conflictsProposed).toBe(1);
    const candidates = await store.list({ status: 'candidate' });
    expect(candidates[0]?.content).toBe('目标岗位是 AI 产品');
    expect(candidates[0]?.supersedesId).toBe(old.id);
    expect((await store.get(old.id))?.status).toBe('active');
  });

  it('downgrades assistant-only user_stated and drops invalid candidates', async () => {
    const fake = new FakeModel(
      output([
        candidate({ origin: 'user_stated', source_event_ids: [`${SESSION_ID}:2`] }),
        candidate({ content: '来源不存在', source_event_ids: [`${SESSION_ID}:99`] }),
        candidate({ content: '我的密钥是 sk-abcdefghijklmnopqrstuvwxyz' }),
        candidate({ content: '第一行\n第二行' }),
      ]),
    );

    const run = await extract(fake, [
      userEvent(1, '我面试时不喜欢被问八股'),
      assistantEvent(2, '我推断你更看重项目经历'),
    ]);

    expect(run.status).toBe('completed');
    expect(run.counts.candidatesCreated).toBe(1);
    expect(run.counts.skippedCount).toBe(3);
    const candidates = await store.list({ status: 'candidate' });
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.origin).toBe('inferred');
    expect(candidates[0]?.authority).toBe('agent');
  });

  it('fails the run after two model errors without writing memories', async () => {
    const fake = new FakeModel(new ExtractModelError('boom'), new ExtractModelError('boom'));
    const run = await extract(fake, [userEvent(1, '我面试时不喜欢被问八股')]);

    expect(run.status).toBe('failed');
    expect(run.error).toBe('model_error');
    expect(fake.calls).toHaveLength(2);
    expect(await store.list({ status: ['active', 'candidate'] })).toHaveLength(0);
  });

  it('retries once when the first output is not JSON', async () => {
    const fake = new FakeModel('not json', output([candidate()]));
    const run = await extract(fake, [userEvent(1, '我面试时不喜欢被问八股')]);

    expect(run.status).toBe('completed');
    expect(fake.calls).toHaveLength(2);
    expect(run.counts.candidatesCreated).toBe(1);
  });

  it('skips a run with no user or assistant messages', async () => {
    const fake = new FakeModel(output([]));
    const run = await extract(fake, [
      {
        seq: 1,
        type: 'tool/result',
        time: BASE_TIME,
        data: { message: { content: [{ type: 'text', text: 'tool output' }] } },
      },
    ]);

    expect(run.status).toBe('skipped');
    expect(run.skipReason).toBe('no_messages');
    expect(fake.calls).toHaveLength(0);
  });

  it('skips a value blocked by a live tombstone', async () => {
    const rejected = await store.create({
      kind: 'preference',
      content: '不吃香菜',
      origin: 'inferred',
      importance: 5,
      evidence: [
        { sourceRef: 'session-old:2', observedAt: '2026-11-01', sessionRef: 'session-old' },
      ],
    });
    await store.reject(rejected.id, { actor: 'user' });

    const fake = new FakeModel(output([candidate({ kind: 'preference', content: '不吃香菜' })]));
    const run = await extract(fake, [userEvent(1, '我不吃香菜')]);

    expect(run.status).toBe('completed');
    expect(run.counts.skippedCount).toBe(1);
    expect(run.counts.candidatesCreated).toBe(0);
    const row = db
      .prepare('SELECT skipped_reasons_json FROM memory_extract_runs WHERE id = ?')
      .get(run.id) as { skipped_reasons_json: string };
    expect(JSON.parse(row.skipped_reasons_json)).toContain('rejected_value');
  });

  it('clamps importance and falls back to the source event date', async () => {
    const fake = new FakeModel(
      output([
        candidate({
          origin: 'inferred',
          importance: 99,
          observed_at: 'not-a-date',
        }),
      ]),
    );
    const run = await extract(fake, [userEvent(1, '我面试时不喜欢被问八股')]);

    expect(run.counts.candidatesCreated).toBe(1);
    const candidates = await store.list({ status: 'candidate' });
    expect(candidates[0]?.importance).toBe(10);
    const detail = await store.get(candidates[0]?.id ?? '');
    expect(detail?.evidence[0]?.observedAt).toBe('2026-11-30');
  });

  it('skips a merge whose target has a different kind', async () => {
    const existing = await seedActive('目标岗位是 AI 产品');
    const fake = new FakeModel(
      output([
        candidate({
          kind: 'preference',
          action: 'merge',
          target_memory_id: existing.id,
        }),
      ]),
    );

    const run = await extract(fake, [userEvent(1, '我面试时不喜欢被问八股')]);

    expect(run.counts.candidatesMerged).toBe(0);
    expect(run.counts.skippedCount).toBe(1);
    const row = db
      .prepare('SELECT skipped_reasons_json FROM memory_extract_runs WHERE id = ?')
      .get(run.id) as { skipped_reasons_json: string };
    expect(JSON.parse(row.skipped_reasons_json)).toContain('target_kind_mismatch');
  });

  it('does not persist model-provided skip reason text', async () => {
    const fake = new FakeModel(output([], ['这段包含不应落库的原文']));
    const run = await extract(fake, [userEvent(1, '随便聊聊')]);

    expect(run.counts.skippedCount).toBe(1);
    const row = db
      .prepare('SELECT skipped_reasons_json FROM memory_extract_runs WHERE id = ?')
      .get(run.id) as { skipped_reasons_json: string };
    expect(JSON.parse(row.skipped_reasons_json)).toEqual(['model_skipped']);
    expect(row.skipped_reasons_json).not.toContain('不应落库');
  });

  it('skips content copied from the redacted sensitive placeholder', async () => {
    const fake = new FakeModel(
      output([candidate({ content: '[redacted:sensitive] 用户提到健康问题' })]),
    );
    const run = await extract(fake, [userEvent(1, '随便聊聊')]);

    expect(run.counts.candidatesCreated).toBe(0);
    expect(run.counts.skippedCount).toBe(1);
    const row = db
      .prepare('SELECT skipped_reasons_json FROM memory_extract_runs WHERE id = ?')
      .get(run.id) as { skipped_reasons_json: string };
    expect(JSON.parse(row.skipped_reasons_json)).toContain('redacted_content');
  });

  it('clamps a stale toSeq to the log tail', async () => {
    const fake = new FakeModel(output([candidate()]));
    const run = await extractMemories(
      { memory: store, runs, model: fake, logger: { warn: () => {} } },
      {
        sessionId: SESSION_ID,
        events: [userEvent(1, '我面试时不喜欢被问八股')],
        trigger: 'manual',
        toSeq: 999,
      },
    );

    expect(run.status).toBe('completed');
    expect(run.toEventId).toBe(`${SESSION_ID}:1`);
  });

  it('marks the run failed when an unexpected error escapes', async () => {
    const fake = new FakeModel(output([candidate()]));
    const run = await extractMemories(
      {
        memory: {
          list: async () => {
            throw new Error('db gone');
          },
        } as unknown as SqliteMemoryRepository,
        runs,
        model: fake,
        logger: { warn: () => {} },
      },
      {
        sessionId: SESSION_ID,
        events: [userEvent(1, '我面试时不喜欢被问八股')],
        trigger: 'manual',
      },
    );

    expect(run.status).toBe('failed');
    expect(run.error).toBe('internal_error');
    expect(fake.calls).toHaveLength(0);
  });
});
