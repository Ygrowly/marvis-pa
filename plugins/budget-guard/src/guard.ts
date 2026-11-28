import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-compaction';
import { lastAssistantStreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import {
  limitsFromDirective,
  nextMidnight,
  parseBudgetDirective,
  parseCancelDirective,
} from './directive.js';
import {
  type BudgetLimits,
  type BudgetStopReason,
  checkBudget,
  checkDailyTokens,
} from './policy.js';

const CANCEL_POLL_MS = 250;
const CANCEL_CLOCK_SKEW_MS = 5_000;

/** The subset of the `agent/pre-step` payload the guard needs. */
export interface PreStepPayload {
  readonly agent: Agent;
  readonly turn: number;
  readonly step: number;
  readonly signal: AbortSignal;
}

/** Everything the state machine touches outside its own data. */
export interface BudgetGuardDeps {
  readonly now: () => number;
  readonly readDirective: (sessionId: string) => unknown;
  /** Optional user-cancel reader; absent when the profile has no cancelDir. */
  readonly readCancel?: (sessionId: string) => unknown;
  /** Next request's prompt projection; 0 when no provider sample exists yet. */
  readonly projectedNextPromptTokens: (session: Session) => number;
  readonly getAgent: (session: Session) => Agent | undefined;
  readonly logger: { warn(message: string): void };
}

interface TurnState {
  readonly turn: number;
  readonly startedAt: number;
  readonly turnId: string | undefined;
  readonly limits: BudgetLimits;
  dailyUsedTokens: number;
  dailyResetAt: number;
  turnTokens: number;
  stopRequested: boolean;
  stopped: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  cancelTimer: ReturnType<typeof setInterval> | undefined;
}

/**
 * One plugin instance's per-turn budget state.
 *
 * `turn/start` reads the directive once; every `pre-step` in that turn shares
 * the same snapshot. Usage settles at `assistant/attempt` (failure, cancel
 * immediately), `assistant/message` (success, mark and stop at the next step),
 * and `compaction/summary` (cancel immediately).
 */
export class BudgetGuard {
  private readonly states = new WeakMap<Session, TurnState>();
  private readonly activeStates = new Set<TurnState>();

  constructor(private readonly deps: BudgetGuardDeps) {}

  onSessionEvent(session: Session, event: SessionEvent): void {
    switch (event.type) {
      case 'turn/start':
        this.startTurn(session, event.data.turn, event.time);
        break;
      case 'turn/end':
        this.endTurn(session, event.data.turn);
        break;
      case 'assistant/message':
        this.onAssistantMessage(session, event);
        break;
      case 'assistant/attempt':
        this.onAssistantAttempt(session, event);
        break;
      case 'compaction/summary':
        this.onCompactionSummary(session, event);
        break;
      default:
        break;
    }
  }

  async onPreStep(
    payload: PreStepPayload,
    next: () => Promise<PreStepDecision>,
  ): Promise<PreStepDecision> {
    if (payload.signal.aborted) {
      return next();
    }

    const session = payload.agent.session;
    const now = this.deps.now();
    const state = this.stateFor(session, payload.turn, now);

    if (state.stopped) {
      return { kind: 'reject' };
    }

    if (this.checkCancel(session, state, payload.agent, now)) {
      return { kind: 'reject' };
    }

    if (now >= state.dailyResetAt) {
      state.dailyUsedTokens = 0;
      state.dailyResetAt = nextMidnight(now);
    }

    if (state.stopRequested) {
      this.stop(session, state, 'budget:tokens', payload.agent);
      return { kind: 'reject' };
    }

    const stop = checkBudget(
      {
        step: payload.step,
        turnStartedAt: state.startedAt,
        now,
        dailyUsedTokens: state.dailyUsedTokens,
        turnTokens: state.turnTokens,
        projectedNextPromptTokens: this.deps.projectedNextPromptTokens(session),
      },
      state.limits,
    );

    if (stop !== null) {
      this.stop(session, state, stop.reason, payload.agent);
      return { kind: 'reject' };
    }

    return next();
  }

  onSessionDisposed(session: Session): void {
    this.endTurn(session);
  }

  dispose(): void {
    for (const state of this.activeStates) {
      this.clearTimer(state);
      this.clearCancelTimer(state);
    }
    this.activeStates.clear();
  }

  private stateFor(session: Session, turn: number, now: number): TurnState {
    const existing = this.states.get(session);
    return existing?.turn === turn ? existing : this.startTurn(session, turn, now);
  }

  private startTurn(
    session: Session,
    turn: number,
    startedAt: number,
    now = this.deps.now(),
  ): TurnState {
    const existing = this.states.get(session);
    if (existing !== undefined) {
      this.clearState(session, existing);
    }

    const directive = parseBudgetDirective(this.deps.readDirective(session.id), session.id, now);
    if (directive === null) {
      this.deps.logger.warn(`budget_directive_missing session=${session.id} turn=${turn}`);
    }

    const state: TurnState = {
      turn,
      startedAt,
      turnId: directive?.turnId,
      limits: limitsFromDirective(directive),
      dailyUsedTokens: directive?.dailyUsedTokens ?? 0,
      dailyResetAt: directive?.dailyResetAt ?? nextMidnight(now),
      turnTokens: 0,
      stopRequested: false,
      stopped: false,
      timer: undefined,
      cancelTimer: undefined,
    };

    state.timer = setTimeout(() => {
      if (this.states.get(session) !== state || state.stopped) {
        return;
      }
      this.stop(session, state, 'budget:time');
    }, state.limits.maxTurnMs);

    if (this.deps.readCancel !== undefined) {
      state.cancelTimer = setInterval(() => {
        if (this.states.get(session) !== state || state.stopped) {
          return;
        }
        this.checkCancel(session, state);
      }, CANCEL_POLL_MS);
      (state.cancelTimer as { unref?: () => void }).unref?.();
    }

    this.states.set(session, state);
    this.activeStates.add(state);
    return state;
  }

  private endTurn(session: Session, turn?: number): void {
    const state = this.states.get(session);
    if (state === undefined || (turn !== undefined && state.turn !== turn)) {
      return;
    }
    this.clearState(session, state);
  }

  private clearState(session: Session, state: TurnState): void {
    this.clearTimer(state);
    this.clearCancelTimer(state);
    this.states.delete(session);
    this.activeStates.delete(state);
  }

  private clearTimer(state: TurnState): void {
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
  }

  private clearCancelTimer(state: TurnState): void {
    if (state.cancelTimer !== undefined) {
      clearInterval(state.cancelTimer);
      state.cancelTimer = undefined;
    }
  }

  /** Apply a matching, unexpired cancel directive; returns true when stopped. */
  private checkCancel(
    session: Session,
    state: TurnState,
    agent = this.deps.getAgent(session),
    now = this.deps.now(),
  ): boolean {
    if (state.stopped || this.deps.readCancel === undefined) {
      return state.stopped;
    }
    const cancel = parseCancelDirective(this.deps.readCancel(session.id), session.id, now);
    if (cancel === null) {
      return false;
    }

    if (state.turnId !== undefined) {
      if (cancel.turnId !== state.turnId) {
        return false;
      }
    } else if (cancel.issuedAt < state.startedAt - CANCEL_CLOCK_SKEW_MS) {
      // No gateway turn id (old directive): only accept a request issued around
      // this turn, never a stale file from an earlier one.
      return false;
    }

    this.stop(session, state, 'user', agent);
    return true;
  }

  private onAssistantMessage(session: Session, event: SessionEvent<'assistant/message'>): void {
    const state = this.states.get(session);
    if (state === undefined || state.turn !== event.data.turn) {
      return;
    }
    if (event.data.usage === undefined) {
      this.warnUsageMissing(session, event.type);
      return;
    }
    // A successful response is already billed and may be user-visible: let the
    // step finish, and stop at the next pre-step.
    this.addTokens(session, state, billedTokens(event.data.usage), false);
  }

  private onAssistantAttempt(session: Session, event: SessionEvent<'assistant/attempt'>): void {
    const state = this.states.get(session);
    if (state === undefined || state.turn !== event.data.turn) {
      return;
    }
    const chunk = lastAssistantStreamChunk(event.data.stream, 'usage');
    if (chunk === undefined) {
      this.warnUsageMissing(session, event.type);
      return;
    }
    // A failed attempt has no user-visible content and the retry runs in the
    // same step, so waiting for the next pre-step would be too late.
    this.addTokens(session, state, billedTokens(chunk.usage), true);
  }

  private onCompactionSummary(session: Session, event: SessionEvent<'compaction/summary'>): void {
    const state = this.states.get(session);
    if (state === undefined) {
      return;
    }
    if (event.data.usage === undefined) {
      this.warnUsageMissing(session, event.type);
      return;
    }
    // Compaction has no user-visible response to protect.
    this.addTokens(session, state, billedTokens(event.data.usage), true);
  }

  private addTokens(
    session: Session,
    state: TurnState,
    tokens: number,
    stopImmediately: boolean,
  ): void {
    if (state.stopped) {
      return;
    }
    if (!Number.isSafeInteger(tokens) || tokens < 0) {
      this.deps.logger.warn(`budget_usage_invalid session=${session.id} tokens=${tokens}`);
      return;
    }

    state.turnTokens += tokens;
    const stop = checkDailyTokens(
      {
        dailyUsedTokens: state.dailyUsedTokens,
        turnTokens: state.turnTokens,
      },
      state.limits.dailyLimitTokens,
    );
    if (stop === null) {
      return;
    }

    if (stopImmediately) {
      this.stop(session, state, stop.reason);
    } else {
      state.stopRequested = true;
    }
  }

  private stop(
    session: Session,
    state: TurnState,
    reason: BudgetStopReason | 'user',
    agent = this.deps.getAgent(session),
  ): void {
    if (state.stopped) {
      return;
    }
    state.stopped = true;
    this.clearTimer(state);
    this.clearCancelTimer(state);

    if (agent === undefined) {
      this.deps.logger.warn(`budget_agent_missing session=${session.id} reason=${reason}`);
      return;
    }
    if (reason === 'user') {
      agent.cancel({ kind: 'user' });
    } else {
      agent.cancel({ kind: 'hook', reason });
    }
  }

  private warnUsageMissing(session: Session, eventType: string): void {
    this.deps.logger.warn(`budget_usage_missing session=${session.id} event=${eventType}`);
  }
}

/** Billed tokens for one attempt; cache buckets are disjoint from uncached input. */
function billedTokens(usage: TokenUsage): number {
  return (
    usage.totalTokens ??
    usage.inputTokens +
      usage.outputTokens +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0)
  );
}
