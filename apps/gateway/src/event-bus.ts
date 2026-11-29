import { randomUUID } from 'node:crypto';

/** One SSE frame kept for reconnect replay. `id` is unique within a gateway process. */
export interface StreamFrame {
  readonly id: string;
  readonly event: string;
  readonly data: unknown;
}

export interface BusSubscription {
  /** Frames after `Last-Event-ID`, oldest first. Empty when missed or not requested. */
  readonly replay: readonly StreamFrame[];
  /** The supplied id was not in the ring; the client must reload history. */
  readonly missed: boolean;
  unsubscribe(): void;
}

export interface SubscribeOptions {
  /**
   * Replay the whole ring when no `Last-Event-ID` is supplied. Used by clients
   * that call `chat.send` before they know the session id and connect after.
   */
  readonly replayAll?: boolean;
}

/**
 * Per-session in-memory fan-out for `/api/v1/events`.
 *
 * The ring only covers short reconnects. It is not a second event log: the
 * authoritative history remains the dsh JSONL, and an id evicted from the ring
 * (or lost on restart) yields `resync` instead of an invented gap filler.
 */
export class SessionEventBus {
  private readonly buffers = new Map<string, StreamFrame[]>();
  private readonly listeners = new Map<string, Set<(frame: StreamFrame) => void>>();
  private readonly counters = new Map<string, number>();

  constructor(
    private readonly maxFrames = 500,
    private readonly epoch: string = randomUUID().slice(0, 8),
  ) {
    if (!Number.isSafeInteger(maxFrames) || maxFrames < 1) {
      throw new Error('event bus: maxFrames must be a positive integer');
    }
    if (epoch.length === 0) {
      throw new Error('event bus: epoch must be a non-empty string');
    }
  }

  /**
   * Publish a gateway-derived frame; ids use a process epoch plus a counter, so
   * an id from a previous gateway process can never match a fresh frame.
   */
  publish(sessionId: string, event: string, data: unknown): StreamFrame {
    const next = (this.counters.get(sessionId) ?? 0) + 1;
    this.counters.set(sessionId, next);
    return this.append({ id: `g:${sessionId}:${this.epoch}:${next}`, event, data }, sessionId);
  }

  /** Publish a frame derived from a dsh session event; ids use the dsh sequence. */
  publishSessionEvent(sessionId: string, seq: number, event: string, data: unknown): StreamFrame {
    return this.append({ id: `d:${sessionId}:${seq}`, event, data }, sessionId);
  }

  subscribe(
    sessionId: string,
    lastEventId: string | undefined,
    listener: (frame: StreamFrame) => void,
    options: SubscribeOptions = {},
  ): BusSubscription {
    let replay: StreamFrame[] = [];
    let missed = false;

    if (lastEventId !== undefined) {
      const buffer = this.buffers.get(sessionId) ?? [];
      const index = buffer.findIndex((frame) => frame.id === lastEventId);
      if (index === -1) {
        missed = true;
      } else {
        replay = buffer.slice(index + 1);
      }
    } else if (options.replayAll === true) {
      replay = [...(this.buffers.get(sessionId) ?? [])];
    }

    let set = this.listeners.get(sessionId);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);

    return {
      replay,
      missed,
      unsubscribe: () => {
        const current = this.listeners.get(sessionId);
        if (current === undefined) {
          return;
        }
        current.delete(listener);
        if (current.size === 0) {
          this.listeners.delete(sessionId);
        }
      },
    };
  }

  private append(frame: StreamFrame, sessionId: string): StreamFrame {
    let buffer = this.buffers.get(sessionId);
    if (buffer === undefined) {
      buffer = [];
      this.buffers.set(sessionId, buffer);
    }
    buffer.push(frame);
    if (buffer.length > this.maxFrames) {
      buffer.splice(0, buffer.length - this.maxFrames);
    }

    for (const listener of this.listeners.get(sessionId) ?? []) {
      listener(frame);
    }
    return frame;
  }
}
