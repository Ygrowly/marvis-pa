import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { indexTurnEvents, reconcileSessionIndex, scanSessionLogs } from './session-index.js';
import { SqliteSessionRepository } from './session-store.js';

const cleanups: Array<{ repo: SqliteSessionRepository; dir: string }> = [];

function createFixture(): { repo: SqliteSessionRepository; dshHome: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-session-index-'));
  const dshHome = path.join(dir, 'dsh');
  fs.mkdirSync(path.join(dshHome, 'sessions'), { recursive: true });
  const repo = new SqliteSessionRepository(path.join(dir, 'marvis.db'));
  cleanups.push({ repo, dir });
  return { repo, dshHome, dir };
}

function writeLog(
  dshHome: string,
  project: string,
  id: string,
  events: readonly Record<string, unknown>[],
): string {
  const dir = path.join(dshHome, 'sessions', project, id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.v4.jsonl');
  fs.writeFileSync(file, events.map((event) => JSON.stringify(event)).join('\n'));
  return file;
}

function sessionEvent(id: string, createdAt: number): Record<string, unknown> {
  return { type: 'session', version: 4, id, createdAt };
}

function userEvent(
  text: string,
  time: number,
): { type: string; seq: number; time: number; data: Record<string, unknown> } {
  return {
    type: 'user/message',
    seq: 1,
    time,
    data: { content: [{ type: 'text', text }], role: 'user' },
  };
}

function titleEvent(title: string, time: number): Record<string, unknown> {
  return { type: 'session/title', seq: 2, time, data: { title } };
}

afterEach(async () => {
  for (const { repo, dir } of cleanups.splice(0)) {
    await repo.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('session index', () => {
  it('rebuilds title and timestamps from dsh logs across project directories', async () => {
    const { repo, dshHome } = createFixture();
    writeLog(dshHome, 'project-a', 's1', [
      sessionEvent('s1', 1_000),
      userEvent('Hello\nworld', 1_100),
      titleEvent('Hello world', 1_200),
      { type: 'turn/end', seq: 3, time: 1_300 },
    ]);
    writeLog(dshHome, 'project-b', 's2', [
      sessionEvent('s2', 2_000),
      userEvent('Second', 2_100),
      { type: 'turn/end', seq: 3, time: 2_200 },
    ]);

    const scan = scanSessionLogs(dshHome);
    expect(scan).toMatchObject({ skipped: 0 });
    expect(scan.sessions).toHaveLength(2);

    await expect(reconcileSessionIndex(repo, dshHome)).resolves.toEqual({
      scanned: 2,
      archived: 0,
      skipped: 0,
    });

    const sessions = await repo.listSessions();
    expect(sessions.map((session) => session.id)).toEqual(['s2', 's1']);
    expect(sessions[1]).toMatchObject({
      id: 's1',
      title: 'Hello world',
      createdAt: '1970-01-01T00:00:01.000Z',
      lastEventAt: '1970-01-01T00:00:01.300Z',
    });
    expect(sessions[0]).toMatchObject({
      id: 's2',
      title: 'Second',
    });
  });

  it('archives sessions whose logs disappeared', async () => {
    const { repo, dshHome } = createFixture();
    writeLog(dshHome, 'project-a', 's1', [sessionEvent('s1', 1_000)]);
    writeLog(dshHome, 'project-a', 's2', [sessionEvent('s2', 2_000)]);
    await reconcileSessionIndex(repo, dshHome);

    fs.rmSync(path.join(dshHome, 'sessions', 'project-a', 's2'), {
      recursive: true,
      force: true,
    });
    await expect(reconcileSessionIndex(repo, dshHome)).resolves.toEqual({
      scanned: 1,
      archived: 1,
      skipped: 0,
    });
    await expect(repo.getSession('s1')).resolves.toMatchObject({ status: 'active' });
    await expect(repo.getSession('s2')).resolves.toMatchObject({ status: 'archived' });
  });

  it('does not archive when a log file is unreadable or malformed', async () => {
    const { repo, dshHome } = createFixture();
    writeLog(dshHome, 'project-a', 's1', [sessionEvent('s1', 1_000)]);
    await reconcileSessionIndex(repo, dshHome);

    writeLog(dshHome, 'project-a', 'broken', [{ type: 'user/message', time: 1_100 }]);
    await expect(reconcileSessionIndex(repo, dshHome)).resolves.toEqual({
      scanned: 1,
      archived: 0,
      skipped: 1,
    });
    await expect(repo.getSession('s1')).resolves.toMatchObject({ status: 'active' });
  });

  it('does not retitle a session from a turn without a title event', async () => {
    const { repo } = createFixture();
    await repo.upsertSession({
      dshSessionId: 's1',
      title: 'First title',
      lastEventAt: '1970-01-01T00:00:01.000Z',
    });

    await indexTurnEvents(repo, 's1', [userEvent('a later user message', 2_000)]);

    await expect(repo.getSession('s1')).resolves.toMatchObject({
      title: 'First title',
      lastEventAt: '1970-01-01T00:00:02.000Z',
    });
  });

  it('skips injected runtime context for the title fallback', async () => {
    const { repo, dshHome } = createFixture();
    writeLog(dshHome, 'project-a', 's1', [
      sessionEvent('s1', 1_000),
      {
        type: 'user/message',
        seq: 1,
        time: 1_100,
        data: {
          role: 'user',
          source: { kind: 'runtime-context', form: 'snapshot' },
          content: [{ type: 'text', text: 'Current working directory: X' }],
        },
      },
      userEvent('real prompt', 1_200),
    ]);

    await reconcileSessionIndex(repo, dshHome);
    await expect(repo.getSession('s1')).resolves.toMatchObject({ title: 'real prompt' });
  });

  it('updates the index from one turn without reading the log tree', async () => {
    const { repo } = createFixture();
    await indexTurnEvents(repo, 's1', [
      { type: 'session/title', time: 1_000, data: { title: 'From events' } },
      { type: 'turn/end', time: 1_100, data: { turn: 1 } },
    ]);

    await expect(repo.getSession('s1')).resolves.toMatchObject({
      title: 'From events',
      lastEventAt: '1970-01-01T00:00:01.100Z',
    });

    await indexTurnEvents(repo, 's2', []);
    await expect(repo.getSession('s2')).resolves.toBeNull();
    await indexTurnEvents(repo, '../s3', [{ type: 'turn/end', time: 1_200 }]);
    await expect(repo.getSession('../s3')).resolves.toBeNull();
  });

  it('archives active rows when the sessions root is empty', async () => {
    const { repo, dshHome } = createFixture();
    await repo.upsertSession({ dshSessionId: 's1' });

    await expect(reconcileSessionIndex(repo, dshHome)).resolves.toEqual({
      scanned: 0,
      archived: 1,
      skipped: 0,
    });
    await expect(repo.getSession('s1')).resolves.toMatchObject({ status: 'archived' });
  });
});
