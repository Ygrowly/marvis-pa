import { readFile } from 'node:fs/promises';
import { isSafeSessionId } from './ids.js';
import { SessionLogNotFoundError } from './session-history.js';
import { findSessionLogFile } from './session-index.js';
import { isUserAuthored, readTextBlocks } from './session-text.js';

/** The three v1 triggers from `docs/modules/memory-extract.md` §3. */
export const EXTRACT_TRIGGERS = ['session_end', 'manual', 'catch_up'] as const;
export type ExtractTrigger = (typeof EXTRACT_TRIGGERS)[number];

/** One usable event from a dsh session log; the session header has no seq and is dropped. */
export interface ExtractLogEvent {
  readonly seq: number;
  readonly type: string;
  readonly time: number | null;
  readonly data: unknown;
  /**
   * Raw dsh surface marker (`'append'` or a `replace` range). Kept opaque here;
   * log readers that reconstruct the live surface honor replacements with it.
   */
  readonly surfaceOp?: unknown;
}

/** A message the extraction prompt may see, tied back to the log by `sourceRef`. */
export interface ExtractMessage {
  readonly seq: number;
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly sourceRef: string;
}

export interface ExtractSession {
  readonly sessionId: string;
  readonly filePath: string;
  readonly events: readonly ExtractLogEvent[];
}

/** Stable evidence reference for a dsh event: the log has no per-event id. */
export function sourceRefFor(sessionId: string, seq: number): string {
  return `${sessionId}:${seq}`;
}

export function lastEventSeq(events: readonly ExtractLogEvent[]): number | null {
  let last: number | null = null;
  for (const event of events) {
    last = last === null ? event.seq : Math.max(last, event.seq);
  }
  return last;
}

/**
 * Read one session log and keep only events that can be sliced and cited.
 * A partial trailing line (crash) and malformed records are skipped: the log
 * is append-only, so a later successful run can still cover the same range.
 */
export async function readExtractSession(
  dshHome: string,
  sessionId: string,
): Promise<ExtractSession> {
  if (!isSafeSessionId(sessionId)) {
    throw new Error('unsafe session id');
  }
  const filePath = findSessionLogFile(dshHome, sessionId);
  if (filePath === null) {
    throw new SessionLogNotFoundError(sessionId);
  }

  const text = await readFile(filePath, 'utf8');
  const events: ExtractLogEvent[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const event = toExtractLogEvent(value);
    if (event !== null) {
      events.push(event);
    }
  }
  return { sessionId, filePath, events };
}

/** Inclusive event range; callers turn stored source refs back into seq numbers. */
export function sliceExtractEvents(
  events: readonly ExtractLogEvent[],
  fromSeq: number,
  toSeq: number,
): ExtractLogEvent[] {
  if (!Number.isSafeInteger(fromSeq) || fromSeq < 0) {
    throw new Error('fromSeq must be a non-negative integer');
  }
  if (!Number.isSafeInteger(toSeq) || toSeq < fromSeq) {
    throw new Error('toSeq must be an integer >= fromSeq');
  }
  return events.filter((event) => event.seq >= fromSeq && event.seq <= toSeq);
}

/**
 * Transcript for the extraction prompt. Only the user's own words and the
 * assistant's text blocks are included: runtime-context user messages are not
 * user evidence, and tool output is both noisy and the likeliest place for a
 * secret to leak into a model call. Whether tool results belong in v1 remains
 * an open question in the module doc.
 */
export function buildExtractTranscript(
  sessionId: string,
  events: readonly ExtractLogEvent[],
): ExtractMessage[] {
  const messages: ExtractMessage[] = [];
  for (const event of events) {
    if (event.type === 'user/message') {
      if (!isUserAuthored(event.data)) {
        continue;
      }
      const text = readText(event.data);
      if (text !== null) {
        messages.push({
          seq: event.seq,
          role: 'user',
          text,
          sourceRef: sourceRefFor(sessionId, event.seq),
        });
      }
      continue;
    }
    if (event.type === 'assistant/message') {
      const text = readText(event.data);
      if (text !== null) {
        messages.push({
          seq: event.seq,
          role: 'assistant',
          text,
          sourceRef: sourceRefFor(sessionId, event.seq),
        });
      }
    }
  }
  return messages;
}

function readText(data: unknown): string | null {
  const text = readTextBlocks(data)
    .map((block) => block.trim())
    .filter((block) => block.length > 0)
    .join('\n')
    .trim();
  return text.length === 0 ? null : text;
}

function toExtractLogEvent(value: unknown): ExtractLogEvent | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.type !== 'string' || record.type === 'session') {
    return null;
  }
  const seq = record.seq;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    return null;
  }
  const time = record.time;
  const event: ExtractLogEvent = {
    seq,
    type: record.type,
    time: typeof time === 'number' && Number.isFinite(time) ? time : null,
    data: record.data,
  };
  return record.surfaceOp === undefined ? event : { ...event, surfaceOp: record.surfaceOp };
}
