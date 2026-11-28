import type { HarnessNotification, RunResult } from '@deepseek-ai/dsh-sdk-client';
import {
  type BudgetDirective,
  type BudgetPrepareResult,
  budgetStop,
  type ChatBudget,
  type SessionEventLike,
} from './budget.js';
import type { ChatResult, ChatSession } from './harness.js';
import { extractFailure } from './harness.js';
import type { TurnEventIndexer } from './session-index.js';
import type { TurnOutcome } from './turn-registry.js';
import type { BudgetKind } from './warnings.js';

export interface TurnExecution {
  readonly outcome: TurnOutcome;
  /** Full SDK result when `run()` settled, including terminal events. */
  readonly result?: RunResult;
}

/**
 * Run one turn and map it to the response shape shared by owners and reconnects.
 * A failed harness call is an outcome, not an exception: both the M0 routes and
 * the background runner must publish the same body.
 */
export async function executeTurn(
  session: ChatSession,
  text: string,
  prepared: BudgetPrepareResult,
  budget: ChatBudget,
  onNotification?: (notification: HarnessNotification) => void,
  onTurnEvents?: TurnEventIndexer,
): Promise<TurnExecution> {
  try {
    const result = await session.run(
      text,
      onNotification === undefined ? undefined : { onNotification },
    );
    if (onTurnEvents !== undefined) {
      try {
        await onTurnEvents(session.id, result.events);
      } catch (error) {
        // The session index is a projection; a write failure must not fail the turn.
        console.warn(`session index update failed for ${session.id}: ${errorMessage(error)}`);
      }
    }
    const turnTokens = budget.record(session.id, result.events);
    const failure = result.notifications
      .map((notification) => extractFailure(notification))
      .find((message): message is string => message !== null);

    const stop = budgetStop(result.events);
    if (stop) {
      return {
        outcome: {
          sessionId: session.id,
          status: 429,
          body: budgetError(stop, prepared.directive, result.events, turnTokens, failure),
        },
        result,
      };
    }
    if (failure || result.finishReason === 'error') {
      return {
        outcome: {
          sessionId: session.id,
          status: 502,
          body: { error: 'harness_error', message: failure ?? 'model turn failed' },
        },
        result,
      };
    }

    const chat = toChatResult(result);
    return {
      outcome: { sessionId: session.id, status: 200, body: { ...chat }, result: chat },
      result,
    };
  } catch (error) {
    return {
      outcome: {
        sessionId: session.id,
        status: 502,
        body: { error: 'harness_error', message: errorMessage(error) },
      },
    };
  }
}

export function internalError(sessionId: string): TurnOutcome {
  return {
    sessionId,
    status: 502,
    body: { error: 'harness_error', message: 'turn ended without a result' },
  };
}

function budgetError(
  stop: { readonly budget: BudgetKind },
  directive: BudgetDirective,
  events: readonly SessionEventLike[],
  turnTokens: number,
  failure: string | null = null,
) {
  return {
    error: 'budget_exceeded',
    budget: stop.budget,
    used: stopUsed(stop.budget, directive, events, turnTokens),
    limit: stopLimit(stop.budget, directive),
    ...(stop.budget === 'tokens' ? { resetsAt: directive.dailyResetAt } : {}),
    hint: budgetHint(stop.budget),
    ...(failure === null ? {} : { detail: failure }),
  };
}

function stopUsed(
  kind: BudgetKind,
  directive: BudgetDirective,
  events: readonly SessionEventLike[],
  turnTokens: number,
): number {
  switch (kind) {
    case 'steps':
      return countSteps(events);
    case 'time':
      return turnDurationMs(events);
    case 'tokens':
      return directive.dailyUsedTokens + turnTokens;
  }
}

function stopLimit(kind: BudgetKind, directive: BudgetDirective): number {
  switch (kind) {
    case 'steps':
      return directive.maxSteps;
    case 'time':
      return directive.maxTurnMs;
    case 'tokens':
      return directive.dailyLimitTokens;
  }
}

function countSteps(events: readonly SessionEventLike[]): number {
  let steps = 0;
  for (const event of events) {
    if (event.type === 'step/start') {
      steps += 1;
    }
  }
  return steps;
}

function turnDurationMs(events: readonly SessionEventLike[]): number {
  let start: number | undefined;
  let end: number | undefined;
  for (const event of events) {
    if (typeof event.time !== 'number') {
      continue;
    }
    if (event.type === 'turn/start') {
      start = event.time;
    } else if (event.type === 'turn/end') {
      end = event.time;
    }
  }
  return start !== undefined && end !== undefined ? Math.max(0, end - start) : 0;
}

function budgetHint(budget: BudgetKind): string {
  switch (budget) {
    case 'steps':
      return 'Turn step budget reached; start a new turn to continue.';
    case 'time':
      return 'Turn time budget reached; start a new turn to continue.';
    case 'tokens':
      return 'Daily token budget reached; it resets at local midnight.';
  }
}

function toChatResult(result: {
  sessionId: string;
  finalResponse: string;
  finishReason: string | null;
}): ChatResult {
  return {
    sessionId: result.sessionId,
    finalResponse: result.finalResponse,
    finishReason: result.finishReason,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
