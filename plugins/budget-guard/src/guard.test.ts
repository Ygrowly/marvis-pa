import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent';
import type { TokenUsage } from '@deepseek-ai/dsh-llm';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { type BudgetDirective, DIRECTIVE_VERSION, nextMidnight } from './directive.js';
import { BudgetGuard, type BudgetGuardDeps } from './guard.js';

const SESSION_ID = 'session-1';

describe('BudgetGuard', () => {
  let session: Session;
  let cancel: ReturnType<typeof vi.fn>;
  let agent: Agent;
  let warnings: string[];
  let readDirective: Mock<(sessionId: string) => unknown>;
  let projected: number;
  let next: Mock<() => Promise<PreStepDecision>>;
  let guard: BudgetGuard;
  let now: number;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 26, 12, 0, 0, 0));
    now = Date.now();

    session = { id: SESSION_ID } as unknown as Session;
    cancel = vi.fn();
    agent = { session, cancel } as unknown as Agent;
    warnings = [];
    readDirective = vi.fn((_sessionId: string) => makeDirective());
    projected = 0;
    next = vi.fn(async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [] }));

    const deps: BudgetGuardDeps = {
      now: () => Date.now(),
      readDirective,
      projectedNextPromptTokens: () => projected,
      getAgent: () => agent,
      logger: { warn: (message) => warnings.push(message) },
    };
    guard = new BudgetGuard(deps);
  });

  afterEach(() => {
    guard.dispose();
    vi.useRealTimers();
  });

  function makeDirective(overrides: Partial<BudgetDirective> = {}): BudgetDirective {
    return {
      version: DIRECTIVE_VERSION,
      sessionId: SESSION_ID,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      maxSteps: 8,
      maxTurnMs: 600_000,
      dailyUsedTokens: 0,
      dailyLimitTokens: 300_000,
      dailyResetAt: nextMidnight(Date.now()),
      ...overrides,
    };
  }

  function emit(type: string, data: unknown): void {
    guard.onSessionEvent(session, {
      type,
      seq: 1,
      time: Date.now(),
      data,
    } as unknown as SessionEvent);
  }

  function startTurn(turn = 1): void {
    emit('turn/start', { turn });
  }

  function preStep(step: number, turn = 1, signal = new AbortController().signal) {
    return guard.onPreStep({ agent, turn, step, signal }, next);
  }

  function usage(inputTokens: number, outputTokens: number): TokenUsage {
    return {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    };
  }

  it('allows a step under all budgets', async () => {
    startTurn();

    await expect(preStep(1)).resolves.toEqual({ kind: 'enter', messages: [] });
    expect(next).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('stops before step maxSteps + 1', async () => {
    startTurn();

    await expect(preStep(9)).resolves.toEqual({ kind: 'reject' });
    expect(next).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith({ kind: 'hook', reason: 'budget:steps' });
  });

  it('stops exactly at the wall-clock deadline', async () => {
    startTurn();
    vi.setSystemTime(now + 600_000);

    await expect(preStep(1)).resolves.toEqual({ kind: 'reject' });
    expect(cancel).toHaveBeenCalledWith({ kind: 'hook', reason: 'budget:time' });
  });

  it('cancels on the turn timer and turn/end clears it', async () => {
    startTurn();
    vi.advanceTimersByTime(600_000);

    expect(cancel).toHaveBeenCalledWith({ kind: 'hook', reason: 'budget:time' });

    emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
    vi.advanceTimersByTime(600_000);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('reads the directive only once per turn', async () => {
    readDirective.mockReturnValue(makeDirective({ dailyUsedTokens: 300_000 }));
    startTurn();

    readDirective.mockReturnValue(makeDirective({ dailyUsedTokens: 0 }));

    await expect(preStep(1)).resolves.toEqual({ kind: 'reject' });
    expect(cancel).toHaveBeenCalledWith({ kind: 'hook', reason: 'budget:tokens' });
    expect(readDirective).toHaveBeenCalledTimes(1);
  });

  it('stops when the next prompt alone cannot fit', async () => {
    readDirective.mockReturnValue(makeDirective({ dailyUsedTokens: 298_000 }));
    startTurn();
    projected = 2_500;

    await expect(preStep(1)).resolves.toEqual({ kind: 'reject' });
    expect(cancel).toHaveBeenCalledWith({ kind: 'hook', reason: 'budget:tokens' });
  });

  it('allows a request when only its unknown output might exceed', async () => {
    readDirective.mockReturnValue(makeDirective({ dailyUsedTokens: 298_000 }));
    startTurn();
    projected = 1_500;

    await expect(preStep(1)).resolves.toEqual({ kind: 'enter', messages: [] });
    expect(next).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('cancels immediately on a failed attempt over the limit', async () => {
    readDirective.mockReturnValue(makeDirective({ dailyUsedTokens: 290_000 }));
    startTurn();

    emit('assistant/attempt', {
      turn: 1,
      step: 1,
      stream: [
        {
          type: 'chunk',
          time: Date.now(),
          chunk: { type: 'usage', usage: usage(9_000, 1_000) },
        },
      ],
    });

    expect(cancel).toHaveBeenCalledWith({ kind: 'hook', reason: 'budget:tokens' });
  });

  it('only marks a successful message and stops at the next pre-step', async () => {
    readDirective.mockReturnValue(makeDirective({ dailyUsedTokens: 290_000 }));
    startTurn();

    emit('assistant/message', {
      turn: 1,
      step: 1,
      usage: usage(9_000, 1_000),
    });

    expect(cancel).not.toHaveBeenCalled();

    await expect(preStep(2)).resolves.toEqual({ kind: 'reject' });
    expect(next).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith({ kind: 'hook', reason: 'budget:tokens' });
  });

  it('continues after a successful message under the limit', async () => {
    readDirective.mockReturnValue(makeDirective({ dailyUsedTokens: 290_000 }));
    startTurn();

    emit('assistant/message', {
      turn: 1,
      step: 1,
      usage: usage(8_000, 1_000),
    });

    await expect(preStep(2)).resolves.toEqual({ kind: 'enter', messages: [] });
    expect(next).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('cancels immediately when a compaction summary crosses the limit', async () => {
    readDirective.mockReturnValue(makeDirective({ dailyUsedTokens: 290_000 }));
    startTurn();

    emit('compaction/summary', { usage: usage(9_000, 1_000) });

    expect(cancel).toHaveBeenCalledWith({ kind: 'hook', reason: 'budget:tokens' });
  });

  it('logs missing usage instead of silently adding zero', async () => {
    startTurn();

    emit('assistant/message', { turn: 1, step: 1 });

    expect(warnings.some((warning) => warning.includes('budget_usage_missing'))).toBe(true);
    await expect(preStep(1)).resolves.toEqual({ kind: 'enter', messages: [] });
  });

  it('resets the daily usage at the local midnight', async () => {
    readDirective.mockReturnValue(makeDirective({ dailyUsedTokens: 300_000, dailyResetAt: now }));
    startTurn();

    await expect(preStep(1)).resolves.toEqual({ kind: 'enter', messages: [] });
    expect(next).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('falls back to defaults when the directive is missing', async () => {
    readDirective.mockReturnValue(undefined);
    startTurn();

    expect(warnings.some((warning) => warning.includes('budget_directive_missing'))).toBe(true);

    await expect(preStep(9)).resolves.toEqual({ kind: 'reject' });
    expect(cancel).toHaveBeenCalledWith({ kind: 'hook', reason: 'budget:steps' });
  });

  it('falls back to defaults when the directive is expired', async () => {
    readDirective.mockReturnValue(makeDirective({ expiresAt: now }));
    startTurn();

    expect(warnings.some((warning) => warning.includes('budget_directive_missing'))).toBe(true);
  });

  it('clears the timer when the turn ends', async () => {
    startTurn();
    emit('turn/end', { turn: 1, reason: { kind: 'completed' } });

    vi.advanceTimersByTime(600_000);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('clears the timer when the plugin is disposed', () => {
    startTurn();

    guard.dispose();
    vi.advanceTimersByTime(600_000);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('starts a default turn if turn/start was missed', async () => {
    await expect(preStep(9)).resolves.toEqual({ kind: 'reject' });
    expect(cancel).toHaveBeenCalledWith({ kind: 'hook', reason: 'budget:steps' });
  });
});

describe('BudgetGuard user cancel', () => {
  let session: Session;
  let cancel: ReturnType<typeof vi.fn>;
  let agent: Agent;
  let guard: BudgetGuard;
  let readCancel: Mock<(sessionId: string) => unknown>;
  let readDirective: Mock<(sessionId: string) => unknown>;
  let now: number;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 26, 12, 0, 0, 0));
    now = Date.now();

    session = { id: SESSION_ID } as unknown as Session;
    cancel = vi.fn();
    agent = { session, cancel } as unknown as Agent;
    readCancel = vi.fn(() => undefined);
    readDirective = vi.fn(() => makeDirective());

    guard = new BudgetGuard({
      now: () => Date.now(),
      readDirective,
      readCancel,
      projectedNextPromptTokens: () => 0,
      getAgent: () => agent,
      logger: { warn: () => {} },
    });
  });

  afterEach(() => {
    guard.dispose();
    vi.useRealTimers();
  });

  function makeDirective(overrides: Partial<BudgetDirective> = {}): BudgetDirective {
    return {
      version: DIRECTIVE_VERSION,
      sessionId: SESSION_ID,
      turnId: 'turn-1',
      issuedAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      maxSteps: 8,
      maxTurnMs: 600_000,
      dailyUsedTokens: 0,
      dailyLimitTokens: 300_000,
      dailyResetAt: nextMidnight(Date.now()),
      ...overrides,
    };
  }

  function makeCancel(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      version: 1,
      sessionId: SESSION_ID,
      turnId: 'turn-1',
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      ...overrides,
    };
  }

  function startTurn(): void {
    guard.onSessionEvent(session, {
      type: 'turn/start',
      seq: 1,
      time: Date.now(),
      data: { turn: 1 },
    } as unknown as SessionEvent);
  }

  it('polls the cancel directive and stops with kind user', () => {
    startTurn();
    readCancel.mockReturnValue(makeCancel());

    vi.advanceTimersByTime(250);

    expect(cancel).toHaveBeenCalledWith({ kind: 'user' });
  });

  it('ignores a cancel for another turn or an expired request', () => {
    startTurn();
    readCancel.mockReturnValue(makeCancel({ turnId: 'turn-other' }));
    vi.advanceTimersByTime(250);
    expect(cancel).not.toHaveBeenCalled();

    readCancel.mockReturnValue(makeCancel({ expiresAt: Date.now() }));
    vi.advanceTimersByTime(250);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('checks the directive at pre-step too', async () => {
    startTurn();
    readCancel.mockReturnValue(makeCancel());
    const next = vi.fn(async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [] }));

    const decision = await guard.onPreStep(
      { agent, turn: 1, step: 1, signal: new AbortController().signal },
      next,
    );

    expect(decision).toEqual({ kind: 'reject' });
    expect(next).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith({ kind: 'user' });
  });

  it('falls back to issue time when the budget directive has no turnId', () => {
    readDirective.mockReturnValue(makeDirective({ turnId: undefined }));
    startTurn();
    readCancel.mockReturnValue(makeCancel({ issuedAt: now - 10_000 }));

    vi.advanceTimersByTime(250);
    expect(cancel).not.toHaveBeenCalled();

    readCancel.mockReturnValue(makeCancel({ issuedAt: now }));
    vi.advanceTimersByTime(250);
    expect(cancel).toHaveBeenCalledWith({ kind: 'user' });
  });

  it('stops polling after turn/end', () => {
    startTurn();
    guard.onSessionEvent(session, {
      type: 'turn/end',
      seq: 2,
      time: Date.now(),
      data: { turn: 1, reason: { kind: 'completed' } },
    } as unknown as SessionEvent);

    readCancel.mockReturnValue(makeCancel());
    vi.advanceTimersByTime(1_000);
    expect(cancel).not.toHaveBeenCalled();
  });
});
