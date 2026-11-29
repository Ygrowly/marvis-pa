import { randomUUID } from 'node:crypto';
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
  readonly turnId: string;
  readonly sessionId: string;
  readonly clientMsgId?: string;
  readonly createdAt: number;
  readonly outcome: Promise<TurnOutcome>;
  settledAt: number | null;
  cancelRequested: boolean;
  started: boolean;
  resolve: (outcome: TurnOutcome) => void;
}

export interface TurnEntry {
  readonly turnId: string;
  readonly sessionId: string;
  readonly clientMsgId?: string;
  readonly outcome: Promise<TurnOutcome>;
  readonly settled: boolean;
  readonly cancelRequested: boolean;
  /** True once the turn owns the gate and may have reached the model. */
  readonly started: boolean;
  /** Record a user-cancel request; false when the turn already settled. */
  requestCancel(): boolean;
  /** Mark the queued turn as having acquired the gate. */
  markStarted(): void;
  settle(outcome: TurnOutcome): void;
}

/**
 * In-memory turn index for one gateway process.
 *
 * It serves two jobs: the `clientMsgId` idempotency window (a retry attaches to
 * the original turn) and the `turnId` lookup used by `chat.cancel`. Settled
 * entries survive a short window for late reconnects, then are pruned. A
 * gateway restart loses both indexes; dsh history is unaffected.
 */
export class TurnRegistry {
  private readonly byClientMsgId = new Map<string, Entry>();
  private readonly byTurnId = new Map<string, Entry>();

  constructor(
    private readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  get(clientMsgId: string): TurnEntry | undefined {
    this.prune();
    const entry = this.byClientMsgId.get(clientMsgId);
    return entry === undefined ? undefined : toHandle(entry);
  }

  getByTurnId(turnId: string): TurnEntry | undefined {
    this.prune();
    const entry = this.byTurnId.get(turnId);
    return entry === undefined ? undefined : toHandle(entry);
  }

  /** Turn id still open (queued or running) for a session, if any. */
  activeForSession(sessionId: string): string | null {
    this.prune();
    for (const [turnId, entry] of this.byTurnId) {
      if (entry.sessionId === sessionId && entry.settledAt === null) {
        return turnId;
      }
    }
    return null;
  }

  start(sessionId: string, clientMsgId?: string): TurnEntry {
    this.prune();
    const existing = clientMsgId === undefined ? undefined : this.byClientMsgId.get(clientMsgId);
    if (existing !== undefined) {
      return toHandle(existing);
    }

    let resolve!: (outcome: TurnOutcome) => void;
    const outcome = new Promise<TurnOutcome>((done) => {
      resolve = done;
    });
    const entry: Entry = {
      turnId: `turn-${randomUUID()}`,
      sessionId,
      ...(clientMsgId === undefined ? {} : { clientMsgId }),
      createdAt: this.now(),
      outcome,
      settledAt: null,
      cancelRequested: false,
      started: false,
      resolve: (value) => {
        if (entry.settledAt !== null) {
          return;
        }
        entry.settledAt = this.now();
        resolve(value);
      },
    };

    this.byTurnId.set(entry.turnId, entry);
    if (clientMsgId !== undefined) {
      this.byClientMsgId.set(clientMsgId, entry);
    }
    return toHandle(entry);
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [turnId, entry] of this.byTurnId) {
      if (entry.settledAt !== null && entry.settledAt < cutoff) {
        this.byTurnId.delete(turnId);
        if (entry.clientMsgId !== undefined) {
          this.byClientMsgId.delete(entry.clientMsgId);
        }
      }
    }
  }
}

function toHandle(entry: Entry): TurnEntry {
  return {
    turnId: entry.turnId,
    sessionId: entry.sessionId,
    ...(entry.clientMsgId === undefined ? {} : { clientMsgId: entry.clientMsgId }),
    outcome: entry.outcome,
    get settled() {
      return entry.settledAt !== null;
    },
    get cancelRequested() {
      return entry.cancelRequested;
    },
    get started() {
      return entry.started;
    },
    requestCancel: () => {
      if (entry.settledAt !== null) {
        return false;
      }
      entry.cancelRequested = true;
      return true;
    },
    markStarted: () => {
      entry.started = true;
    },
    settle: (value) => entry.resolve(value),
  };
}
