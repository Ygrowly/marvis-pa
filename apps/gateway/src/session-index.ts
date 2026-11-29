import fs from 'node:fs';
import path from 'node:path';
import type { SessionEventLike } from './budget.js';
import { isSafeSessionId } from './ids.js';
import type { SessionRepository } from './session-store.js';
import { isUserAuthored, readMessageText } from './session-text.js';

const SESSION_LOG_FILENAME = 'session.v4.jsonl';
const MAX_TITLE_LENGTH = 200;

export type TurnEventIndexer = (
  sessionId: string,
  events: readonly SessionEventLike[],
) => void | Promise<void>;

type LogEvent = SessionEventLike & {
  readonly id?: string;
  readonly createdAt?: number;
};

export interface SessionLogSummary {
  readonly dshSessionId: string;
  readonly title?: string;
  readonly createdAt: string;
  readonly lastEventAt: string;
  readonly filePath: string;
}

export interface SessionScan {
  readonly sessions: readonly SessionLogSummary[];
  readonly skipped: number;
}

export interface SessionIndexResult {
  readonly scanned: number;
  readonly archived: number;
  readonly skipped: number;
}

/** Scan every project under DSH_HOME; the project key depends on the turn cwd. */
export function scanSessionLogs(dshHome: string): SessionScan {
  const sessionsRoot = path.join(dshHome, 'sessions');
  if (!fs.existsSync(sessionsRoot)) {
    return { sessions: [], skipped: 0 };
  }

  const sessions: SessionLogSummary[] = [];
  let skipped = 0;
  const listed = listSessionLogFiles(sessionsRoot);
  skipped += listed.skipped;
  for (const file of listed.files) {
    const summary = readSessionLog(file);
    if (summary === null) {
      skipped++;
      continue;
    }
    sessions.push(summary);
  }
  return { sessions, skipped };
}

/**
 * Rebuild the projection from dsh logs. A malformed file makes the scan
 * incomplete, so missing-row archival is skipped to avoid false archives.
 */
export async function reconcileSessionIndex(
  repository: SessionRepository,
  dshHome: string,
): Promise<SessionIndexResult> {
  const sessionsRoot = path.join(dshHome, 'sessions');
  if (!fs.existsSync(sessionsRoot)) {
    return { scanned: 0, archived: 0, skipped: 0 };
  }

  const scan = scanSessionLogs(dshHome);
  for (const session of scan.sessions) {
    await repository.upsertSession(upsertFromSummary(session));
  }

  const archived =
    scan.skipped === 0
      ? await repository.markMissing(scan.sessions.map((session) => session.dshSessionId))
      : 0;
  return { scanned: scan.sessions.length, archived, skipped: scan.skipped };
}

/** Incremental update from the events returned by one run. */
export async function indexTurnEvents(
  repository: SessionRepository,
  sessionId: string,
  events: readonly SessionEventLike[],
): Promise<void> {
  if (events.length === 0 || !isSafeSessionId(sessionId)) {
    return;
  }

  // Only an explicit dsh title event may rename a session here. Falling back to
  // this turn's first user message would retitle the session on every turn;
  // that fallback belongs to the full-log scan, where no stored title exists.
  const summary = summarizeEvents(events, false);
  const lastEventAt = new Date(summary.lastTime ?? Date.now()).toISOString();
  await repository.upsertSession({
    dshSessionId: sessionId,
    ...(summary.title !== undefined ? { title: summary.title } : {}),
    createdAt: lastEventAt,
    lastEventAt,
  });
}

function upsertFromSummary(session: SessionLogSummary) {
  return {
    dshSessionId: session.dshSessionId,
    ...(session.title !== undefined ? { title: session.title } : {}),
    createdAt: session.createdAt,
    lastEventAt: session.lastEventAt,
  };
}

/**
 * Locate one session log without scanning every session under each project.
 * A missing sessions root means "not found"; other filesystem failures throw so
 * the history RPC can report an unreadable store instead of a 404.
 */
export function findSessionLogFile(dshHome: string, sessionId: string): string | null {
  if (!isSafeSessionId(sessionId)) {
    return null;
  }

  const sessionsRoot = path.join(dshHome, 'sessions');
  let projects: fs.Dirent[];
  try {
    projects = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      return null;
    }
    throw error;
  }

  for (const project of projects) {
    if (!project.isDirectory()) {
      continue;
    }
    const file = path.join(sessionsRoot, project.name, sessionId, SESSION_LOG_FILENAME);
    if (isExistingFile(file)) {
      return file;
    }
  }
  return null;
}

function isExistingFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      return false;
    }
    throw error;
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

function listSessionLogFiles(sessionsRoot: string): { files: string[]; skipped: number } {
  const files: string[] = [];
  let skipped = 0;

  let projects: fs.Dirent[];
  try {
    projects = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return { files, skipped: 1 };
  }

  for (const project of projects) {
    if (!project.isDirectory()) {
      continue;
    }
    const projectDir = path.join(sessionsRoot, project.name);
    let sessions: fs.Dirent[];
    try {
      sessions = fs.readdirSync(projectDir, { withFileTypes: true });
    } catch {
      skipped++;
      continue;
    }
    for (const session of sessions) {
      if (!session.isDirectory()) {
        continue;
      }
      const file = path.join(projectDir, session.name, SESSION_LOG_FILENAME);
      if (fs.existsSync(file)) {
        files.push(file);
      }
    }
  }
  return { files, skipped };
}

function readSessionLog(filePath: string): SessionLogSummary | null {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }

  const events: LogEvent[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    try {
      const event = JSON.parse(trimmed) as unknown;
      if (isLogEvent(event)) {
        events.push(event);
      }
    } catch {
      // A partial line can exist during a crash; ignore it and keep the rest.
    }
  }

  const session = events.find(
    (event): event is LogEvent & { id: string } =>
      event.type === 'session' && typeof event.id === 'string',
  );
  if (session === undefined) {
    return null;
  }

  const summary = summarizeEvents(events);
  const createdMs =
    session.createdAt !== undefined && Number.isFinite(session.createdAt)
      ? session.createdAt
      : (summary.lastTime ?? Date.now());
  const lastMs = summary.lastTime ?? createdMs;
  return {
    dshSessionId: session.id,
    ...(summary.title !== undefined ? { title: summary.title } : {}),
    createdAt: new Date(createdMs).toISOString(),
    lastEventAt: new Date(lastMs).toISOString(),
    filePath,
  };
}

function isLogEvent(value: unknown): value is LogEvent {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

function summarizeEvents(
  events: readonly LogEvent[],
  includeFallbackTitle = true,
): {
  title?: string;
  lastTime?: number;
} {
  let title: string | undefined;
  let firstUserText: string | undefined;
  let lastTime: number | undefined;

  for (const event of events) {
    if (typeof event.time === 'number' && Number.isFinite(event.time)) {
      lastTime = lastTime === undefined ? event.time : Math.max(lastTime, event.time);
    }
    if (event.type === 'session/title') {
      const candidate = readString(event.data, 'title');
      if (candidate !== null) {
        const normalized = normalizeTitle(candidate);
        if (normalized !== undefined) {
          title = normalized;
        }
      }
    }
    if (
      event.type === 'user/message' &&
      firstUserText === undefined &&
      isUserAuthored(event.data)
    ) {
      const candidate = readMessageText(event.data);
      if (candidate !== null) {
        firstUserText = normalizeTitle(candidate);
      }
    }
  }

  const result: { title?: string; lastTime?: number } = {};
  const resolvedTitle = title ?? (includeFallbackTitle ? firstUserText : undefined);
  if (resolvedTitle !== undefined) {
    result.title = resolvedTitle;
  }
  if (lastTime !== undefined) {
    result.lastTime = lastTime;
  }
  return result;
}

function readString(value: unknown, key: string): string | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === 'string' ? raw : null;
}

function normalizeTitle(value: string): string | undefined {
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized.length === 0 ? undefined : normalized.slice(0, MAX_TITLE_LENGTH);
}
