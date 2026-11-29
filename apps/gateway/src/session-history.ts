import { readFile } from 'node:fs/promises';
import { isSafeSessionId } from './ids.js';
import { findSessionLogFile } from './session-index.js';
import { isUserAuthored, readFullMessageText } from './session-text.js';

export const DEFAULT_HISTORY_LIMIT = 50;
export const MAX_HISTORY_LIMIT = 200;

export interface HistoryMessage {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly seq?: number;
  readonly time?: number;
}

export interface SessionHistory {
  readonly messages: readonly HistoryMessage[];
  readonly lastSeq: number | null;
}

export class SessionLogNotFoundError extends Error {
  constructor(readonly sessionId: string) {
    super(`session log not found: ${sessionId}`);
    this.name = 'SessionLogNotFoundError';
  }
}

/**
 * Rebuild a short transcript from the authoritative dsh JSONL. This is the
 * history path behind `session.history`; the in-memory SSE ring is only for
 * short reconnects.
 */
export async function readSessionHistory(
  dshHome: string,
  sessionId: string,
  limit = DEFAULT_HISTORY_LIMIT,
): Promise<SessionHistory> {
  if (!isSafeSessionId(sessionId)) {
    throw new Error('unsafe session id');
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_HISTORY_LIMIT) {
    throw new Error(`history limit must be between 1 and ${MAX_HISTORY_LIMIT}`);
  }

  const filePath = findSessionLogFile(dshHome, sessionId);
  if (filePath === null) {
    throw new SessionLogNotFoundError(sessionId);
  }

  const text = await readFile(filePath, 'utf8');
  const messages: HistoryMessage[] = [];
  let lastSeq: number | null = null;

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }

    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      // A crash can leave a partial last line; keep the complete prefix.
      continue;
    }
    if (typeof event !== 'object' || event === null || Array.isArray(event)) {
      continue;
    }

    const record = event as Record<string, unknown>;
    const seq = typeof record.seq === 'number' && Number.isFinite(record.seq) ? record.seq : null;
    if (seq !== null) {
      lastSeq = lastSeq === null ? seq : Math.max(lastSeq, seq);
    }

    if (record.type !== 'user/message' && record.type !== 'assistant/message') {
      continue;
    }
    if (record.type === 'user/message' && !isUserAuthored(record.data)) {
      // dsh records injected runtime context (cwd snapshots, system reminders)
      // as user/message with source.kind=runtime-context; it is not transcript.
      continue;
    }
    const messageText = readFullMessageText(record.data);
    if (messageText === null) {
      continue;
    }

    messages.push({
      role: record.type === 'user/message' ? 'user' : 'assistant',
      text: messageText,
      ...(seq === null ? {} : { seq }),
      ...(typeof record.time === 'number' && Number.isFinite(record.time)
        ? { time: record.time }
        : {}),
    });
  }

  return { messages: messages.slice(-limit), lastSeq };
}
