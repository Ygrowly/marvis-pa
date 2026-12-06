import { isSafeSessionId } from './ids.js';
import { type ExtractScope, extractMemories } from './memory-extract.js';
import { type ExtractTrigger, lastEventSeq, readExtractSession } from './memory-extract-events.js';
import type { ExtractModel } from './memory-extract-model.js';
import type { ExtractRunRecord, SqliteExtractRunRepository } from './memory-extract-runs.js';
import type { SqliteMemoryRepository } from './memory-store.js';
import { SessionLogNotFoundError } from './session-history.js';
import type { SessionRepository } from './session-store.js';

const DEFAULT_CATCH_UP_LIMIT = 10;
const MAX_CATCH_UP_LIMIT = 100;
/** Scan more sessions than we extract so old unextracted logs are not starved. */
const CATCH_UP_SCAN_FACTOR = 5;
const MAX_CATCH_UP_SCAN = 200;

export interface MemoryExtractServiceDeps {
  readonly dshHome: string;
  readonly memory: SqliteMemoryRepository;
  readonly runs: SqliteExtractRunRepository;
  readonly model: ExtractModel;
  readonly sessions?: SessionRepository;
  readonly logger?: { warn(message: string): void };
}

export interface ExtractSessionOptions {
  readonly fromSeq?: number;
  readonly toSeq?: number;
  readonly scope?: ExtractScope;
}

export interface CatchUpOptions {
  readonly limit?: number;
}

export interface CatchUpResult {
  readonly scanned: number;
  readonly extracted: number;
  readonly skipped: number;
  readonly failed: number;
}

/** 'no_events' = nothing new; 'bad_bound' = stored run bound is not this session's. */
type ResumeWindow = 'no_events' | 'bad_bound' | { readonly fromSeq: number };

/** RPC / app seam: tests can run a fake without touching the model or logs. */
export interface MemoryExtractRunner {
  extractSession(
    sessionId: string,
    trigger: ExtractTrigger,
    options?: ExtractSessionOptions,
  ): Promise<ExtractRunRecord>;
  extractOnSessionEnd(sessionId: string): void;
}

/**
 * Trigger wiring for extraction. `extractMemories` owns one run; this service
 * turns a session id into its log events and decides where catch-up resumes.
 */
export class MemoryExtractService implements MemoryExtractRunner {
  /**
   * Serializes extraction per session inside this gateway process. Without
   * this, `session_end` (fire-and-forget) and catch-up/manual runs can read
   * the same resume window and both write candidates for the same events.
   */
  private readonly sessionLocks = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: MemoryExtractServiceDeps) {}

  async extractSession(
    sessionId: string,
    trigger: ExtractTrigger,
    options: ExtractSessionOptions = {},
  ): Promise<ExtractRunRecord> {
    if (!isSafeSessionId(sessionId)) {
      throw new Error('unsafe session id');
    }
    return this.withSessionLock(sessionId, () =>
      this.extractSessionUnlocked(sessionId, trigger, options),
    );
  }

  private async extractSessionUnlocked(
    sessionId: string,
    trigger: ExtractTrigger,
    options: ExtractSessionOptions,
  ): Promise<ExtractRunRecord> {
    const session = await readExtractSession(this.deps.dshHome, sessionId);
    return extractMemories(
      {
        memory: this.deps.memory,
        runs: this.deps.runs,
        model: this.deps.model,
        ...(this.deps.logger === undefined ? {} : { logger: this.deps.logger }),
      },
      {
        sessionId,
        events: session.events,
        trigger,
        ...(options.fromSeq === undefined ? {} : { fromSeq: options.fromSeq }),
        ...(options.toSeq === undefined ? {} : { toSeq: options.toSeq }),
        ...(options.scope === undefined ? {} : { scope: options.scope }),
      },
    );
  }

  private withSessionLock<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.sessionLocks.get(sessionId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    this.sessionLocks.set(sessionId, next);
    const cleanup = () => {
      if (this.sessionLocks.get(sessionId) === next) {
        this.sessionLocks.delete(sessionId);
      }
    };
    next.then(cleanup, cleanup);
    return next;
  }

  /**
   * Fire-and-forget: `session.archive` must not wait on a model call. Resume
   * after the last completed run, like catch-up, instead of re-sending the
   * whole log to the model.
   */
  extractOnSessionEnd(sessionId: string): void {
    void this.runSessionEnd(sessionId).catch((error) => {
      this.deps.logger?.warn(`session_end extraction failed: ${errorName(error)}`);
    });
  }

  private async runSessionEnd(sessionId: string): Promise<void> {
    if (!isSafeSessionId(sessionId)) {
      throw new Error('unsafe session id');
    }
    await this.withSessionLock(sessionId, () => this.runSessionEndUnlocked(sessionId));
  }

  private async runSessionEndUnlocked(sessionId: string): Promise<void> {
    let window: ResumeWindow;
    try {
      window = await this.resumeWindow(sessionId);
    } catch (error) {
      if (error instanceof SessionLogNotFoundError) {
        return;
      }
      throw error;
    }
    if (window === 'no_events') {
      return;
    }
    if (window === 'bad_bound') {
      this.deps.logger?.warn(`memory extract session_end: bad run bound for ${sessionId}`);
      return;
    }
    await this.extractSessionUnlocked(sessionId, 'session_end', { fromSeq: window.fromSeq });
  }

  /**
   * Startup catch-up. Reads each log once to find its tail, then resumes after
   * the newest completed run. Sessions with nothing new are not given a run
   * row, so repeated startups stay quiet.
   */
  async catchUp(options: CatchUpOptions = {}): Promise<CatchUpResult> {
    const sessions = this.deps.sessions;
    if (sessions === undefined) {
      return { scanned: 0, extracted: 0, skipped: 0, failed: 0 };
    }
    const limit = clampLimit(options.limit ?? DEFAULT_CATCH_UP_LIMIT);
    const candidates = await sessions.listSessions({
      limit: Math.min(limit * CATCH_UP_SCAN_FACTOR, MAX_CATCH_UP_SCAN),
    });

    let extracted = 0;
    let skipped = 0;
    let failed = 0;
    let scanned = 0;

    for (const session of candidates) {
      if (extracted >= limit) {
        break;
      }
      scanned += 1;
      const outcome = await this.catchUpSession(session.id);
      if (outcome === 'extracted') {
        extracted += 1;
      } else if (outcome === 'failed') {
        failed += 1;
      } else {
        skipped += 1;
      }
    }

    return { scanned, extracted, skipped, failed };
  }

  private catchUpSession(sessionId: string): Promise<'extracted' | 'skipped' | 'failed'> {
    if (!isSafeSessionId(sessionId)) {
      this.deps.logger?.warn('memory extract catch-up: unsafe session id');
      return Promise.resolve('failed');
    }
    return this.withSessionLock(sessionId, () => this.catchUpSessionUnlocked(sessionId));
  }

  private async catchUpSessionUnlocked(
    sessionId: string,
  ): Promise<'extracted' | 'skipped' | 'failed'> {
    try {
      const window = await this.resumeWindow(sessionId);
      if (window === 'no_events') {
        return 'skipped';
      }
      if (window === 'bad_bound') {
        this.deps.logger?.warn(`memory extract catch-up: bad run bound for ${sessionId}`);
        return 'failed';
      }
      const run = await this.extractSessionUnlocked(sessionId, 'catch_up', {
        fromSeq: window.fromSeq,
      });
      if (run.status === 'completed') {
        return 'extracted';
      }
      return run.status === 'failed' ? 'failed' : 'skipped';
    } catch (error) {
      if (error instanceof SessionLogNotFoundError) {
        // An index row without a log is not retryable by extraction.
        return 'skipped';
      }
      this.deps.logger?.warn(
        `memory extract catch-up failed for ${sessionId}: ${errorName(error)}`,
      );
      return 'failed';
    }
  }

  /** First seq not covered by the last completed run, or why there is none. */
  private async resumeWindow(sessionId: string): Promise<ResumeWindow> {
    const session = await readExtractSession(this.deps.dshHome, sessionId);
    const lastSeq = lastEventSeq(session.events);
    if (lastSeq === null) {
      return 'no_events';
    }
    const previous = await this.deps.runs.lastCompleted(sessionId);
    const coveredSeq = previous === null ? null : seqFromSourceRef(sessionId, previous.toEventId);
    if (previous !== null && coveredSeq === null) {
      return 'bad_bound';
    }
    const fromSeq = coveredSeq === null ? 0 : coveredSeq + 1;
    return lastSeq < fromSeq ? 'no_events' : { fromSeq };
  }
}

function seqFromSourceRef(sessionId: string, sourceRef: string): number | null {
  const prefix = `${sessionId}:`;
  if (!sourceRef.startsWith(prefix)) {
    return null;
  }
  const raw = sourceRef.slice(prefix.length);
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const seq = Number(raw);
  return Number.isSafeInteger(seq) ? seq : null;
}

function clampLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    return DEFAULT_CATCH_UP_LIMIT;
  }
  return Math.min(limit, MAX_CATCH_UP_LIMIT);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'Error';
}
