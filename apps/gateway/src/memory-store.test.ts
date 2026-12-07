import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GATEWAY_SCHEMA_VERSION, openGatewayDatabase } from './db.js';
import {
  computeConfidence,
  type MemoryCreateInput,
  type MemoryEvidenceInput,
  MemoryNotFoundError,
  MemoryPermissionError,
  MemoryRejectedError,
  MemoryStateError,
  MemoryValidationError,
  SqliteMemoryRepository,
} from './memory-store.js';

let db: DatabaseSync;
let store: SqliteMemoryRepository;
let now: number;

beforeEach(() => {
  now = Date.parse('2026-11-30T08:00:00.000Z');
  db = openGatewayDatabase(':memory:');
  store = new SqliteMemoryRepository(db, { now: () => now });
});

afterEach(() => {
  db.close();
});

function evidence(sourceRef: string, observedAt: string, sessionRef?: string): MemoryEvidenceInput {
  return {
    sourceRef,
    observedAt,
    ...(sessionRef === undefined ? {} : { sessionRef }),
  };
}

function input(overrides: Partial<MemoryCreateInput> = {}): MemoryCreateInput {
  return {
    kind: 'preference',
    content: '面试时不喜欢被问八股',
    origin: 'inferred',
    importance: 6,
    evidence: [evidence('evt-1', '2026-11-20', 'session-a')],
    ...overrides,
  };
}

async function activeMemory(overrides: Partial<MemoryCreateInput> = {}) {
  const created = await store.create(input(overrides));
  return store.confirm(created.id, { actor: 'user' });
}

describe('schema', () => {
  it('migrates to the current schema and creates the memory tables', () => {
    const version = db.prepare('PRAGMA user_version').get() as { user_version: number };
    expect(Number(version.user_version)).toBe(GATEWAY_SCHEMA_VERSION);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name")
      .all() as unknown as Array<{ name: string }>;
    const names = tables.map((table) => table.name);
    expect(names).toContain('memories');
    expect(names).toContain('memory_evidence');
    expect(names).toContain('memories_fts');
    expect(names).toContain('memory_rejections');
    expect(names).toContain('memory_audit');
    expect(names).toContain('memory_extract_runs');
  });
});

describe('create and evidence', () => {
  it('creates all four kinds with evidence and derived confidence', async () => {
    const kinds = ['preference', 'fact', 'event', 'procedure'] as const;
    for (const [index, kind] of kinds.entries()) {
      const created = await store.create(
        input({
          kind,
          content: `${kind} 内容 ${index}`,
          evidence: [evidence(`evt-${kind}`, '2026-11-20', `session-${kind}`)],
        }),
      );
      expect(created.kind).toBe(kind);
      expect(created.status).toBe('candidate');
      expect(created.confidence).toBe(0.3);
      expect(created.evidenceCount).toBe(1);
      expect(created.evidence).toHaveLength(1);
      expect(created.evidence[0]?.sourceRef).toBe(`evt-${kind}`);
    }
  });

  it('rejects missing evidence and invalid fields', async () => {
    await expect(store.create(input({ evidence: [] }))).rejects.toBeInstanceOf(
      MemoryValidationError,
    );
    await expect(store.create(input({ content: '记'.repeat(201) }))).rejects.toBeInstanceOf(
      MemoryValidationError,
    );
    await expect(store.create(input({ importance: 0 }))).rejects.toBeInstanceOf(
      MemoryValidationError,
    );
    await expect(
      store.create(input({ evidence: [evidence('evt-1', '2026-02-30')] })),
    ).rejects.toBeInstanceOf(MemoryValidationError);
    await expect(
      store.create(input({ subjectType: 'goal', subjectId: null })),
    ).rejects.toBeInstanceOf(MemoryValidationError);
  });

  it('rejects duplicate source_ref and rolls the whole create back', async () => {
    await expect(
      store.create(
        input({
          evidence: [evidence('evt-same', '2026-11-20'), evidence('evt-same', '2026-11-21')],
        }),
      ),
    ).rejects.toBeInstanceOf(MemoryValidationError);
    expect(await store.list()).toHaveLength(0);
  });

  it('counts distinct observed dates for confidence', async () => {
    const created = await store.create(
      input({
        origin: 'inferred',
        evidence: [
          evidence('evt-1', '2026-11-20', 'session-a'),
          evidence('evt-2', '2026-11-20', 'session-a'),
        ],
      }),
    );
    expect(created.evidenceCount).toBe(1);
    expect(created.confidence).toBe(0.3);

    const updated = await store.addEvidence(
      created.id,
      evidence('evt-3', '2026-11-21', 'session-a'),
    );
    expect(updated.evidenceCount).toBe(2);
    expect(updated.confidence).toBe(0.6);
  });

  it('is idempotent for the same (memory, source_ref)', async () => {
    const created = await store.create(
      input({ origin: 'inferred', evidence: [evidence('evt-1', '2026-11-20', 'session-a')] }),
    );
    const updated = await store.addEvidence(
      created.id,
      evidence('evt-1', '2026-11-20', 'session-a'),
    );
    expect(updated.evidenceCount).toBe(1);
    expect(updated.confidence).toBe(0.3);
  });
});

describe('promotion and lifecycle', () => {
  it('promotes a fact candidate after two distinct sessions within 14 days', async () => {
    const promoted = await store.create(
      input({
        kind: 'fact',
        content: '春招目标是 AI 产品',
        origin: 'inferred',
        evidence: [
          evidence('evt-1', '2026-11-20', 'session-a'),
          evidence('evt-2', '2026-11-30', 'session-b'),
        ],
      }),
    );
    expect(promoted.status).toBe('active');
    expect(promoted.confidence).toBe(0.6);
  });

  it('does not auto-promote preference or procedure memories', async () => {
    for (const kind of ['preference', 'procedure'] as const) {
      const created = await store.create(
        input({
          kind,
          content: `${kind} 规则内容`,
          origin: 'inferred',
          evidence: [
            evidence(`evt-${kind}-1`, '2026-11-20', 'session-a'),
            evidence(`evt-${kind}-2`, '2026-11-30', 'session-b'),
          ],
        }),
      );
      expect(created.status).toBe('candidate');
      expect(created.authority).toBe('agent');
    }
  });

  it('activates non-sensitive user_stated memories immediately', async () => {
    for (const kind of ['preference', 'fact', 'event', 'procedure'] as const) {
      const created = await store.create(
        input({
          kind,
          content: `直接陈述 ${kind}`,
          origin: 'user_stated',
          evidence: [evidence(`evt-user-${kind}`, '2026-11-20', `session-${kind}`)],
        }),
      );
      expect(created.status).toBe('active');
      expect(created.authority).toBe('user');
      expect(created.confidence).toBe(1);
    }
  });

  it('keeps sensitive, replacement, and imported memories as candidates', async () => {
    const sensitive = await store.create(
      input({
        origin: 'user_stated',
        sensitivity: 'sensitive',
        content: '敏感的直接陈述',
        evidence: [evidence('evt-sensitive-user', '2026-11-20', 'session-a')],
      }),
    );
    expect(sensitive.status).toBe('candidate');
    expect(sensitive.authority).toBe('user');

    const old = await activeMemory({
      origin: 'user_stated',
      content: '旧目标',
      subjectType: 'goal',
      subjectId: 'job',
    });
    const replacement = await store.create(
      input({
        origin: 'user_stated',
        content: '新目标',
        subjectType: 'goal',
        subjectId: 'job',
        supersedesId: old.id,
        evidence: [evidence('evt-replacement-user', '2026-11-20', 'session-b')],
      }),
    );
    expect(replacement.status).toBe('candidate');

    const imported = await store.create(
      input({
        origin: 'imported',
        kind: 'fact',
        content: '导入的事实',
        evidence: [evidence('evt-imported', '2026-11-20', 'session-c')],
      }),
    );
    expect(imported.status).toBe('candidate');
    expect(imported.authority).toBe('agent');
  });

  it('promotes an inferred fact when addEvidence supplies the second session', async () => {
    const created = await store.create(
      input({
        kind: 'fact',
        content: '春招目标是 AI 产品',
        origin: 'inferred',
        evidence: [evidence('evt-add-1', '2026-11-20', 'session-a')],
      }),
    );
    expect(created.status).toBe('candidate');

    const updated = await store.addEvidence(
      created.id,
      evidence('evt-add-2', '2026-11-30', 'session-b'),
    );
    expect(updated.status).toBe('active');
  });

  it('addEvidence does not auto-promote sensitive, replacement, or imported candidates', async () => {
    const sensitive = await store.create(
      input({
        kind: 'fact',
        content: '敏感事实',
        origin: 'inferred',
        sensitivity: 'sensitive',
        evidence: [evidence('evt-sensitive-1', '2026-11-20', 'session-a')],
      }),
    );
    expect(
      (
        await store.addEvidence(
          sensitive.id,
          evidence('evt-sensitive-2', '2026-11-30', 'session-b'),
        )
      ).status,
    ).toBe('candidate');

    const old = await activeMemory({
      kind: 'fact',
      content: '旧目标',
      subjectType: 'goal',
      subjectId: 'job',
    });
    const replacement = await store.create(
      input({
        kind: 'fact',
        content: '新目标',
        origin: 'inferred',
        subjectType: 'goal',
        subjectId: 'job',
        supersedesId: old.id,
        evidence: [evidence('evt-replacement-1', '2026-11-20', 'session-a')],
      }),
    );
    expect(
      (
        await store.addEvidence(
          replacement.id,
          evidence('evt-replacement-2', '2026-11-30', 'session-b'),
        )
      ).status,
    ).toBe('candidate');

    const imported = await store.create(
      input({
        kind: 'fact',
        content: '导入事实',
        origin: 'imported',
        evidence: [evidence('evt-imported-1', '2026-11-20', 'session-a')],
      }),
    );
    expect(
      (await store.addEvidence(imported.id, evidence('evt-imported-2', '2026-11-30', 'session-b')))
        .status,
    ).toBe('candidate');
  });

  it('addEvidence does not resurrect a rejected value', async () => {
    const first = await store.create(
      input({
        kind: 'fact',
        content: '重复值',
        origin: 'inferred',
        evidence: [evidence('evt-reject-a', '2026-11-20', 'session-a')],
      }),
    );
    const second = await store.create(
      input({
        kind: 'fact',
        content: '重复值',
        origin: 'inferred',
        evidence: [evidence('evt-reject-b', '2026-11-21', 'session-b')],
      }),
    );
    await store.reject(second.id, { actor: 'user' });

    const updated = await store.addEvidence(
      first.id,
      evidence('evt-reject-c', '2026-11-30', 'session-c'),
    );
    expect(updated.status).toBe('candidate');
  });

  it('does not promote the same session twice or evidence older than 14 days', async () => {
    const sameSession = await store.create(
      input({
        kind: 'fact',
        content: '春招目标是 AI 产品',
        origin: 'inferred',
        evidence: [
          evidence('evt-1', '2026-11-20', 'session-a'),
          evidence('evt-2', '2026-11-21', 'session-a'),
        ],
      }),
    );
    expect(sameSession.status).toBe('candidate');

    const tooOld = await store.create(
      input({
        kind: 'fact',
        content: '春招目标是 AI 产品经理',
        origin: 'inferred',
        evidence: [
          evidence('evt-3', '2026-11-01', 'session-a'),
          evidence('evt-4', '2026-11-30', 'session-b'),
        ],
      }),
    );
    expect(tooOld.status).toBe('candidate');
  });

  it('promotes when any two distinct sessions fall within 14 days', async () => {
    const promoted = await store.create(
      input({
        kind: 'event',
        content: '10/27 乐元素面试，项目题没接住',
        origin: 'inferred',
        evidence: [
          evidence('evt-1', '2026-11-01', 'session-a'),
          evidence('evt-2', '2026-11-30', 'session-b'),
          evidence('evt-3', '2026-12-01', 'session-c'),
        ],
      }),
    );
    expect(promoted.status).toBe('active');
  });

  it('never auto-promotes a replacement candidate', async () => {
    const old = await activeMemory({
      kind: 'fact',
      content: '目标岗位是后端',
      subjectType: 'goal',
      subjectId: 'job',
    });
    const replacement = await store.create(
      input({
        kind: 'fact',
        content: '目标岗位是 AI 产品',
        subjectType: 'goal',
        subjectId: 'job',
        supersedesId: old.id,
        evidence: [
          evidence('evt-new-1', '2026-11-20', 'session-a'),
          evidence('evt-new-2', '2026-11-30', 'session-b'),
        ],
      }),
    );
    expect(replacement.status).toBe('candidate');
  });

  it('confirms, contests, reconfirms, and archives', async () => {
    const created = await store.create(input());
    const active = await store.confirm(created.id, { actor: 'user' });
    expect(active.status).toBe('active');
    expect(active.confidence).toBe(0.3);

    const contested = await store.contest(created.id);
    expect(contested.status).toBe('contested');
    expect(contested.confidence).toBe(0.3);

    const reconfirmed = await store.confirm(created.id, { actor: 'user' });
    expect(reconfirmed.status).toBe('active');
    expect(reconfirmed.confidence).toBe(0.3);

    const archived = await store.archive(created.id, { actor: 'user' });
    expect(archived.status).toBe('archived');
    expect(archived.confidence).toBe(0.3);
    await expect(store.confirm(created.id, { actor: 'user' })).rejects.toBeInstanceOf(
      MemoryStateError,
    );
  });

  it('refuses to confirm a replacement candidate without supersede', async () => {
    const old = await activeMemory({ subjectType: 'goal', subjectId: 'job' });
    const replacement = await store.create(
      input({
        content: '目标岗位是 AI 产品',
        subjectType: 'goal',
        subjectId: 'job',
        supersedesId: old.id,
        evidence: [evidence('evt-new', '2026-11-30', 'session-b')],
      }),
    );
    await expect(store.confirm(replacement.id, { actor: 'user' })).rejects.toBeInstanceOf(
      MemoryStateError,
    );
  });

  it('supersedes an active memory and keeps the old row', async () => {
    const old = await activeMemory({
      content: '目标岗位是后端',
      subjectType: 'goal',
      subjectId: 'job',
    });
    const replacement = await store.create(
      input({
        content: '目标岗位是 AI 产品',
        subjectType: 'goal',
        subjectId: 'job',
        supersedesId: old.id,
        evidence: [evidence('evt-new', '2026-11-30', 'session-b')],
      }),
    );

    const result = await store.supersede(old.id, replacement.id, {
      confirmedByUser: true,
      actor: 'user',
    });
    expect(result.superseded.status).toBe('superseded');
    expect(result.superseded.supersededAt).not.toBeNull();
    expect(result.active.status).toBe('active');

    const reloadedOld = await store.get(old.id);
    expect(reloadedOld?.status).toBe('superseded');
  });

  it('recomputes cached confidence when a contested memory is superseded', async () => {
    const old = await activeMemory({
      origin: 'user_stated',
      subjectType: 'goal',
      subjectId: 'job',
    });
    expect((await store.contest(old.id)).confidence).toBe(0);
    const replacement = await store.create(
      input({
        content: '目标岗位是 AI 产品',
        subjectType: 'goal',
        subjectId: 'job',
        supersedesId: old.id,
        evidence: [evidence('evt-new', '2026-11-30', 'session-b')],
      }),
    );

    const result = await store.supersede(old.id, replacement.id, {
      confirmedByUser: true,
      actor: 'user',
    });
    expect(result.superseded.status).toBe('superseded');
    expect(result.superseded.confidence).toBe(1);
  });

  it('requires explicit confirmation for inferred replacing user_stated', async () => {
    const old = await activeMemory({
      origin: 'user_stated',
      content: '目标岗位是后端',
      subjectType: 'goal',
      subjectId: 'job',
    });
    const replacement = await store.create(
      input({
        content: '目标岗位是 AI 产品',
        origin: 'inferred',
        subjectType: 'goal',
        subjectId: 'job',
        supersedesId: old.id,
        evidence: [evidence('evt-inferred', '2026-11-30', 'session-b')],
      }),
    );

    await expect(store.supersede(old.id, replacement.id)).rejects.toBeInstanceOf(MemoryStateError);
    const result = await store.supersede(old.id, replacement.id, {
      confirmedByUser: true,
      actor: 'user',
    });
    expect(result.superseded.status).toBe('superseded');
    expect(result.active.status).toBe('active');
  });

  it('frees the supersede slot when a replacement candidate is archived', async () => {
    const old = await activeMemory({ subjectType: 'goal', subjectId: 'job' });
    const rejected = await store.create(
      input({
        content: '目标岗位是 AI 产品',
        subjectType: 'goal',
        subjectId: 'job',
        supersedesId: old.id,
        evidence: [evidence('evt-rejected', '2026-11-30', 'session-b')],
      }),
    );
    await store.archive(rejected.id, { actor: 'user' });

    const replacement = await store.create(
      input({
        content: '目标岗位是 AI 产品经理',
        subjectType: 'goal',
        subjectId: 'job',
        supersedesId: old.id,
        evidence: [evidence('evt-replacement', '2026-11-30', 'session-b')],
      }),
    );
    expect(replacement.supersedesId).toBe(old.id);
    expect(replacement.status).toBe('candidate');
  });

  it('refuses to archive a memory with a live replacement candidate', async () => {
    const old = await activeMemory({ subjectType: 'goal', subjectId: 'job' });
    const replacement = await store.create(
      input({
        content: '目标岗位是 AI 产品',
        subjectType: 'goal',
        subjectId: 'job',
        supersedesId: old.id,
        evidence: [evidence('evt-live', '2026-11-30', 'session-b')],
      }),
    );

    await expect(store.archive(old.id, { actor: 'user' })).rejects.toBeInstanceOf(MemoryStateError);

    await store.archive(replacement.id, { actor: 'user' });
    const archived = await store.archive(old.id, { actor: 'user' });
    expect(archived.status).toBe('archived');
  });

  it('validates supersede kind and subject', async () => {
    const old = await activeMemory({ kind: 'fact', subjectType: 'goal', subjectId: 'job' });
    await expect(
      store.create(
        input({
          kind: 'preference',
          subjectType: 'goal',
          subjectId: 'job',
          supersedesId: old.id,
        }),
      ),
    ).rejects.toBeInstanceOf(MemoryValidationError);

    await expect(
      store.create(
        input({
          kind: 'fact',
          subjectType: 'goal',
          subjectId: 'other',
          supersedesId: old.id,
        }),
      ),
    ).rejects.toBeInstanceOf(MemoryValidationError);

    const candidate = await store.create(input({ kind: 'fact' }));
    await expect(
      store.create(input({ kind: 'fact', supersedesId: candidate.id })),
    ).rejects.toBeInstanceOf(MemoryStateError);
  });

  it('throws a typed error for missing memories', async () => {
    await expect(store.get('mem-missing')).resolves.toBeNull();
    await expect(store.confirm('mem-missing')).rejects.toBeInstanceOf(MemoryNotFoundError);
    await expect(
      store.addEvidence('mem-missing', evidence('evt-1', '2026-11-20')),
    ).rejects.toBeInstanceOf(MemoryNotFoundError);
  });
});

describe('confidence', () => {
  it('matches the documented formulas', () => {
    expect(computeConfidence('user_stated', 'candidate', [])).toBe(1);
    expect(computeConfidence('user_stated', 'contested', [])).toBe(0);
    expect(computeConfidence('imported', 'candidate', [])).toBe(0.5);
    expect(computeConfidence('inferred', 'candidate', ['2026-11-01'])).toBe(0.3);
    expect(
      computeConfidence('inferred', 'candidate', ['2026-11-01', '2026-11-01', '2026-11-02']),
    ).toBe(0.6);
    expect(
      computeConfidence('inferred', 'candidate', [
        '2026-11-01',
        '2026-11-02',
        '2026-11-03',
        '2026-11-04',
      ]),
    ).toBe(0.9);
  });
});

describe('search', () => {
  async function seed() {
    const procedure = await store.create(
      input({
        kind: 'procedure',
        content: '面试前先写三个项目故事',
        importance: 8,
        evidence: [evidence('evt-1', '2026-11-20', 'session-a')],
      }),
    );
    const event = await store.create(
      input({
        kind: 'event',
        content: '晚上更容易进入深度工作',
        importance: 5,
        evidence: [evidence('evt-2', '2026-11-21', 'session-a')],
      }),
    );
    const goal = await store.create(
      input({
        kind: 'fact',
        content: '春招目标是 AI 产品',
        importance: 9,
        subjectType: 'goal',
        subjectId: 'job',
        evidence: [evidence('evt-3', '2026-11-22', 'session-a')],
      }),
    );
    await store.confirm(goal.id, { actor: 'user' });
    return { procedure, event, goal };
  }

  it('matches 3+ character Chinese through FTS and 1–2 characters through LIKE', async () => {
    const { procedure, goal } = await seed();

    const long = await store.search('项目故事');
    expect(long.map((result) => result.memory.id)).toContain(procedure.id);
    // FTS returns a BM25-derived score; the LIKE fallback would be exactly 0.5.
    expect(long[0]?.score).toBe(1);
    const indexed = db.prepare('SELECT count(*) AS n FROM memories_fts').get() as {
      n: number;
    };
    expect(Number(indexed.n)).toBeGreaterThanOrEqual(3);

    const short = await store.search('产品');
    expect(short.map((result) => result.memory.id)).toContain(goal.id);
    expect(short[0]?.score).toBe(0.5);
  });

  it('normalizes FTS scores by the batch maximum, so the top hit is always 1', async () => {
    await store.create(input({ kind: 'fact', content: '项目故事 项目故事 项目故事' }));
    await store.create(input({ kind: 'fact', content: '项目故事 之外还有面试准备与录音回听' }));

    const results = await store.search('项目故事');
    expect(results.length).toBe(2);
    expect(results[0]?.score).toBe(1);
    expect(results.every((result) => result.score >= 0 && result.score <= 1)).toBe(true);

    // Pin "divide by the batch maximum" rather than any rank-based scheme:
    // recompute the exact expected scores from raw BM25 over the same match set.
    const raw = (
      db
        .prepare(
          'SELECT bm25(memories_fts) AS rank FROM memories_fts WHERE memories_fts MATCH ? ORDER BY rank ASC',
        )
        .all('"项目故事"') as unknown as Array<{ rank: number }>
    ).map((row) => Math.max(0, -Number(row.rank)));
    expect(raw.length).toBe(2);
    const maxRaw = Math.max(...raw);
    const expected = raw.map((value) => Math.round((value / maxRaw) * 10_000) / 10_000);
    expect(results.map((result) => result.score)).toEqual(expected);
    expect(expected[0]).toBe(1);
    expect(expected[1]).toBeGreaterThan(0);
    expect(expected[1]).toBeLessThan(1);
    // Keep a ratio other than 0.5 so a rank-based [1, 0.5] scheme cannot pass.
    expect(expected[1]).not.toBe(0.5);
  });

  it('applies status, kind, subject, and sensitivity filters', async () => {
    const { goal } = await seed();
    const active = await store.search('目标', { status: 'active' });
    expect(active.map((result) => result.memory.id)).toEqual([goal.id]);

    const candidates = await store.search('', { status: 'candidate' });
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates.every((result) => result.memory.status === 'candidate')).toBe(true);

    const facts = await store.search('', { kind: 'fact' });
    expect(facts.map((result) => result.memory.id)).toEqual([goal.id]);

    const bySubject = await store.search('', { subjectType: 'goal', subjectId: 'job' });
    expect(bySubject.map((result) => result.memory.id)).toEqual([goal.id]);

    const sensitive = await store.create(
      input({
        content: '最近因为家里的事晚上睡不着',
        sensitivity: 'sensitive',
        evidence: [evidence('evt-sensitive', '2026-11-23', 'session-a')],
      }),
    );
    const onlySensitive = await store.search('', { sensitivity: 'sensitive' });
    expect(onlySensitive.map((result) => result.memory.id)).toEqual([sensitive.id]);
  });

  it('reflects content updates in the FTS index', async () => {
    const created = await store.create(input({ content: '面试前先写项目故事' }));
    expect((await store.search('项目故事')).map((result) => result.memory.id)).toContain(
      created.id,
    );

    await store.update(created.id, { content: '春招目标是 AI 产品' }, { actor: 'user' });
    expect(await store.search('项目故事')).toHaveLength(0);
    expect((await store.search('春招目标')).map((result) => result.memory.id)).toContain(
      created.id,
    );
  });

  it('returns an empty result for a query with no match and respects limit', async () => {
    await seed();
    expect(await store.search('不存在的词')).toHaveLength(0);
    expect(await store.search('', { limit: 2 })).toHaveLength(2);
  });

  it('treats LIKE wildcards literally in short queries', async () => {
    const percent = await store.create(input({ content: '进度 50% 完成' }));
    const plain = await store.create(input({ content: '进度 50 完成' }));
    const underscored = await store.create(input({ content: '文件 a_b 已读' }));
    const similar = await store.create(input({ content: '文件 axb 已读' }));

    const percentResults = await store.search('%');
    expect(percentResults.map((result) => result.memory.id)).toEqual([percent.id]);
    expect(percentResults.map((result) => result.memory.id)).not.toContain(plain.id);

    const underscoreResults = await store.search('_');
    expect(underscoreResults.map((result) => result.memory.id)).toEqual([underscored.id]);
    expect(underscoreResults.map((result) => result.memory.id)).not.toContain(similar.id);
  });
});

describe('usage and export', () => {
  it('tracks retrieved/used counts and feedback', async () => {
    const created = await store.create(input());
    expect(await store.markRetrieved([created.id, created.id])).toBe(1);
    expect(await store.markRetrieved([created.id])).toBe(1);
    expect(await store.markUsed([created.id])).toBe(1);

    const used = await store.get(created.id);
    expect(used?.retrievedCount).toBe(2);
    expect(used?.usedCount).toBe(1);
    expect(used?.lastRetrievedAt).not.toBeNull();
    expect(used?.lastUsedAt).not.toBeNull();

    expect((await store.feedback(created.id, 1)).feedbackScore).toBe(1);
    expect((await store.feedback(created.id, -1)).feedbackScore).toBe(-1);
    await expect(store.feedback(created.id, 2 as 1)).rejects.toBeInstanceOf(MemoryValidationError);
  });

  it('redacts sensitive content, excerpts, and source refs by default', async () => {
    const sensitive = await store.create(
      input({
        content: '最近因为家里的事晚上睡不着',
        sensitivity: 'sensitive',
        subjectType: 'person',
        subjectId: 'person-alice',
        evidence: [
          {
            sourceRef: 'evt-private',
            observedAt: '2026-11-23',
            sessionRef: 'session-private',
            excerpt: '家里的私事',
          },
        ],
      }),
    );

    const redactedGet = await store.get(sensitive.id);
    expect(redactedGet?.content).toBe('[redacted:sensitive]');
    expect(redactedGet?.subjectId).toBeNull();
    expect(redactedGet?.evidence[0]?.sourceRef).toBe('[redacted]');
    expect(redactedGet?.evidence[0]?.sessionRef).toBeNull();
    const fullGet = await store.get(sensitive.id, { includeSensitive: true });
    expect(fullGet?.content).toContain('最近因为家里的事');
    expect(fullGet?.subjectId).toBe('person-alice');
    expect(fullGet?.evidence[0]?.sourceRef).toBe('evt-private');

    const redactedList = await store.list({ sensitivity: 'sensitive' });
    expect(redactedList[0]?.content).toBe('[redacted:sensitive]');
    expect(redactedList[0]?.subjectId).toBeNull();
    const fullList = await store.list({ sensitivity: 'sensitive', includeSensitive: true });
    expect(fullList[0]?.content).toContain('最近因为家里的事');

    const redactedSearch = await store.search('', { sensitivity: 'sensitive' });
    expect(redactedSearch[0]?.memory.content).toBe('[redacted:sensitive]');
    expect(redactedSearch[0]?.memory.subjectId).toBeNull();

    const jsonl = await store.exportJsonl();
    expect(jsonl).toContain('"redacted_sensitive":1');
    expect(jsonl).toContain('"content":null');
    expect(jsonl).toContain('"source_ref":"[redacted]"');
    expect(jsonl).not.toContain('家里的私事');
    expect(jsonl).not.toContain('session-private');
    expect(jsonl).not.toContain('person-alice');

    const markdown = await store.exportMarkdown();
    expect(markdown).toContain('[redacted:sensitive]');
    expect(markdown).toContain('person:[redacted]');
    expect(markdown).not.toContain('家里的私事');
    expect(markdown).not.toContain('person-alice');

    const full = await store.exportJsonl({ includeSensitive: true });
    expect(full).toContain('最近因为家里的事晚上睡不着');
    expect(full).toContain('"source_ref":"evt-private"');
    expect(full).toContain('person-alice');
  });

  it('keeps markdown export on one line per field', async () => {
    await store.create(
      input({
        evidence: [evidence('evt-1\n## injected', '2026-11-20', 'session-a')],
      }),
    );

    const markdown = await store.exportMarkdown();
    expect(markdown).not.toContain('\n## injected');
    expect(markdown).toContain('evt-1 ## injected');
  });

  it('updates content and subject but refuses subject changes in a supersede relation', async () => {
    const created = await store.create(input({ subjectType: 'goal', subjectId: 'job' }));
    const updated = await store.update(
      created.id,
      { content: '更新后的一句话', importance: 9 },
      { actor: 'user' },
    );
    expect(updated.content).toBe('更新后的一句话');
    expect(updated.importance).toBe(9);

    const cleared = await store.update(
      created.id,
      { subjectType: null, subjectId: null },
      { actor: 'user' },
    );
    expect(cleared.subjectType).toBeNull();

    const old = await activeMemory({ subjectType: 'goal', subjectId: 'job' });
    const replacement = await store.create(
      input({
        content: '目标岗位是 AI 产品',
        subjectType: 'goal',
        subjectId: 'job',
        supersedesId: old.id,
        evidence: [evidence('evt-new', '2026-11-30', 'session-b')],
      }),
    );
    await expect(
      store.update(replacement.id, { subjectType: 'topic', subjectId: 'other' }, { actor: 'user' }),
    ).rejects.toBeInstanceOf(MemoryStateError);
  });
});

describe('governance', () => {
  it('isolates scopes and defaults reads to user:owner', async () => {
    const userMemory = await store.create(input({ content: '用户偏好' }));
    const projectMemory = await store.create(
      input({
        content: '项目约定',
        scopeType: 'project',
        scopeId: 'marvis-pa',
      }),
    );

    const defaultList = await store.list();
    expect(defaultList.map((memory) => memory.id)).toEqual([userMemory.id]);
    const projectList = await store.list({ scopeType: 'project', scopeId: 'marvis-pa' });
    expect(projectList.map((memory) => memory.id)).toEqual([projectMemory.id]);
    expect(projectMemory.scopeType).toBe('project');
    expect(projectMemory.scopeId).toBe('marvis-pa');
    await expect(store.list({ scopeType: 'project' })).rejects.toBeInstanceOf(
      MemoryValidationError,
    );
  });

  it('derives authority and refuses agent edits to user-authorised memories', async () => {
    const userMemory = await store.create(input({ origin: 'user_stated' }));
    expect(userMemory.authority).toBe('user');
    const inferred = await store.create(input({ origin: 'inferred', content: '推断内容' }));
    expect(inferred.authority).toBe('agent');

    await expect(
      store.update(userMemory.id, { content: '改' }, { actor: 'agent' }),
    ).rejects.toBeInstanceOf(MemoryPermissionError);
    await expect(store.archive(userMemory.id, { actor: 'agent' })).rejects.toBeInstanceOf(
      MemoryPermissionError,
    );
  });

  it('rejects a candidate and blocks the same normalized value until lifted', async () => {
    const candidate = await store.create(input({ content: '不要记住这个' }));
    const rejected = await store.reject(candidate.id, { actor: 'user' });
    expect(rejected.status).toBe('archived');
    const rejections = await store.listRejections();
    expect(rejections).toHaveLength(1);
    expect(rejections[0]?.reason).toBe('user_rejected');

    await expect(store.create(input({ content: '  不要记住这个  ' }))).rejects.toBeInstanceOf(
      MemoryRejectedError,
    );

    const overridden = await store.create(
      input({ content: '不要记住这个', actor: 'user', overrideRejection: true }),
    );
    expect(overridden.status).toBe('candidate');
    expect(overridden.authority).toBe('user');
    expect(await store.listRejections()).toHaveLength(0);

    await store.reject(overridden.id, { actor: 'user' });
    const live = await store.listRejections();
    expect(live).toHaveLength(1);
    await store.liftRejection(live[0]?.id ?? '', { actor: 'user' });
    expect(await store.listRejections()).toHaveLength(0);
    expect(await store.listRejections({ includeLifted: true })).toHaveLength(2);
  });

  it('writes a tombstone for a superseded value and blocks resurrection', async () => {
    const old = await activeMemory({
      kind: 'fact',
      content: '目标岗位是后端',
      subjectType: 'goal',
      subjectId: 'job',
    });
    const replacement = await store.create(
      input({
        kind: 'fact',
        content: '目标岗位是 AI 产品',
        subjectType: 'goal',
        subjectId: 'job',
        supersedesId: old.id,
        evidence: [evidence('evt-new', '2026-11-30', 'session-b')],
      }),
    );
    await store.supersede(old.id, replacement.id, { confirmedByUser: true, actor: 'user' });

    const rejections = await store.listRejections();
    expect(
      rejections.some(
        (rejection) =>
          rejection.normalizedValue === '目标岗位是后端' && rejection.reason === 'superseded',
      ),
    ).toBe(true);
    await expect(
      store.create(
        input({
          kind: 'fact',
          content: '目标岗位是后端',
          subjectType: 'goal',
          subjectId: 'job',
        }),
      ),
    ).rejects.toBeInstanceOf(MemoryRejectedError);
  });

  it('pins an active user contract and refuses to archive it until unpinned', async () => {
    const created = await activeMemory({ content: '方案先给取舍，不要直接改代码' });
    const pinned = await store.pin(created.id, { actor: 'user' });
    expect(pinned.pinned).toBe(true);
    expect(pinned.authority).toBe('user');

    const pinnedList = await store.list({ pinned: true });
    expect(pinnedList.map((memory) => memory.id)).toContain(created.id);
    await expect(store.archive(created.id, { actor: 'user' })).rejects.toBeInstanceOf(
      MemoryStateError,
    );

    await store.unpin(created.id, { actor: 'user' });
    expect((await store.archive(created.id, { actor: 'user' })).status).toBe('archived');
  });

  it('caps pinned memories at 20', async () => {
    for (let index = 0; index < 20; index += 1) {
      const created = await activeMemory({ content: `契约 ${index}` });
      await store.pin(created.id, { actor: 'user' });
    }
    const extra = await activeMemory({ content: '第 21 条契约' });

    await expect(store.pin(extra.id, { actor: 'user' })).rejects.toBeInstanceOf(MemoryStateError);
  });

  it('audits mutations and keeps the audit append-only', async () => {
    const created = await store.create(input());
    await store.confirm(created.id, { actor: 'user' });
    await store.pin(created.id, { actor: 'user' });
    await store.unpin(created.id, { actor: 'user' });

    const audit = await store.listAudit(created.id);
    expect(audit.map((entry) => entry.action)).toEqual(
      expect.arrayContaining(['create', 'confirm', 'pin', 'unpin']),
    );

    const row = db.prepare('SELECT id FROM memory_audit LIMIT 1').get() as { id: string };
    expect(() =>
      db.prepare('UPDATE memory_audit SET actor = ? WHERE id = ?').run('agent', row.id),
    ).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM memory_audit WHERE id = ?').run(row.id)).toThrow(
      /append-only/,
    );
    expect(() =>
      db
        .prepare('INSERT OR REPLACE INTO memory_audit SELECT * FROM memory_audit WHERE id = ?')
        .run(row.id),
    ).toThrow(/append-only/);
  });

  it('includes scope, authority, and pinned in exports', async () => {
    const created = await activeMemory({ content: '导出契约' });
    await store.pin(created.id, { actor: 'user' });

    const jsonl = await store.exportJsonl();
    expect(jsonl).toContain('"schema_version":2');
    expect(jsonl).toContain('"scope_type":"user"');
    expect(jsonl).toContain('"authority":"user"');
    expect(jsonl).toContain('"pinned":true');

    const markdown = await store.exportMarkdown();
    expect(markdown).toContain('scope: user:owner');
    expect(markdown).toContain('authority: user');
    expect(markdown).toContain('pinned: true');
  });

  it('rejects partial scope on create', async () => {
    await expect(store.create(input({ scopeType: 'project' }))).rejects.toBeInstanceOf(
      MemoryValidationError,
    );
    await expect(store.create(input({ scopeId: 'marvis-pa' }))).rejects.toBeInstanceOf(
      MemoryValidationError,
    );
  });

  it('does not mint user authority from overrideRejection without a live tombstone', async () => {
    const created = await store.create(
      input({
        origin: 'inferred',
        content: '没有 tombstone 的推断',
        actor: 'user',
        overrideRejection: true,
      }),
    );
    expect(created.authority).toBe('agent');
  });

  it('refuses contesting a pinned contract', async () => {
    const created = await activeMemory({ content: '常驻契约' });
    await store.pin(created.id, { actor: 'user' });
    await expect(store.contest(created.id)).rejects.toBeInstanceOf(MemoryStateError);
  });

  it('refuses agent-only user actions', async () => {
    const active = await activeMemory({ content: '用户契约' });
    const candidate = await store.create(input({ content: '候选' }));

    await expect(store.confirm(active.id, { actor: 'agent' })).rejects.toBeInstanceOf(
      MemoryPermissionError,
    );
    await expect(store.reject(candidate.id, { actor: 'agent' })).rejects.toBeInstanceOf(
      MemoryPermissionError,
    );
    await expect(store.forget(active.id, { actor: 'agent' })).rejects.toBeInstanceOf(
      MemoryPermissionError,
    );
    await expect(store.pin(active.id, { actor: 'agent' })).rejects.toBeInstanceOf(
      MemoryPermissionError,
    );

    await store.pin(active.id, { actor: 'user' });
    await expect(store.unpin(active.id, { actor: 'agent' })).rejects.toBeInstanceOf(
      MemoryPermissionError,
    );

    await store.reject(candidate.id, { actor: 'user' });
    const live = await store.listRejections();
    await expect(store.liftRejection(live[0]?.id ?? '', { actor: 'agent' })).rejects.toBeInstanceOf(
      MemoryPermissionError,
    );
  });

  it('limits agent supersede to agent-authorised memories', async () => {
    const oldAgent = await store.create(
      input({
        kind: 'fact',
        content: '旧推断',
        origin: 'inferred',
        subjectType: 'goal',
        subjectId: 'job-agent',
        evidence: [
          evidence('evt-agent-old-1', '2026-11-20', 'session-a'),
          evidence('evt-agent-old-2', '2026-11-30', 'session-b'),
        ],
      }),
    );
    expect(oldAgent.status).toBe('active');
    expect(oldAgent.authority).toBe('agent');

    const newAgent = await store.create(
      input({
        kind: 'fact',
        content: '新推断',
        origin: 'inferred',
        subjectType: 'goal',
        subjectId: 'job-agent',
        supersedesId: oldAgent.id,
        evidence: [evidence('evt-agent-new', '2026-11-30', 'session-b')],
      }),
    );
    const result = await store.supersede(oldAgent.id, newAgent.id, { actor: 'agent' });
    expect(result.active.status).toBe('active');
    expect(result.active.authority).toBe('agent');

    const oldAgent2 = await store.create(
      input({
        kind: 'fact',
        content: '旧推断 2',
        origin: 'inferred',
        subjectType: 'goal',
        subjectId: 'job-agent-2',
        evidence: [
          evidence('evt-agent-2-1', '2026-11-20', 'session-a'),
          evidence('evt-agent-2-2', '2026-11-30', 'session-b'),
        ],
      }),
    );
    const newUser = await store.create(
      input({
        kind: 'fact',
        content: '用户新事实',
        origin: 'user_stated',
        subjectType: 'goal',
        subjectId: 'job-agent-2',
        supersedesId: oldAgent2.id,
        evidence: [evidence('evt-user-new', '2026-11-30', 'session-b')],
      }),
    );
    await expect(
      store.supersede(oldAgent2.id, newUser.id, { actor: 'agent' }),
    ).rejects.toBeInstanceOf(MemoryPermissionError);
  });

  it('archive does not write a tombstone', async () => {
    const created = await store.create(input({ content: '临时清理' }));
    await store.archive(created.id, { actor: 'user' });
    expect(await store.listRejections({ includeLifted: true })).toHaveLength(0);
  });

  it('archives low-importance agent candidates after 30 days without a tombstone', async () => {
    now = Date.parse('2026-10-01T08:00:00.000Z');
    const stale = await store.create(
      input({
        origin: 'inferred',
        kind: 'fact',
        content: '旧的低价值候选',
        importance: 3,
        evidence: [evidence('evt-stale', '2026-10-01', 'session-old')],
      }),
    );
    now = Date.parse('2026-11-30T08:00:00.000Z');

    const high = await store.create(
      input({
        origin: 'inferred',
        kind: 'preference',
        content: '高价值候选',
        importance: 8,
        evidence: [evidence('evt-high', '2026-11-30', 'session-high')],
      }),
    );
    const sensitive = await store.create(
      input({
        origin: 'inferred',
        kind: 'fact',
        content: '敏感候选',
        importance: 1,
        sensitivity: 'sensitive',
        evidence: [evidence('evt-sensitive', '2026-11-30', 'session-sensitive')],
      }),
    );
    const active = await activeMemory({
      origin: 'user_stated',
      content: '活跃记忆',
      importance: 1,
    });
    const old = await activeMemory({
      origin: 'user_stated',
      content: '旧目标',
      subjectType: 'goal',
      subjectId: 'job',
    });
    const replacement = await store.create(
      input({
        origin: 'inferred',
        content: '替代候选',
        importance: 1,
        subjectType: 'goal',
        subjectId: 'job',
        supersedesId: old.id,
        evidence: [evidence('evt-replacement', '2026-11-30', 'session-replacement')],
      }),
    );

    const archived = await store.archiveStaleCandidates();
    expect(archived.map((memory) => memory.id)).toEqual([stale.id]);
    expect((await store.get(stale.id))?.status).toBe('archived');
    expect((await store.get(high.id))?.status).toBe('candidate');
    expect((await store.get(sensitive.id))?.status).toBe('candidate');
    expect((await store.get(active.id))?.status).toBe('active');
    expect((await store.get(replacement.id))?.status).toBe('candidate');
    expect(await store.listRejections({ includeLifted: true })).toHaveLength(0);

    const audit = await store.listAudit(stale.id);
    expect(
      audit.some(
        (entry) =>
          entry.action === 'archive' &&
          entry.actor === 'system' &&
          entry.reason === 'stale_candidate',
      ),
    ).toBe(true);
  });

  it('does not archive a candidate created exactly at the cutoff', async () => {
    now = Date.parse('2026-10-31T08:00:00.000Z');
    const boundary = await store.create(
      input({
        origin: 'inferred',
        kind: 'fact',
        content: '边界候选',
        importance: 1,
        evidence: [evidence('evt-boundary', '2026-10-31', 'session-boundary')],
      }),
    );
    now = Date.parse('2026-11-30T08:00:00.000Z');

    expect(await store.archiveStaleCandidates()).toHaveLength(0);
    expect((await store.get(boundary.id))?.status).toBe('candidate');
  });

  it('archives low-importance inferred preferences as stale candidates', async () => {
    now = Date.parse('2026-10-01T08:00:00.000Z');
    const preference = await store.create(
      input({
        origin: 'inferred',
        kind: 'preference',
        content: '低价值偏好候选',
        importance: 2,
        evidence: [evidence('evt-pref-stale', '2026-10-01', 'session-old')],
      }),
    );
    expect(preference.status).toBe('candidate');
    now = Date.parse('2026-11-30T08:00:00.000Z');

    const archived = await store.archiveStaleCandidates();
    expect(archived.map((memory) => memory.id)).toEqual([preference.id]);
    expect((await store.get(preference.id))?.status).toBe('archived');
  });

  it('blocks updating content to a rejected value', async () => {
    const rejected = await store.create(input({ content: '不要这个' }));
    await store.reject(rejected.id, { actor: 'user' });
    const other = await store.create(input({ content: '另一条' }));

    await expect(
      store.update(other.id, { content: '不要这个' }, { actor: 'user' }),
    ).rejects.toBeInstanceOf(MemoryRejectedError);
    const overridden = await store.update(
      other.id,
      { content: '不要这个' },
      { actor: 'user', overrideRejection: true },
    );
    expect(overridden.content).toBe('不要这个');
  });

  it('upgrades an auto-active fact to user authority on confirm', async () => {
    const fact = await store.create(
      input({
        kind: 'fact',
        content: '自动转正事实',
        origin: 'inferred',
        evidence: [
          evidence('evt-auto-1', '2026-11-20', 'session-a'),
          evidence('evt-auto-2', '2026-11-30', 'session-b'),
        ],
      }),
    );
    expect(fact.status).toBe('active');
    expect(fact.authority).toBe('agent');

    const confirmed = await store.confirm(fact.id, { actor: 'user' });
    expect(confirmed.authority).toBe('user');
  });
});
