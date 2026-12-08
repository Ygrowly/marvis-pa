import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { MemoryInjectTraceRecord } from './events.js';

/** Receives one trace record per actual injection or surface replacement. */
export interface MemoryInjectTraceSink {
  write(sessionId: string, record: MemoryInjectTraceRecord): void;
}

export interface FileTraceSinkOptions {
  readonly dir: string;
  readonly now: () => number;
}

/**
 * One JSONL file per session under the trace directory.
 *
 * A separate file per session keeps lookup and rotation local; the directory
 * is a sibling of the directive directory so an operator finds both under the
 * dsh home. Trace payloads never carry memory text (ids, scores, counts only).
 *
 * The caller (the injector) owns failure containment: a throw here disables
 * just this trace line, never the injection.
 */
export function createFileTraceSink(options: FileTraceSinkOptions): MemoryInjectTraceSink {
  return {
    write(sessionId, record) {
      mkdirSync(options.dir, { recursive: true });
      const line = `${JSON.stringify({
        v: 1,
        at: new Date(options.now()).toISOString(),
        session_id: sessionId,
        ...record,
      })}\n`;
      appendFileSync(join(options.dir, `${safeFilename(sessionId)}.jsonl`), line, 'utf8');
    },
  };
}

/**
 * A session id is an opaque string from dsh; keep it path-safe without
 * collisions that matter for diagnostics (the record carries the raw id).
 */
function safeFilename(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/gu, '_');
  return safe.length === 0 ? '_session' : safe.slice(0, 200);
}
