import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteSessionRepository } from './session-store.js';

const cleanups: Array<{ repo: SqliteSessionRepository; dir: string }> = [];

function createRepository(): SqliteSessionRepository {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-session-store-'));
  const repo = new SqliteSessionRepository(path.join(dir, 'marvis.db'));
  cleanups.push({ repo, dir });
  return repo;
}

afterEach(async () => {
  for (const { repo, dir } of cleanups.splice(0)) {
    await repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SqliteSessionRepository', () => {
  it('upserts and lists sessions by last event time', async () => {
    const repo = createRepository();
    await repo.upsertSession({
      dshSessionId: 's1',
      title: 'First',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastEventAt: '2026-01-01T00:01:00.000Z',
    });
    await repo.upsertSession({
      dshSessionId: 's2',
      title: 'Second',
      createdAt: '2026-01-02T00:00:00.000Z',
      lastEventAt: '2026-01-02T00:01:00.000Z',
    });

    const sessions = await repo.listSessions();
    expect(sessions.map((session) => session.id)).toEqual(['s2', 's1']);
    expect(sessions[0]).toMatchObject({
      id: 's2',
      dshSessionId: 's2',
      title: 'Second',
      status: 'active',
    });
    await expect(repo.countSessions()).resolves.toBe(2);
  });

  it('keeps archived status and an existing title on re-upsert', async () => {
    const repo = createRepository();
    await repo.upsertSession({
      dshSessionId: 's1',
      title: 'Keep me',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastEventAt: '2026-01-01T00:01:00.000Z',
    });
    await expect(repo.archiveSession('s1')).resolves.toBe(true);

    await repo.upsertSession({
      dshSessionId: 's1',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastEventAt: '2026-01-03T00:00:00.000Z',
    });

    await expect(repo.getSession('s1')).resolves.toMatchObject({
      title: 'Keep me',
      status: 'archived',
      lastEventAt: '2026-01-03T00:00:00.000Z',
    });
    await expect(repo.archiveSession('s1')).resolves.toBe(false);
  });

  it('archives active rows that are missing from a complete scan', async () => {
    const repo = createRepository();
    await repo.upsertSession({ dshSessionId: 'keep' });
    await repo.upsertSession({ dshSessionId: 'gone' });

    await expect(repo.markMissing(['keep'])).resolves.toBe(1);
    await expect(repo.getSession('keep')).resolves.toMatchObject({ status: 'active' });
    await expect(repo.getSession('gone')).resolves.toMatchObject({ status: 'archived' });
    await expect(repo.countSessions('active')).resolves.toBe(1);
  });

  it('filters by status and caps the list limit', async () => {
    const repo = createRepository();
    for (const id of ['a', 'b', 'c']) {
      await repo.upsertSession({
        dshSessionId: id,
        lastEventAt: `2026-01-0${id === 'a' ? 1 : id === 'b' ? 2 : 3}T00:00:00.000Z`,
      });
    }
    await repo.archiveSession('b');

    const active = await repo.listSessions({ status: 'active' });
    expect(active.map((session) => session.id)).toEqual(['c', 'a']);
    expect(await repo.listSessions({ limit: 1 })).toHaveLength(1);
  });

  it('replaces the usage projection and lists it from a day', async () => {
    const repo = createRepository();
    await repo.replaceUsageDaily([
      { day: '2026-11-29', requests: 2, inputTokens: 10, outputTokens: 5, costUsd: null },
      { day: '2026-11-30', requests: 1, inputTokens: 3, outputTokens: 1, costUsd: null },
    ]);

    await expect(repo.listUsageDaily('2026-11-30')).resolves.toEqual([
      { day: '2026-11-30', requests: 1, inputTokens: 3, outputTokens: 1, costUsd: null },
    ]);

    // Rebuilds replace the whole window instead of accumulating.
    await repo.replaceUsageDaily([
      { day: '2026-11-30', requests: 9, inputTokens: 30, outputTokens: 10, costUsd: null },
    ]);
    await expect(repo.listUsageDaily('')).resolves.toEqual([
      { day: '2026-11-30', requests: 9, inputTokens: 30, outputTokens: 10, costUsd: null },
    ]);
  });
});
