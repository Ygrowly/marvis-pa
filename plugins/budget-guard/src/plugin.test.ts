import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { type BudgetDirective, DIRECTIVE_VERSION, nextMidnight } from './directive.js';
import { apply } from './plugin.js';

const SESSION_ID = 'session-1';

type Handler = (...args: unknown[]) => unknown;

interface FakeContext {
  on(name: string, handler: Handler, options?: { prepend?: boolean }): () => boolean;
  effect(factory: () => () => void, label?: string): () => void;
  logger: { warn(message: string): void };
  agents: { get(id: string): Agent | undefined };
  sessionProjections: {
    snapshot(
      session: Session,
      keys?: readonly string[],
    ): { values: { contextPressure?: { projectedTokens?: number } } };
  };
}

describe('budget-guard plugin', () => {
  let handlers: Map<string, Handler>;
  let listenerOptions: Map<string, { prepend?: boolean } | undefined>;
  let disposers: (() => void)[];
  let cancel: Mock<
    (
      cause: { kind: 'user' } | { kind: 'hook'; reason: string },
      options?: { keepInbox?: boolean },
    ) => void
  >;
  let warn: Mock<(message: string) => void>;
  let session: Session;
  let agent: Agent;
  let projectedTokens: number | undefined;
  let snapshotCalls: number;
  let directivesDir: string;
  let cancelDir: string;
  let ctx: FakeContext;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 26, 12, 0, 0, 0));

    directivesDir = mkdtempSync(path.join(tmpdir(), 'budget-guard-plugin-'));
    cancelDir = mkdtempSync(path.join(tmpdir(), 'budget-guard-cancel-'));
    handlers = new Map();
    listenerOptions = new Map();
    disposers = [];
    cancel =
      vi.fn<
        (
          cause: { kind: 'user' } | { kind: 'hook'; reason: string },
          options?: { keepInbox?: boolean },
        ) => void
      >();
    warn = vi.fn<(message: string) => void>();
    session = { id: SESSION_ID } as unknown as Session;
    agent = { session, cancel } as unknown as Agent;
    projectedTokens = undefined;
    snapshotCalls = 0;

    ctx = {
      on(name, handler, options) {
        handlers.set(name, handler);
        listenerOptions.set(name, options);
        return () => true;
      },
      effect(factory) {
        disposers.push(factory());
        return () => {};
      },
      logger: { warn },
      agents: { get: (id) => (id === SESSION_ID ? agent : undefined) },
      sessionProjections: {
        snapshot: () => {
          snapshotCalls += 1;
          return {
            values: projectedTokens === undefined ? {} : { contextPressure: { projectedTokens } },
          };
        },
      },
    };

    apply(ctx as unknown as Context, { directivesDir, cancelDir });
  });

  afterEach(() => {
    for (const dispose of disposers) dispose();
    rmSync(directivesDir, { recursive: true, force: true });
    rmSync(cancelDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  function writeDirective(overrides: Partial<BudgetDirective> = {}): void {
    const now = Date.now();
    const directive: BudgetDirective = {
      version: DIRECTIVE_VERSION,
      sessionId: SESSION_ID,
      issuedAt: now,
      expiresAt: now + 3_600_000,
      maxSteps: 8,
      maxTurnMs: 600_000,
      dailyUsedTokens: 0,
      dailyLimitTokens: 300_000,
      dailyResetAt: nextMidnight(now),
      ...overrides,
    };
    writeFileSync(path.join(directivesDir, `${SESSION_ID}.json`), JSON.stringify(directive));
  }

  function emit(type: string, data: unknown): void {
    const handler = handlers.get('session/event');
    if (handler === undefined) throw new Error('session/event handler not registered');
    handler(session, { type, seq: 1, time: Date.now(), data } as unknown as SessionEvent);
  }

  function startTurn(turn = 1): void {
    emit('turn/start', { turn });
  }

  function preStep(step: number): {
    decision: Promise<PreStepDecision>;
    next: Mock<() => Promise<PreStepDecision>>;
  } {
    const handler = handlers.get('agent/pre-step');
    if (handler === undefined) throw new Error('agent/pre-step handler not registered');
    const next = vi.fn(async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [] }));
    const decision = handler(
      { agent, turn: 1, step, signal: new AbortController().signal },
      next,
    ) as Promise<PreStepDecision>;
    return { decision, next };
  }

  it('registers the dsh hooks and prepends the budget gate', () => {
    expect(handlers.has('session/event')).toBe(true);
    expect(handlers.has('session/disposed')).toBe(true);
    expect(handlers.has('agent/pre-step')).toBe(true);
    expect(listenerOptions.get('agent/pre-step')).toEqual({ prepend: true });
    expect(disposers).toHaveLength(1);
  });

  it('reads the directive from the configured directory and stops before step 9', async () => {
    writeDirective();
    startTurn();

    const { decision, next } = preStep(9);

    await expect(decision).resolves.toEqual({ kind: 'reject' });
    expect(next).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith({ kind: 'hook', reason: 'budget:steps' });
  });

  it('uses the contextPressure projection for the token pre-check', async () => {
    writeDirective({ dailyUsedTokens: 298_000 });
    projectedTokens = 2_500;
    startTurn();

    const { decision, next } = preStep(1);

    await expect(decision).resolves.toEqual({ kind: 'reject' });
    expect(next).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith({ kind: 'hook', reason: 'budget:tokens' });
    expect(snapshotCalls).toBe(1);
  });

  it('allows a step when only the unknown output might exceed', async () => {
    writeDirective({ dailyUsedTokens: 298_000 });
    projectedTokens = 1_500;
    startTurn();

    const { decision, next } = preStep(1);

    await expect(decision).resolves.toEqual({ kind: 'enter', messages: [] });
    expect(next).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('treats a missing contextPressure projection as zero', async () => {
    writeDirective({ dailyUsedTokens: 298_000 });
    startTurn();

    const { decision, next } = preStep(1);

    await expect(decision).resolves.toEqual({ kind: 'enter', messages: [] });
    expect(next).toHaveBeenCalledTimes(1);
    expect(snapshotCalls).toBe(1);
  });

  it('clears the turn timer when the plugin effect is disposed', () => {
    writeDirective();
    startTurn();

    for (const dispose of disposers) dispose();
    vi.advanceTimersByTime(600_000);

    expect(cancel).not.toHaveBeenCalled();
  });

  it('rejects an empty directivesDir or cancelDir', () => {
    expect(() => apply(ctx as unknown as Context, { directivesDir: '' })).toThrow('directivesDir');
    expect(() => apply(ctx as unknown as Context, { cancelDir: '' })).toThrow('cancelDir');
  });

  it('reads the cancel directive and stops with kind user', () => {
    writeDirective({ turnId: 'turn-1' });
    startTurn();
    writeFileSync(
      path.join(cancelDir, `${SESSION_ID}.json`),
      JSON.stringify({
        version: 1,
        sessionId: SESSION_ID,
        turnId: 'turn-1',
        issuedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      }),
    );

    vi.advanceTimersByTime(250);

    expect(cancel).toHaveBeenCalledWith({ kind: 'user' });
  });
});
