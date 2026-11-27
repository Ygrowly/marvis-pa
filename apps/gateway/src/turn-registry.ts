import type { ChatResult } from './harness.js';

/** Final state of one turn, sufficient to answer a reconnecting client. */
export interface TurnOutcome {
  readonly sessionId: string;
  readonly status: number;
  /** Non-stream response body; also the payload for a stream error/budget frame. */
  readonly body: Record<string, unknown>;
  /** Present when status is 200, so a stream reconnect can emit `done`. */
  readonly result?: ChatResult;
}

interface Entry {
  readonly sessionId: string;
  readonly createdAt: number;
  readonly outcome: Promise<TurnOutcome>;
  settledAt: number | null;
  resolve: (outcome: TurnOutcome) => void;
}

export interface TurnHandle {
  readonly sessionId: string;
  readonly outcome: Promise<TurnOutcome>;
  settle(outcome: TurnOutcome): void;
}

/**
 * In-memory idempotency window for one gateway process.
 *
 * The first request for a `clientMsgId` owns the turn; a retry with the same id
 * attaches to its outcome instead of starting a second run. Entries survive a
 * short settled window for late reconnects, then are pruned opportunistically.
 * A gateway restart loses the window: the CLI must not retry across restarts.
 */
export class TurnRegistry {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  get(clientMsgId: string): { sessionId: string; outcome: Promise<TurnOutcome> } | undefined {
    this.prune();
    const entry = this.entries.get(clientMsgId);
    if (entry === undefined) {
      return undefined;
    }
    return { sessionId: entry.sessionId, outcome: entry.outcome };
  }

  begin(clientMsgId: string, sessionId: string): TurnHandle {
    this.prune();
    let resolve!: (outcome: TurnOutcome) => void;
    const outcome = new Promise<TurnOutcome>((done) => {
      resolve = done;
    });
    const entry: Entry = {
      sessionId,
      createdAt: this.now(),
      outcome,
      settledAt: null,
      resolve: (value) => {
        if (entry.settledAt !== null) {
          return;
        }
        entry.settledAt = this.now();
        resolve(value);
      },
    };
    this.entries.set(clientMsgId, entry);
    return {
      sessionId,
      outcome,
      settle: (value) => entry.resolve(value),
    };
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [key, entry] of this.entries) {
      if (entry.settledAt !== null && entry.settledAt < cutoff) {
        this.entries.delete(key);
      }
    }
  }
}
