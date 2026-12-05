import { BudgetExtraError, type ChatBudget, type ExtraBudget, resolveLimits } from './budget.js';
import { removeCancelDirective, writeCancelDirective } from './cancel.js';
import { mapSessionEvent, userCancelled } from './chat-events.js';
import type { SessionEventBus } from './event-bus.js';
import type { ChatHarness, ChatSession } from './harness.js';
import { isSafeClientMsgId, isSafeSessionId } from './ids.js';
import {
  DEFAULT_PROFILE,
  type InjectedMemoryBlock,
  type MemoryInjectRunner,
} from './memory-inject.js';
import {
  buildMemoryInjectDirective,
  removeMemoryInjectDirective,
  writeMemoryInjectDirective,
} from './memory-inject-directive.js';
import type { RunGate } from './run-gate.js';
import type { TurnEventIndexer } from './session-index.js';
import { executeTurn, internalError } from './turn-executor.js';
import { type TurnEntry, type TurnOutcome, TurnRegistry } from './turn-registry.js';
import { TurnWarnings } from './warnings.js';

export interface ChatSendInput {
  readonly text: string;
  readonly sessionId?: string;
  readonly clientMsgId?: string;
  readonly extraBudget?: ExtraBudget;
}

export interface ChatSendResult {
  readonly turnId: string;
  readonly sessionId: string;
  /** True when this reply attaches to an existing `clientMsgId` turn. */
  readonly replayed?: true;
}

export interface ChatCancelResult {
  readonly cancelled: boolean;
  readonly reason?: string;
}

/** The RPC-facing chat boundary; implemented by {@link TurnRunner}. */
export interface ChatService {
  send(input: ChatSendInput): Promise<ChatSendResult>;
  cancel(turnId: string): ChatCancelResult;
}

export class SessionBusyError extends Error {
  constructor(readonly sessionId: string) {
    super(`session ${sessionId} is busy`);
    this.name = 'SessionBusyError';
  }
}

export class ClientMsgInUseError extends Error {
  constructor(readonly clientMsgId: string) {
    super(`client_msg_id ${clientMsgId} belongs to another session`);
    this.name = 'ClientMsgInUseError';
  }
}

export class TurnNotFoundError extends Error {
  constructor(readonly turnId: string) {
    super(`turn ${turnId} not found`);
    this.name = 'TurnNotFoundError';
  }
}

export class SessionNotFoundError extends Error {
  constructor(readonly sessionId: string) {
    super(`session ${sessionId} not found`);
    this.name = 'SessionNotFoundError';
  }
}

export class CancelUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CancelUnavailableError';
  }
}

export interface TurnRunnerOptions {
  readonly harness: ChatHarness;
  readonly budget: ChatBudget;
  readonly gate: RunGate;
  readonly events: SessionEventBus;
  readonly cancelDir: string;
  /** Computes the per-turn memory block; omitted disables injection. */
  readonly inject?: MemoryInjectRunner;
  /** Handoff directory for `@marvis/memory-inject`; required when `inject` is set. */
  readonly injectDir?: string;
  /** Reads old injected blocks from this session's log; omitted means no rewrites. */
  readonly readInjectedBlocks?: (sessionId: string) => Promise<readonly InjectedMemoryBlock[]>;
  /** Index-backed existence check for an explicit `session_id`; omitted means skip. */
  readonly sessionExists?: (sessionId: string) => Promise<boolean>;
  readonly turns?: TurnRegistry;
  readonly onTurnEvents?: TurnEventIndexer;
  readonly now?: () => number;
  readonly logger?: { warn(message: string): void; error?(message: string): void };
}

/**
 * Hosts turns outside the HTTP request that started them.
 *
 * `chat.send` only validates, registers idempotency, and returns a `turn_id`.
 * The run then acquires the shared budget gate, consumes the budget directive,
 * forwards derived session events to the bus, and publishes exactly one
 * terminal `turn.end` frame.
 */
export class TurnRunner implements ChatService {
  private readonly turns: TurnRegistry;
  private readonly now: () => number;
  private readonly logger: TurnRunnerOptions['logger'];

  constructor(private readonly options: TurnRunnerOptions) {
    this.turns = options.turns ?? new TurnRegistry();
    this.now = options.now ?? Date.now;
    this.logger = options.logger;
  }

  async send(input: ChatSendInput): Promise<ChatSendResult> {
    if (input.sessionId !== undefined && !isSafeSessionId(input.sessionId)) {
      throw new TypeError('unsafe session id');
    }
    if (input.clientMsgId !== undefined && !isSafeClientMsgId(input.clientMsgId)) {
      throw new TypeError('unsafe client_msg_id');
    }

    if (input.clientMsgId !== undefined) {
      const existing = this.turns.get(input.clientMsgId);
      if (existing !== undefined) {
        if (input.sessionId !== undefined && input.sessionId !== existing.sessionId) {
          throw new ClientMsgInUseError(input.clientMsgId);
        }
        return {
          turnId: existing.turnId,
          sessionId: existing.sessionId,
          replayed: true,
        };
      }
    }

    // Validate the hard cap before returning a turn id: a retry cannot fix an
    // over-cap request once the client has been told the turn was accepted.
    resolveLimits(input.extraBudget);

    if (input.sessionId !== undefined) {
      // Busy first: a session created by an in-flight turn is not indexed yet,
      // and the caller should see 4090 rather than a misleading 4004.
      if (this.options.gate.isBusy(input.sessionId)) {
        throw new SessionBusyError(input.sessionId);
      }
      if (
        this.options.sessionExists !== undefined &&
        !(await this.options.sessionExists(input.sessionId))
      ) {
        throw new SessionNotFoundError(input.sessionId);
      }
    }

    const session = this.options.harness.session(input.sessionId);
    if (this.options.gate.isBusy(session.id)) {
      throw new SessionBusyError(session.id);
    }

    const entry = this.turns.start(session.id, input.clientMsgId);
    void this.run(entry, session, input.text, input.extraBudget).catch((error: unknown) => {
      // run() normally settles inside its own finally; this is the last-resort
      // guard against an unhandled rejection.
      const message = errorMessage(error);
      this.logger?.error?.(`turn_runner_failed turn=${entry.turnId} error=${message}`);
      this.publishError(entry, 'turn_failed', message);
      this.publishTurnEnd(entry, 'error', { message });
      entry.settle(internalError(session.id));
    });

    return { turnId: entry.turnId, sessionId: session.id };
  }

  cancel(turnId: string): ChatCancelResult {
    const entry = this.turns.getByTurnId(turnId);
    if (entry === undefined) {
      throw new TurnNotFoundError(turnId);
    }
    if (!entry.requestCancel()) {
      return { cancelled: false, reason: 'finished' };
    }

    if (!entry.started) {
      // Still queued behind the global gate: settle now so the client gets its
      // terminal frame without waiting for the running turn. The gate slot is
      // released when this entry reaches the head (global serialization).
      entry.settle(this.cancelledOutcome(entry.sessionId));
      this.publishTurnEnd(entry, 'cancelled', {});
      return { cancelled: true };
    }

    try {
      writeCancelDirective(this.options.cancelDir, {
        sessionId: entry.sessionId,
        turnId,
        now: this.now(),
      });
    } catch (error) {
      throw new CancelUnavailableError(`cancel directive write failed: ${errorMessage(error)}`);
    }
    return { cancelled: true };
  }

  private async run(
    entry: TurnEntry,
    session: ChatSession,
    text: string,
    extraBudget: ExtraBudget | undefined,
  ): Promise<void> {
    const { gate, budget, events } = this.options;
    const entered = gate.enter(session.id);
    if (entered === null) {
      this.publishError(entry, 'session_busy', `session ${session.id} is busy`);
      this.publishTurnEnd(entry, 'error', { message: 'session busy' });
      entry.settle({ sessionId: session.id, status: 409, body: { error: 'session_busy' } });
      return;
    }

    let release: (() => void) | null = null;
    let warnings: TurnWarnings | null = null;
    let outcome: TurnOutcome | null = null;

    try {
      release = await entered;
      entry.markStarted();

      // A queued cancel settled the entry and published its own turn.end.
      if (entry.settled) {
        return;
      }

      if (entry.cancelRequested) {
        outcome = this.cancelledOutcome(session.id);
        this.publishTurnEnd(entry, 'cancelled', {});
        return;
      }

      this.removeCancel(session.id);

      let prepared: ReturnType<ChatBudget['prepare']>;
      try {
        prepared = budget.prepare(session.id, extraBudget, entry.turnId);
      } catch (error) {
        const code =
          error instanceof BudgetExtraError
            ? 'budget_extra_exceeds_hard_cap'
            : 'budget_unavailable';
        const message = errorMessage(error);
        outcome = {
          sessionId: session.id,
          status: error instanceof BudgetExtraError ? 400 : 500,
          body: { error: code, message },
        };
        this.publishError(entry, code, message);
        this.publishTurnEnd(entry, 'error', { message, code });
        return;
      }

      if (entry.cancelRequested) {
        outcome = this.cancelledOutcome(session.id);
        this.publishTurnEnd(entry, 'cancelled', {});
        return;
      }

      if (prepared.warning !== null) {
        events.publish(session.id, 'budget.warning', {
          ...prepared.warning,
          turn_id: entry.turnId,
        });
      }

      warnings = new TurnWarnings(
        { maxSteps: prepared.directive.maxSteps, maxTurnMs: prepared.directive.maxTurnMs },
        (warning) =>
          events.publish(session.id, 'budget.warning', { ...warning, turn_id: entry.turnId }),
        this.now,
      );
      warnings.start();

      // Injection is prepared for this turn only; the plugin consumes the
      // directive at the first pre-step. A failure here must not fail the turn.
      await this.prepareMemoryInjection(session.id, entry.turnId, text);

      const execution = await executeTurn(
        session,
        text,
        prepared,
        budget,
        (notification) => {
          if (notification.method !== 'session.event') {
            return;
          }
          if (notification.params.sessionId !== session.id) {
            return;
          }
          const event = notification.params.event as {
            readonly type?: unknown;
            readonly seq?: unknown;
            readonly data?: unknown;
          };
          warnings?.onEvent(event);
          if (typeof event.type !== 'string') {
            return;
          }
          const mapped = mapSessionEvent(entry.turnId, session.id, {
            type: event.type,
            ...(typeof event.seq === 'number' ? { seq: event.seq } : {}),
            ...(typeof event.data === 'object' && event.data !== null ? { data: event.data } : {}),
          });
          if (mapped === null) {
            return;
          }
          if (typeof event.seq === 'number') {
            events.publishSessionEvent(session.id, event.seq, mapped.event, mapped.data);
          } else {
            events.publish(session.id, mapped.event, mapped.data);
          }
        },
        this.options.onTurnEvents,
      );

      outcome = execution.outcome;
      this.publishOutcome(entry, execution);
    } catch (error) {
      const message = errorMessage(error);
      outcome = { sessionId: session.id, status: 500, body: { error: 'turn_failed', message } };
      this.publishError(entry, 'turn_failed', message);
      this.publishTurnEnd(entry, 'error', { message, code: 'turn_failed' });
    } finally {
      warnings?.dispose();
      budget.clear(session.id);
      this.removeCancel(session.id);
      this.removeInjectDirective(session.id);
      entry.settle(outcome ?? internalError(session.id));
      release?.();
    }
  }

  /**
   * Build and hand off this turn's memory block. The plugin may already be
   * waiting at the first pre-step once `run()` starts, so the directive is
   * written before `executeTurn` is called.
   */
  private async prepareMemoryInjection(
    sessionId: string,
    turnId: string,
    text: string,
  ): Promise<void> {
    const { inject, injectDir, readInjectedBlocks } = this.options;
    if (inject === undefined || injectDir === undefined) {
      return;
    }
    let previousBlocks: readonly InjectedMemoryBlock[] = [];
    if (readInjectedBlocks !== undefined) {
      try {
        previousBlocks = await readInjectedBlocks(sessionId);
      } catch {
        // A missing/unreadable history only disables old-block updates; the
        // new block is still worth injecting.
        this.logger?.warn(`memory_inject_history_failed session=${sessionId} turn=${turnId}`);
      }
    }
    try {
      const result = await inject.inject({ sessionId, turnId, query: text, previousBlocks });
      const directive = buildMemoryInjectDirective({
        sessionId,
        turnId,
        now: this.now(),
        result,
      });
      writeMemoryInjectDirective(injectDir, directive);
    } catch {
      // Injection is best-effort; the log line carries no memory content.
      this.logger?.warn(`memory_inject_prepare_failed session=${sessionId} turn=${turnId}`);
      // Overwrite any directive left by an earlier crashed turn: an empty block
      // must never be replaced by a stale one.
      try {
        writeMemoryInjectDirective(
          injectDir,
          buildMemoryInjectDirective({
            sessionId,
            turnId,
            now: this.now(),
            result: {
              block: '',
              memoryIds: [],
              scores: [],
              tokens: 0,
              profile: DEFAULT_PROFILE,
              scenario: 'chat',
              result: 'prepare_failed',
              replacements: [],
            },
          }),
        );
      } catch {
        // A failed cleanup is covered by the directive TTL and the next turn.
      }
    }
  }

  private removeInjectDirective(sessionId: string): void {
    if (this.options.injectDir === undefined) {
      return;
    }
    try {
      removeMemoryInjectDirective(this.options.injectDir, sessionId);
    } catch (error) {
      this.logger?.warn(
        `memory_inject_directive_clear_failed session=${sessionId} error=${errorMessage(error)}`,
      );
    }
  }

  private publishOutcome(
    entry: TurnEntry,
    execution: Awaited<ReturnType<typeof executeTurn>>,
  ): void {
    const { outcome, result } = execution;
    if (outcome.status === 429) {
      this.options.events.publish(entry.sessionId, 'budget.exceeded', {
        ...outcome.body,
        turn_id: entry.turnId,
      });
      this.publishTurnEnd(entry, 'budget', {
        budget: outcome.body.budget,
        finish_reason: result?.finishReason ?? null,
      });
      return;
    }
    if (outcome.status !== 200) {
      this.publishError(
        entry,
        typeof outcome.body.error === 'string' ? outcome.body.error : 'turn_failed',
        typeof outcome.body.message === 'string' ? outcome.body.message : 'turn failed',
      );
      this.publishTurnEnd(entry, 'error', {
        message: outcome.body.message,
        code: outcome.body.error,
        finish_reason: result?.finishReason ?? null,
      });
      return;
    }

    if (result !== undefined && userCancelled(result.events)) {
      this.publishTurnEnd(entry, 'cancelled', { finish_reason: result.finishReason });
      return;
    }

    const finishReason = result?.finishReason ?? null;
    if (finishReason === 'blocked' || finishReason === 'aborted') {
      const code = finishReason === 'blocked' ? 'blocked' : 'turn_aborted';
      const message = finishReason === 'blocked' ? 'turn blocked' : 'turn aborted';
      this.publishError(entry, code, message);
      this.publishTurnEnd(entry, 'error', { message, code, finish_reason: finishReason });
      return;
    }

    this.publishTurnEnd(entry, 'ok', { finish_reason: finishReason });
  }

  private publishTurnEnd(
    entry: TurnEntry,
    status: 'ok' | 'cancelled' | 'budget' | 'error',
    extra: Record<string, unknown>,
  ): void {
    this.options.events.publish(entry.sessionId, 'turn.end', {
      turn_id: entry.turnId,
      session_id: entry.sessionId,
      status,
      ...extra,
    });
  }

  private publishError(entry: TurnEntry, code: string, message: string): void {
    this.options.events.publish(entry.sessionId, 'error', {
      code,
      message,
      turn_id: entry.turnId,
    });
  }

  private cancelledOutcome(sessionId: string): TurnOutcome {
    return { sessionId, status: 200, body: { session_id: sessionId, cancelled: true } };
  }

  private removeCancel(sessionId: string): void {
    try {
      removeCancelDirective(this.options.cancelDir, sessionId);
    } catch (error) {
      this.logger?.warn(
        `cancel_directive_clear_failed session=${sessionId} error=${errorMessage(error)}`,
      );
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
