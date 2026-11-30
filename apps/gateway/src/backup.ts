import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Logger } from './logger.js';
import { localDayKey } from './usage.js';

const DAILY_PREFIX = 'daily-';
const ARCHIVE_SUFFIX = '.tar.gz';
const MANIFEST_NAME = 'manifest.json';
const DB_MEMBER = 'marvis.db';

/** Config files worth restoring; everything else in a profile is disposable. */
const PROFILE_CONFIG_FILES = [
  'cordis.yml',
  'cordis.patch.yml',
  'package.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
];

export interface BackupPaths {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly dshHome: string;
}

export interface BackupResult {
  readonly created: boolean;
  readonly path?: string;
  readonly reason?: 'exists';
  readonly pruned: readonly string[];
}

export interface BackupStatus {
  readonly last_success_at: string | null;
  readonly last_error: string | null;
  readonly consecutive_failures: number;
  readonly state: 'ok' | 'degraded';
}

export interface RestoreResult {
  readonly restored: readonly string[];
  readonly pre_restore_backup: string | null;
  readonly aside: readonly string[];
}

export function dailyBackupName(now: number): string {
  return `${DAILY_PREFIX}${localDayKey(now)}${ARCHIVE_SUFFIX}`;
}

/**
 * One archive per local day. The dsh event log is the source of truth, so the
 * SQLite file is captured with `VACUUM INTO` (a consistent online snapshot)
 * instead of copying a live WAL database.
 */
export async function createDailyBackup(
  options: BackupPaths & { now?: number },
): Promise<BackupResult> {
  const now = options.now ?? Date.now();
  return createBackup({ ...options, name: dailyBackupName(now), now });
}

export async function createBackup(
  options: BackupPaths & { name: string; now?: number; prune?: boolean },
): Promise<BackupResult> {
  const now = options.now ?? Date.now();
  const backupsDir = path.join(options.dataDir, 'backups');
  const archivePath = path.join(backupsDir, options.name);
  await fsp.mkdir(backupsDir, { recursive: true });

  if (await exists(archivePath)) {
    return { created: false, reason: 'exists', pruned: [] };
  }

  const staging = await fsp.mkdtemp(path.join(backupsDir, '.tmp-'));
  const tempArchive = path.join(backupsDir, `.tmp-archive-${randomUUID()}${ARCHIVE_SUFFIX}`);
  try {
    const snapshot = path.join(staging, DB_MEMBER);
    await vacuumInto(options.dbPath, snapshot);

    const stagingDsh = path.join(staging, 'dsh');
    await stageDirectory(path.join(options.dshHome, 'sessions'), path.join(stagingDsh, 'sessions'));
    await stageDirectory(path.join(options.dshHome, 'marvis'), path.join(stagingDsh, 'marvis'));
    await stageProfileConfigs(options.dshHome, stagingDsh);

    await fsp.writeFile(
      path.join(staging, MANIFEST_NAME),
      `${JSON.stringify(
        {
          format: 'marvis-backup/1',
          created_at: new Date(now).toISOString(),
          includes: [DB_MEMBER, 'dsh/sessions', 'dsh/marvis', 'dsh/profiles/* config'],
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    await runTar(['-czf', path.basename(tempArchive), '-C', path.basename(staging), '.'], {
      cwd: backupsDir,
    });
    // Publish only a complete archive: a SIGKILL mid-tar must not leave a
    // truncated `daily-*.tar.gz` that later runs mistake for today's backup.
    await fsp.rename(tempArchive, archivePath);
  } catch (error) {
    await fsp.rm(tempArchive, { force: true });
    throw error;
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
  }

  const pruned = options.prune === false ? [] : await pruneBackups(backupsDir);
  return { created: true, path: archivePath, pruned };
}

/**
 * Keep the newest 7 daily archives plus the earliest archive of each of the
 * last 4 ISO weeks. Weekly files are the same daily files, so no duplicate.
 */
export async function pruneBackups(backupsDir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fsp.readdir(backupsDir);
  } catch {
    return [];
  }

  // A SIGKILL mid-backup leaves staging dirs / an unpublished archive behind.
  // They are never valid backups; clean them once they are clearly stale.
  for (const name of names) {
    if (!name.startsWith('.tmp-') && !name.startsWith('.restore-')) {
      continue;
    }
    try {
      const info = await fsp.stat(path.join(backupsDir, name));
      if (Date.now() - info.mtimeMs > 24 * 60 * 60 * 1000) {
        await fsp.rm(path.join(backupsDir, name), { recursive: true, force: true });
      }
    } catch {
      // A concurrent cleanup or a vanished temp file is harmless.
    }
  }

  const dates = names
    .map((name) => dailyNameDate(name))
    .filter((date): date is string => date !== null)
    .sort()
    .reverse();
  if (dates.length === 0) {
    return [];
  }

  const keep = new Set(dates.slice(0, 7));
  const weeks = new Map<string, string>();
  for (const date of dates) {
    const week = weekStartKey(date);
    const current = weeks.get(week);
    if (current === undefined || date < current) {
      weeks.set(week, date);
    }
  }
  for (const date of [...weeks.values()].sort().reverse().slice(0, 4)) {
    keep.add(date);
  }

  const deleted: string[] = [];
  for (const date of dates) {
    if (keep.has(date)) {
      continue;
    }
    const name = `${DAILY_PREFIX}${date}${ARCHIVE_SUFFIX}`;
    await fsp.rm(path.join(backupsDir, name), { force: true });
    deleted.push(name);
  }
  return deleted;
}

export async function restoreBackup(
  archivePath: string,
  options: BackupPaths & { now?: number },
): Promise<RestoreResult> {
  const now = options.now ?? Date.now();
  const absoluteArchive = path.resolve(archivePath);
  if (!(await exists(absoluteArchive))) {
    throw new Error(`backup not found: ${absoluteArchive}`);
  }

  const backupsDir = path.join(options.dataDir, 'backups');
  await fsp.mkdir(backupsDir, { recursive: true });
  const stamp = archiveStamp(now);
  const staging = await fsp.mkdtemp(path.join(backupsDir, '.restore-'));
  const aside: string[] = [];
  let preRestore: string | null = null;
  try {
    // Copy before creating the pre-restore backup: that backup prunes old
    // dailies, and the archive being restored may itself be an old daily.
    const archiveCopy = path.join(staging, 'archive.tar.gz');
    await fsp.copyFile(absoluteArchive, archiveCopy);
    const members = await listArchive(archiveCopy);
    for (const member of members) {
      if (member.startsWith('/') || member.split('/').includes('..')) {
        throw new Error(`unsafe path in backup: ${member}`);
      }
    }
    if (!members.includes(MANIFEST_NAME) || !members.includes(DB_MEMBER)) {
      throw new Error('not a marvis backup: manifest.json or marvis.db missing');
    }
    if (
      !members.some((member) => member === 'dsh/sessions' || member.startsWith('dsh/sessions/'))
    ) {
      throw new Error('not a marvis backup: dsh/sessions missing');
    }
    if (!members.some((member) => member === 'dsh/marvis' || member.startsWith('dsh/marvis/'))) {
      throw new Error('not a marvis backup: dsh/marvis missing');
    }

    if (await exists(options.dbPath)) {
      const result = await createBackup({
        ...options,
        name: `pre-restore-${stamp}${ARCHIVE_SUFFIX}`,
        now,
        prune: false,
      });
      preRestore = result.path ?? null;
    }

    const extract = path.join(staging, 'extract');
    await fsp.mkdir(extract);
    await runTar(['-xzf', 'archive.tar.gz', '-C', 'extract'], { cwd: staging });
    const restoredRoot = extract;

    await fsp.mkdir(path.dirname(options.dbPath), { recursive: true });
    await fsp.mkdir(options.dshHome, { recursive: true });
    const sessionsDir = path.join(options.dshHome, 'sessions');
    const marvisDir = path.join(options.dshHome, 'marvis');
    const dbTemp = `${options.dbPath}.restore-${stamp}`;
    const sessionsTemp = `${sessionsDir}.restore-${stamp}`;
    const marvisTemp = `${marvisDir}.restore-${stamp}`;

    // Copy next to the targets first so the swap is a same-volume rename and
    // any EXDEV / ENOSPC failure leaves the current data untouched.
    try {
      await fsp.copyFile(path.join(restoredRoot, DB_MEMBER), dbTemp);
      await fsp.cp(path.join(restoredRoot, 'dsh', 'sessions'), sessionsTemp, {
        recursive: true,
      });
      await fsp.cp(path.join(restoredRoot, 'dsh', 'marvis'), marvisTemp, {
        recursive: true,
      });
    } catch (error) {
      await fsp.rm(dbTemp, { force: true });
      await fsp.rm(sessionsTemp, { recursive: true, force: true });
      await fsp.rm(marvisTemp, { recursive: true, force: true });
      throw error;
    }

    for (const suffix of ['', '-wal', '-shm'] as const) {
      const moved = await moveAside(`${options.dbPath}${suffix}`, stamp);
      if (moved !== null) {
        aside.push(moved);
      }
    }
    await fsp.rename(dbTemp, options.dbPath);

    for (const [temp, target] of [
      [sessionsTemp, sessionsDir],
      [marvisTemp, marvisDir],
    ] as const) {
      const moved = await moveAside(target, stamp);
      if (moved !== null) {
        aside.push(moved);
      }
      await fsp.rename(temp, target);
    }

    aside.push(
      ...(await keepProfileConfigs(
        path.join(restoredRoot, 'dsh', 'profiles'),
        options.dshHome,
        stamp,
      )),
    );
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
  }

  return {
    restored: [DB_MEMBER, 'dsh/sessions', 'dsh/marvis', 'dsh/profiles/* config'],
    pre_restore_backup: preRestore,
    aside,
  };
}

export interface BackupRunnerOptions extends BackupPaths {
  readonly logger: Logger;
  readonly intervalMs?: number;
  readonly now?: () => number;
}

/**
 * Restart-safe daily backup: run on startup and hourly, but `createDailyBackup`
 * skips when today's archive already exists. Failures retry on the next tick
 * and surface as `degraded` after two consecutive attempts.
 */
export class BackupRunner {
  private readonly options: BackupRunnerOptions;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private lastSuccessAt: string | null = null;
  private lastError: string | null = null;
  private failures = 0;

  constructor(options: BackupRunnerOptions) {
    this.options = options;
  }

  start(): void {
    if (this.timer !== undefined) {
      return;
    }
    void this.run();
    this.timer = setInterval(() => void this.run(), this.options.intervalMs ?? 60 * 60 * 1000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async run(): Promise<BackupResult | null> {
    if (this.running) {
      return null;
    }
    this.running = true;
    try {
      const now = this.options.now?.() ?? Date.now();
      const result = await createDailyBackup({
        dataDir: this.options.dataDir,
        dbPath: this.options.dbPath,
        dshHome: this.options.dshHome,
        now,
      });
      this.lastSuccessAt = new Date(now).toISOString();
      this.lastError = null;
      this.failures = 0;
      if (result.created) {
        this.options.logger.info(
          { path: result.path, pruned: result.pruned.length },
          'backup created',
        );
      } else {
        this.options.logger.debug({ reason: result.reason }, 'backup skipped');
      }
      return result;
    } catch (error) {
      this.failures += 1;
      this.lastError = error instanceof Error ? error.message : String(error);
      this.options.logger.error({ err: error, failures: this.failures }, 'backup failed');
      return null;
    } finally {
      this.running = false;
    }
  }

  getStatus(): BackupStatus {
    return {
      last_success_at: this.lastSuccessAt,
      last_error: this.lastError,
      consecutive_failures: this.failures,
      state: this.failures >= 2 ? 'degraded' : 'ok',
    };
  }
}

async function vacuumInto(source: string, target: string): Promise<void> {
  if (!(await exists(source))) {
    throw new Error(`database not found: ${source}`);
  }
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
}

async function stageDirectory(source: string, target: string): Promise<void> {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  try {
    await fsp.cp(source, target, {
      recursive: true,
      filter: (entry) => !isExcludedName(path.basename(entry)),
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
    await fsp.mkdir(target, { recursive: true });
  }
}

async function stageProfileConfigs(dshHome: string, stagingDsh: string): Promise<void> {
  const profilesDir = path.join(dshHome, 'profiles');
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(profilesDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const target = path.join(stagingDsh, 'profiles', entry.name);
    await fsp.mkdir(target, { recursive: true });
    for (const file of PROFILE_CONFIG_FILES) {
      try {
        await fsp.copyFile(path.join(profilesDir, entry.name, file), path.join(target, file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }
    }
  }
}

async function keepProfileConfigs(
  stagingProfiles: string,
  dshHome: string,
  stamp: string,
): Promise<string[]> {
  const aside: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(stagingProfiles, { withFileTypes: true });
  } catch {
    return aside;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const target = path.join(dshHome, 'profiles', entry.name);
    await fsp.mkdir(target, { recursive: true });
    for (const file of PROFILE_CONFIG_FILES) {
      const source = path.join(stagingProfiles, entry.name, file);
      if (!(await exists(source))) {
        continue;
      }
      const targetFile = path.join(target, file);
      const moved = await moveAside(targetFile, stamp);
      if (moved !== null) {
        aside.push(moved);
      }
      await fsp.copyFile(source, targetFile);
    }
  }
  return aside;
}

async function moveAside(target: string, stamp: string): Promise<string | null> {
  if (!(await exists(target))) {
    return null;
  }
  const aside = `${target}.pre-restore-${stamp}`;
  await fsp.rename(target, aside);
  return aside;
}

function isExcludedName(name: string): boolean {
  return (
    name === 'node_modules' ||
    name === '.credentials.yaml' ||
    name.startsWith('.env') ||
    name.endsWith('.key') ||
    name.endsWith('.pem')
  );
}

function dailyNameDate(name: string): string | null {
  if (!name.startsWith(DAILY_PREFIX) || !name.endsWith(ARCHIVE_SUFFIX)) {
    return null;
  }
  const date = name.slice(DAILY_PREFIX.length, -ARCHIVE_SUFFIX.length);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null;
}

/** Monday of the week containing a `YYYY-MM-DD` date, as `YYYY-MM-DD`. */
function weekStartKey(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  const value = new Date(year ?? 1970, (month ?? 1) - 1, day ?? 1, 12);
  const offset = (value.getDay() + 6) % 7;
  value.setDate(value.getDate() - offset);
  return localDayKey(value.getTime());
}

function archiveStamp(now: number): string {
  const date = new Date(now);
  return `${localDayKey(now).replaceAll('-', '')}-${String(date.getHours()).padStart(2, '0')}${String(
    date.getMinutes(),
  ).padStart(2, '0')}${String(date.getSeconds()).padStart(2, '0')}`;
}

async function exists(target: string): Promise<boolean> {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

function runTar(args: string[], options: { cwd?: string } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', args, { cwd: options.cwd, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`tar exited ${code}: ${stderr.trim()}`));
      }
    });
  });
}

function listArchive(archivePath: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const absolute = path.resolve(archivePath);
    const child = spawn('tar', ['-tzf', path.basename(absolute)], {
      cwd: path.dirname(absolute),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`tar exited ${code}: ${stderr.trim()}`));
        return;
      }
      resolve(
        stdout
          .split('\n')
          .map((line) => line.trim().replace(/^\.\//, ''))
          .filter((line) => line.length > 0),
      );
    });
  });
}
