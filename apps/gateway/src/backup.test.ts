import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { BackupRunner, createDailyBackup, pruneBackups, restoreBackup } from './backup.js';
import type { Logger } from './logger.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface Fixture {
  dataDir: string;
  dbPath: string;
  dshHome: string;
  backupsDir: string;
}

function createFixture(): Fixture {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-backup-'));
  dirs.push(dataDir);
  const dbPath = path.join(dataDir, 'marvis.db');
  const dshHome = path.join(dataDir, 'dsh');
  const backupsDir = path.join(dataDir, 'backups');

  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT)');
  db.prepare('INSERT INTO settings VALUES (?, ?)').run('mode', 'original');
  db.close();

  writeFile(path.join(dshHome, 'sessions', 's1', 'session.v4.jsonl'), '{"type":"user/message"}\n');
  writeFile(path.join(dshHome, 'sessions', 's1', '.env.local'), 'SECRET=env\n');
  writeFile(path.join(dshHome, 'sessions', 's1', 'notes.key'), 'KEY-MATERIAL\n');
  writeFile(path.join(dshHome, 'sessions', 's1', 'node_modules', 'pkg', 'index.js'), 'module\n');
  writeFile(path.join(dshHome, 'marvis', 'tool-audit.jsonl'), '{"tool":"file_read"}\n');
  writeFile(path.join(dshHome, 'profiles', 'sdk-minimal', 'cordis.yml'), 'plugins: []\n');
  writeFile(
    path.join(dshHome, 'profiles', 'sdk-minimal', 'cordis.patch.yml'),
    'providers:\n  key: env\n',
  );
  writeFile(path.join(dshHome, 'profiles', 'sdk-minimal', 'package.json'), '{}\n');
  writeFile(path.join(dshHome, '.credentials.yaml'), 'apiKey: SUPER-SECRET\n');

  return { dataDir, dbPath, dshHome, backupsDir };
}

function writeFile(target: string, content: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function listTar(archive: string): string[] {
  const result = spawnSync('tar', ['-tzf', path.basename(archive)], {
    cwd: path.dirname(archive),
    encoding: 'utf8',
  });
  expect(result.status).toBe(0);
  return (result.stdout ?? '')
    .split('\n')
    .map((line) => line.trim().replace(/^\.\//, ''))
    .filter((line) => line.length > 0 && line !== '.');
}

function readSetting(dbPath: string): string | undefined {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('mode') as
      | { value: string }
      | undefined;
    return row?.value;
  } finally {
    db.close();
  }
}

describe('createDailyBackup', () => {
  it('archives the db, sessions, audit and profile config without credentials', async () => {
    const fixture = createFixture();
    const now = new Date(2026, 10, 30, 9).getTime();

    const result = await createDailyBackup({ ...fixture, now });

    expect(result.created).toBe(true);
    expect(path.basename(result.path ?? '')).toBe('daily-2026-11-30.tar.gz');
    const members = listTar(result.path ?? '');
    expect(members).toContain('manifest.json');
    expect(members).toContain('marvis.db');
    expect(members).toContain('dsh/sessions/s1/session.v4.jsonl');
    expect(members).toContain('dsh/marvis/tool-audit.jsonl');
    expect(members).toContain('dsh/profiles/sdk-minimal/cordis.yml');
    expect(members.some((member) => member.includes('.credentials'))).toBe(false);
    expect(members.some((member) => member.includes('.env'))).toBe(false);
    expect(members.some((member) => member.includes('.key'))).toBe(false);
    expect(members.some((member) => member.includes('node_modules'))).toBe(false);

    const again = await createDailyBackup({ ...fixture, now });
    expect(again).toMatchObject({ created: false, reason: 'exists' });
  });
});

describe('pruneBackups', () => {
  it('keeps the newest 7 days plus one archive per week for 4 weeks', async () => {
    const fixture = createFixture();
    fs.mkdirSync(fixture.backupsDir, { recursive: true });
    const dates: string[] = [];
    for (let day = 11; day <= 30; day += 1) {
      const date = `2026-11-${String(day).padStart(2, '0')}`;
      dates.push(date);
      fs.writeFileSync(path.join(fixture.backupsDir, `daily-${date}.tar.gz`), '');
    }
    fs.writeFileSync(path.join(fixture.backupsDir, 'notes.txt'), 'keep me');

    const deleted = await pruneBackups(fixture.backupsDir);

    const remaining = fs.readdirSync(fixture.backupsDir).sort();
    expect(remaining).toContain('notes.txt');
    expect(remaining).toHaveLength(11);
    for (const day of ['24', '25', '26', '27', '28', '29', '30']) {
      expect(remaining).toContain(`daily-2026-11-${day}.tar.gz`);
    }
    for (const day of ['11', '16', '23']) {
      expect(remaining).toContain(`daily-2026-11-${day}.tar.gz`);
    }
    expect(deleted).toHaveLength(10);
    expect(remaining).not.toContain('daily-2026-11-12.tar.gz');
  });
});

describe('restoreBackup', () => {
  it('restores the db and sessions and keeps the previous data aside', async () => {
    const fixture = createFixture();
    const now = new Date(2026, 10, 30, 9).getTime();
    const backup = await createDailyBackup({ ...fixture, now });

    const db = new DatabaseSync(fixture.dbPath);
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run('changed', 'mode');
    db.close();
    writeFile(
      path.join(fixture.dshHome, 'sessions', 's1', 'session.v4.jsonl'),
      '{"type":"changed"}\n',
    );
    writeFile(path.join(fixture.dshHome, 'profiles', 'sdk-minimal', 'cordis.yml'), 'changed\n');

    const result = await restoreBackup(backup.path ?? '', { ...fixture, now });

    expect(readSetting(fixture.dbPath)).toBe('original');
    expect(
      fs.readFileSync(path.join(fixture.dshHome, 'sessions', 's1', 'session.v4.jsonl'), 'utf8'),
    ).toBe('{"type":"user/message"}\n');
    expect(
      fs.readFileSync(path.join(fixture.dshHome, 'profiles', 'sdk-minimal', 'cordis.yml'), 'utf8'),
    ).toBe('plugins: []\n');
    expect(result.pre_restore_backup).not.toBeNull();
    expect(result.aside.length).toBeGreaterThan(0);
    expect(result.aside.some((target) => target.includes('cordis.yml'))).toBe(true);
    expect(fs.existsSync(path.join(fixture.dshHome, '.credentials.yaml'))).toBe(true);
  });

  it('rejects an archive that is not a marvis backup', async () => {
    const fixture = createFixture();
    const bogus = path.join(fixture.dataDir, 'bogus.tar.gz');
    writeFile(path.join(fixture.dataDir, 'plain.txt'), 'nope');
    const tar = spawnSync('tar', ['-czf', 'bogus.tar.gz', '-C', '.', 'plain.txt'], {
      cwd: fixture.dataDir,
    });
    expect(tar.status).toBe(0);

    await expect(restoreBackup(bogus, fixture)).rejects.toThrow('manifest.json');
  });

  it('restores an old archive and keeps the source file', async () => {
    const fixture = createFixture();
    const oldBackup = await createDailyBackup({
      ...fixture,
      now: new Date(2026, 9, 1, 9).getTime(),
    });
    for (const date of ['11-02', '11-09', '11-16', '11-23', '11-24', '11-25', '11-26', '11-27']) {
      fs.writeFileSync(path.join(fixture.backupsDir, `daily-2026-${date}.tar.gz`), '');
    }

    const result = await restoreBackup(oldBackup.path ?? '', {
      ...fixture,
      now: new Date(2026, 10, 30, 9).getTime(),
    });

    expect(result.pre_restore_backup).not.toBeNull();
    expect(fs.existsSync(oldBackup.path ?? '')).toBe(true);
    expect(readSetting(fixture.dbPath)).toBe('original');
  });
});

describe('BackupRunner', () => {
  it('creates once per day and reports ok', async () => {
    const fixture = createFixture();
    const { logger, errors } = fakeLogger();
    const now = new Date(2026, 10, 30, 9).getTime();
    const runner = new BackupRunner({ ...fixture, logger, now: () => now, intervalMs: 60_000 });

    const first = await runner.run();
    const second = await runner.run();

    expect(first?.created).toBe(true);
    expect(second?.created).toBe(false);
    expect(runner.getStatus()).toMatchObject({
      consecutive_failures: 0,
      state: 'ok',
      last_error: null,
    });
    expect(errors).toHaveLength(0);
  });

  it('counts failures and degrades after two consecutive failures', async () => {
    const fixture = createFixture();
    const { logger, errors } = fakeLogger();
    const missingDb = path.join(fixture.dataDir, 'missing.db');
    const runner = new BackupRunner({
      ...fixture,
      dbPath: missingDb,
      logger,
      intervalMs: 60_000,
    });

    await runner.run();
    await runner.run();

    expect(runner.getStatus()).toMatchObject({
      consecutive_failures: 2,
      state: 'degraded',
    });
    expect(runner.getStatus().last_error).toContain('database not found');
    expect(errors).toHaveLength(2);

    const db = new DatabaseSync(missingDb);
    db.exec('CREATE TABLE t(x INTEGER)');
    db.close();
    const recovered = await runner.run();

    expect(recovered?.created).toBe(true);
    expect(runner.getStatus()).toMatchObject({
      consecutive_failures: 0,
      state: 'ok',
      last_error: null,
    });
  });
});

function fakeLogger(): { logger: Logger; errors: unknown[] } {
  const errors: unknown[] = [];
  return {
    errors,
    logger: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (fields) => {
        errors.push(fields);
      },
    },
  };
}
