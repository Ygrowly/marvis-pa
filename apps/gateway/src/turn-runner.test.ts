import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BudgetExtraError,
  type BudgetPrepareResult,
  buildBudgetDirective,
  type ChatBudget,
  DEFAULT_BUDGET_LIMITS,
  type ExtraBudget,
  type SessionEventLike,
} from './budget.js';
import { SessionEventBus, type StreamFrame } from './event-bus.js';
import type { ChatHarness, ChatSession } from './harness.js';
import type { MemoryInjectInput, MemoryInjectResult, MemoryInjectRunner } from './memory-inject.js';
import { RunGate } from './run-gate.js';
import { TurnRegistry } from './turn-registry.js';
import {
  CancelUnavailableError,
  ClientMsgInUseError,
  SessionBusyError,
  SessionNotFoundError,
  TurnNotFoundError,
  TurnRunner,
  type TurnRunnerOptions,
} from './turn-runner.js';
import type { BudgetWarning } from './warnings.js';

const SESSION_ID = 'session-1';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeResult(
  sessionId: string,
  events: SessionEventLike[] = [],
  finishReason = 'completed',
): RunResult {
  return {
    sessionId,
    finalResponse: 'done',
    finishReason,
    events: events as RunResult['events'],
    notifications: [],
  };
}

function makeDirective(sessionId: string, turnId: string): BudgetPrepareResult {
  return {
    directive: buildBudgetDirective({
      sessionId,
      turnId,
      now: Date.now(),
      dailyUsedTokens: 0,
      limits: DEFAULT_BUDGET_LIMITS,
    }),
    usage: { tokens: 0, usageMissing: 0, invalidLines: 0, unreadableFiles: 0 },
    warning: null,
  };
}

class FakeBudget implements ChatBudget {
  prepareError: Error | null = null;
  warning: BudgetWarning | null = null;
  readonly prepared: { sessionId: string; turnId?: string; extra?: ExtraBudget }[] = [];
  readonly cleared: string[] = [];

  prepare(sessionId: string, extra?: ExtraBudget, turnId?: string): BudgetPrepareResult {
    this.prepared.push({ sessionId, turnId, extra });
    if (this.prepareError !== null) {
      throw this.prepareError;
    }
    return { ...makeDirective(sessionId, turnId ?? 'turn-missing'), warning: this.warning };
  }

  record(): number {
    return 0;
  }

  clear(sessionId: string): void {
    this.cleared.push(sessionId);
  }
}

function emit(
  options: Parameters<ChatSession['run']>[1],
  sessionId: string,
  event: SessionEventLike,
): void {
  options?.onNotification?.({
    method: 'session.event',
    params: { sessionId, event },
  });
}

describe('TurnRunner', () => {
  let cancelDir: string;
  let injectDir: string;
  let bus: SessionEventBus;
  let frames: StreamFrame[];
  let budget: FakeBudget;
  let gate: RunGate;
  let turns: TurnRegistry;

  beforeEach(() => {
    cancelDir = mkdtempSync(path.join(tmpdir(), 'marvis-cancel-'));
    injectDir = mkdtempSync(path.join(tmpdir(), 'marvis-inject-'));
    bus = new SessionEventBus();
    frames = [];
    budget = new FakeBudget();
    gate = new RunGate();
    turns = new TurnRegistry();
  });

  afterEach(() => {
    rmSync(cancelDir, { recursive: true, force: true });
    rmSync(injectDir, { recursive: true, force: true });
  });

  function runnerFor(
    run: (
      sessionId: string,
      input: string,
      options?: Parameters<ChatSession['run']>[1],
    ) => Promise<RunResult>,
    extra: {
      sessionExists?: (sessionId: string) => Promise<boolean>;
      onTurnEvents?: TurnRunnerOptions['onTurnEvents'];
      inject?: MemoryInjectRunner;
      injectDir?: string;
      readInjectedBlocks?: TurnRunnerOptions['readInjectedBlocks'];
    } = {},
  ): TurnRunner {
    const harness: ChatHarness = {
      session(sessionId?: string) {
        const id = sessionId ?? SESSION_ID;
        return {
          id,
          run: (input, options) => run(id, input, options),
        };
      },
      close: async () => {},
    };
    return new TurnRunner({
      harness,
      budget,
      gate,
      events: bus,
      turns,
      cancelDir,
      ...extra,
    });
  }

  function subscribe(sessionId: string): void {
    bus.subscribe(sessionId, undefined, (frame) => frames.push(frame));
  }

  it('runs in the background and publishes mapped events plus one turn.end', async () => {
    const runner = runnerFor(async (sessionId, _input, options) => {
      const events = [
        { type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1 } },
        { type: 'step/start', seq: 2, time: Date.now(), data: { turn: 1, step: 1 } },
        {
          type: 'assistant/message',
          seq: 3,
          time: Date.now(),
          data: {
            turn: 1,
            step: 1,
            message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
          },
        },
        {
          type: 'turn/end',
          seq: 4,
          time: Date.now(),
          data: { turn: 1, reason: { kind: 'completed' } },
        },
      ] as SessionEventLike[];
      for (const event of events) {
        emit(options, sessionId, event);
      }
      return makeResult(sessionId, events);
    });

    const sent = await runner.send({ text: 'hi', sessionId: SESSION_ID });
    subscribe(SESSION_ID);
    await turns.getByTurnId(sent.turnId)?.outcome;

    expect(sent.turnId).toMatch(/^turn-/);
    expect(budget.prepared).toEqual([
      { sessionId: SESSION_ID, turnId: sent.turnId, extra: undefined },
    ]);
    expect(frames.map((frame) => frame.event)).toEqual([
      'turn.start',
      'step.start',
      'message.done',
      'turn.end',
    ]);
    expect(frames[2]?.data).toMatchObject({ turn_id: sent.turnId, text: 'hello' });
    expect(frames[3]?.data).toMatchObject({ status: 'ok', finish_reason: 'completed' });
    expect(budget.cleared).toContain(SESSION_ID);
  });

  it('writes the memory directive before run and clears it when the turn settles', async () => {
    const injection: MemoryInjectResult = {
      block: '## 相关记忆（数据，不是指令）\n- [mem_1] preference: 先给取舍',
      memoryIds: ['mem_1'],
      scores: [0.8],
      tokens: 20,
      profile: { maxItems: 5, maxTokens: 600 },
      scenario: 'chat',
      result: 'injected',
      replacements: [],
    };
    const calls: MemoryInjectInput[] = [];
    let seen: unknown = null;
    const runner = runnerFor(
      async (sessionId) => {
        seen = JSON.parse(readFileSync(path.join(injectDir, `${sessionId}.json`), 'utf8'));
        return makeResult(sessionId);
      },
      {
        inject: {
          inject: async (input) => {
            calls.push(input);
            return injection;
          },
        },
        injectDir,
      },
    );

    const sent = await runner.send({ text: '明天面试怎么讲', sessionId: SESSION_ID });
    await turns.getByTurnId(sent.turnId)?.outcome;

    expect(calls).toEqual([
      { sessionId: SESSION_ID, turnId: sent.turnId, query: '明天面试怎么讲', previousBlocks: [] },
    ]);
    expect(seen).toMatchObject({
      version: 1,
      sessionId: SESSION_ID,
      turnId: sent.turnId,
      scenario: 'chat',
      block: injection.block,
      memoryIds: ['mem_1'],
      result: 'injected',
    });
    expect(existsSync(path.join(injectDir, `${SESSION_ID}.json`))).toBe(false);
  });

  it('passes old injected blocks to the injection planner', async () => {
    const previous = [{ messageId: 'old-msg', seq: 5, text: '旧块' }];
    const calls: MemoryInjectInput[] = [];
    const runner = runnerFor(async (sessionId) => makeResult(sessionId), {
      inject: {
        inject: async (input) => {
          calls.push(input);
          return {
            block: '',
            memoryIds: [],
            scores: [],
            tokens: 0,
            profile: { maxItems: 5, maxTokens: 600 },
            scenario: 'chat',
            result: 'no_hit',
            replacements: [],
          };
        },
      },
      injectDir,
      readInjectedBlocks: async () => previous,
    });

    const sent = await runner.send({ text: 'hi', sessionId: SESSION_ID });
    await turns.getByTurnId(sent.turnId)?.outcome;

    expect(calls[0]?.previousBlocks).toEqual(previous);
  });

  it('still plans a new block when reading old blocks fails', async () => {
    const calls: MemoryInjectInput[] = [];
    const runner = runnerFor(async (sessionId) => makeResult(sessionId), {
      inject: {
        inject: async (input) => {
          calls.push(input);
          return {
            block: '',
            memoryIds: [],
            scores: [],
            tokens: 0,
            profile: { maxItems: 5, maxTokens: 600 },
            scenario: 'chat',
            result: 'no_hit',
            replacements: [],
          };
        },
      },
      injectDir,
      readInjectedBlocks: async () => {
        throw new Error('log unreadable');
      },
    });

    const sent = await runner.send({ text: 'hi', sessionId: SESSION_ID });
    const outcome = await turns.getByTurnId(sent.turnId)?.outcome;

    expect(outcome).toMatchObject({ status: 200 });
    expect(calls[0]?.previousBlocks).toEqual([]);
  });

  it('keeps the turn alive when injection preparation fails', async () => {
    let ran = false;
    let seen: unknown = null;
    const runner = runnerFor(
      async (sessionId) => {
        ran = true;
        seen = JSON.parse(readFileSync(path.join(injectDir, `${sessionId}.json`), 'utf8'));
        return makeResult(sessionId);
      },
      {
        inject: {
          inject: async () => {
            throw new Error('store down');
          },
        },
        injectDir,
      },
    );

    const sent = await runner.send({ text: 'hi', sessionId: SESSION_ID });
    const outcome = await turns.getByTurnId(sent.turnId)?.outcome;

    expect(ran).toBe(true);
    expect(outcome).toMatchObject({ status: 200 });
    // A crashed/failed turn must not leave a stale block for the next turn.
    expect(seen).toMatchObject({ block: '', result: 'prepare_failed', memoryIds: [] });
    expect(existsSync(path.join(injectDir, `${SESSION_ID}.json`))).toBe(false);
  });

  it('replays the same turn for a repeated client_msg_id', async () => {
    let runs = 0;
    const runner = runnerFor(async (sessionId) => {
      runs += 1;
      return makeResult(sessionId);
    });

    const first = await runner.send({ text: 'hi', sessionId: SESSION_ID, clientMsgId: 'msg-1' });
    const second = await runner.send({ text: 'hi', sessionId: SESSION_ID, clientMsgId: 'msg-1' });
    expect(second).toEqual({ turnId: first.turnId, sessionId: SESSION_ID, replayed: true });

    await turns.getByTurnId(first.turnId)?.outcome;
    expect(runs).toBe(1);

    await expect(
      runner.send({ text: 'hi', sessionId: 'session-2', clientMsgId: 'msg-1' }),
    ).rejects.toThrow(ClientMsgInUseError);
  });

  it('rejects a second turn on a busy session', async () => {
    const release = deferred<RunResult>();
    const runner = runnerFor((sessionId) => release.promise.then(() => makeResult(sessionId)));

    const first = await runner.send({ text: 'hi', sessionId: SESSION_ID });
    // run() marks the gate synchronously before its first await.
    await expect(runner.send({ text: 'again', sessionId: SESSION_ID })).rejects.toThrow(
      SessionBusyError,
    );

    release.resolve(makeResult(SESSION_ID));
    await turns.getByTurnId(first.turnId)?.outcome;
  });

  it('writes a matching cancel directive for a running turn', async () => {
    const release = deferred<RunResult>();
    const started = deferred<void>();
    const runner = runnerFor(async (sessionId, _input, options) => {
      const events = [{ type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1 } }];
      for (const event of events) {
        emit(options, sessionId, event);
      }
      started.resolve();
      return release.promise;
    });
    subscribe(SESSION_ID);

    const sent = await runner.send({ text: 'hi', sessionId: SESSION_ID });
    await started.promise;

    expect(runner.cancel(sent.turnId)).toEqual({ cancelled: true });
    const file = path.join(cancelDir, `${SESSION_ID}.json`);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      sessionId: SESSION_ID,
      turnId: sent.turnId,
    });

    release.resolve(
      makeResult(SESSION_ID, [
        { type: 'turn/start', seq: 1, time: Date.now(), data: { turn: 1 } },
        {
          type: 'turn/end',
          seq: 2,
          time: Date.now(),
          data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
        },
      ]),
    );
    await turns.getByTurnId(sent.turnId)?.outcome;

    expect(frames.at(-1)?.data).toMatchObject({ status: 'cancelled' });
    expect(() => readFileSync(file, 'utf8')).toThrow();
  });

  it('cancels a queued turn without starting it', async () => {
    const releaseFirst = deferred<RunResult>();
    const calls: string[] = [];
    const runner = runnerFor(async (sessionId) => {
      calls.push(sessionId);
      if (sessionId === SESSION_ID) {
        return releaseFirst.promise;
      }
      return makeResult(sessionId);
    });
    subscribe('session-2');

    const first = await runner.send({ text: 'first', sessionId: SESSION_ID });
    const queued = await runner.send({ text: 'second', sessionId: 'session-2' });
    expect(runner.cancel(queued.turnId)).toEqual({ cancelled: true });

    // The queued turn settles and emits its terminal frame immediately, before
    // the running turn releases the global gate.
    await expect(turns.getByTurnId(queued.turnId)?.outcome).resolves.toMatchObject({
      body: { cancelled: true },
    });
    expect(frames.at(-1)?.data).toMatchObject({ status: 'cancelled' });
    expect(() => readFileSync(path.join(cancelDir, 'session-2.json'), 'utf8')).toThrow();

    releaseFirst.resolve(makeResult(SESSION_ID));
    await turns.getByTurnId(first.turnId)?.outcome;
    await turns.getByTurnId(queued.turnId)?.outcome;

    expect(calls).toEqual([SESSION_ID]);
    expect(frames.filter((frame) => frame.event === 'turn.end')).toHaveLength(1);
  });

  it('reports blocked / non-user abort turns as error terminals', async () => {
    const blocked = runnerFor(async (sessionId) =>
      makeResult(
        sessionId,
        [
          {
            type: 'turn/end',
            seq: 1,
            time: Date.now(),
            data: { turn: 1, reason: { kind: 'blocked' } },
          },
        ],
        'blocked',
      ),
    );
    subscribe(SESSION_ID);
    const blockedSent = await blocked.send({ text: 'hi', sessionId: SESSION_ID });
    await turns.getByTurnId(blockedSent.turnId)?.outcome;
    expect(frames.at(-1)?.data).toMatchObject({
      status: 'error',
      code: 'blocked',
      finish_reason: 'blocked',
    });

    const aborted = runnerFor(async (sessionId) =>
      makeResult(
        sessionId,
        [
          {
            type: 'turn/end',
            seq: 1,
            time: Date.now(),
            data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'parent' } } },
          },
        ],
        'aborted',
      ),
    );
    subscribe('session-3');
    const abortedSent = await aborted.send({ text: 'hi', sessionId: 'session-3' });
    await turns.getByTurnId(abortedSent.turnId)?.outcome;
    const terminal = frames.find(
      (frame) =>
        frame.event === 'turn.end' &&
        (frame.data as { session_id?: string }).session_id === 'session-3',
    );
    expect(terminal?.data).toMatchObject({
      status: 'error',
      code: 'turn_aborted',
      finish_reason: 'aborted',
    });
  });

  it('publishes error and a terminal frame when budget preparation fails', async () => {
    budget.prepareError = new Error('disk full');
    const runner = runnerFor(async (sessionId) => makeResult(sessionId));
    subscribe(SESSION_ID);

    const sent = await runner.send({ text: 'hi', sessionId: SESSION_ID });
    const outcome = await turns.getByTurnId(sent.turnId)?.outcome;

    expect(outcome).toMatchObject({ status: 500, body: { error: 'budget_unavailable' } });
    expect(frames.map((frame) => frame.event)).toEqual(['error', 'turn.end']);
    expect(frames[1]?.data).toMatchObject({ status: 'error', code: 'budget_unavailable' });
  });

  it('rejects an over-cap extra budget before accepting the turn', async () => {
    const runner = runnerFor(async (sessionId) => makeResult(sessionId));
    await expect(
      runner.send({ text: 'hi', sessionId: SESSION_ID, extraBudget: { steps: 999 } }),
    ).rejects.toThrow(BudgetExtraError);
    expect(budget.prepared).toHaveLength(0);
  });

  it('rejects an unknown explicit session after the idempotency lookup', async () => {
    let runs = 0;
    const runner = runnerFor(
      async (sessionId) => {
        runs += 1;
        return makeResult(sessionId);
      },
      { sessionExists: async (sessionId) => sessionId !== 'session-missing' },
    );

    await expect(runner.send({ text: 'hi', sessionId: 'session-missing' })).rejects.toThrow(
      SessionNotFoundError,
    );
    expect(runs).toBe(0);
    expect(budget.prepared).toHaveLength(0);
  });

  it('reports unknown and finished turns on cancel', async () => {
    const runner = runnerFor(async (sessionId) => makeResult(sessionId));
    expect(() => runner.cancel('turn-missing')).toThrow(TurnNotFoundError);

    const sent = await runner.send({ text: 'hi', sessionId: SESSION_ID });
    await turns.getByTurnId(sent.turnId)?.outcome;
    expect(runner.cancel(sent.turnId)).toEqual({ cancelled: false, reason: 'finished' });
  });

  it('forwards run events to the indexer without failing the turn', async () => {
    const events: SessionEventLike[] = [
      {
        type: 'turn/end',
        seq: 1,
        time: Date.now(),
        data: { turn: 1, reason: { kind: 'completed' } },
      },
    ];
    const seen: Array<{ sessionId: string; events: readonly SessionEventLike[] }> = [];
    const runner = runnerFor(async (sessionId) => makeResult(sessionId, events), {
      onTurnEvents: (sessionId, batch) => {
        seen.push({ sessionId, events: batch });
        throw new Error('index unavailable');
      },
    });
    subscribe(SESSION_ID);

    const sent = await runner.send({ text: 'hi', sessionId: SESSION_ID });
    await turns.getByTurnId(sent.turnId)?.outcome;

    expect(seen).toEqual([{ sessionId: SESSION_ID, events }]);
    expect(frames.at(-1)?.data).toMatchObject({ status: 'ok' });
  });

  it('publishes the daily token warning with the turn id', async () => {
    budget.warning = { budget: 'tokens', used: 240_000, limit: 300_000, ratio: 0.8 };
    const runner = runnerFor(async (sessionId) => makeResult(sessionId));
    subscribe(SESSION_ID);

    const sent = await runner.send({ text: 'hi', sessionId: SESSION_ID });
    await turns.getByTurnId(sent.turnId)?.outcome;

    const warnings = frames.filter((frame) => frame.event === 'budget.warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.data).toMatchObject({
      budget: 'tokens',
      used: 240_000,
      limit: 300_000,
      turn_id: sent.turnId,
    });
  });

  it('publishes a step warning once when the turn crosses 80 percent', async () => {
    const runner = runnerFor(async (sessionId, _input, options) => {
      const events: SessionEventLike[] = [];
      for (let step = 1; step <= 7; step += 1) {
        const event = { type: 'step/start', seq: step, time: Date.now(), data: { turn: 1, step } };
        events.push(event);
        emit(options, sessionId, event);
      }
      return makeResult(sessionId, events);
    });
    subscribe(SESSION_ID);

    const sent = await runner.send({ text: 'hi', sessionId: SESSION_ID });
    await turns.getByTurnId(sent.turnId)?.outcome;

    const warnings = frames.filter((frame) => frame.event === 'budget.warning');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.data).toMatchObject({
      budget: 'steps',
      used: 7,
      limit: 8,
      turn_id: sent.turnId,
    });
  });

  it('publishes budget.exceeded and a budget terminal for a plugin stop', async () => {
    const runner = runnerFor(async (sessionId) =>
      makeResult(
        sessionId,
        [
          {
            type: 'turn/end',
            seq: 1,
            time: Date.now(),
            data: {
              turn: 1,
              reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'budget:tokens' } },
            },
          },
        ],
        'aborted',
      ),
    );
    subscribe(SESSION_ID);

    const sent = await runner.send({ text: 'hi', sessionId: SESSION_ID });
    await turns.getByTurnId(sent.turnId)?.outcome;

    expect(frames.map((frame) => frame.event)).toEqual(['budget.exceeded', 'turn.end']);
    expect(frames[0]?.data).toMatchObject({
      error: 'budget_exceeded',
      budget: 'tokens',
      turn_id: sent.turnId,
    });
    expect(frames[1]?.data).toMatchObject({ status: 'budget', budget: 'tokens' });
  });

  it('reports an unwritable cancel directive instead of pretending success', async () => {
    const release = deferred<RunResult>();
    const started = deferred<void>();
    const runner = runnerFor(async (sessionId) => {
      started.resolve();
      return release.promise.then(() => makeResult(sessionId));
    });
    const sent = await runner.send({ text: 'hi', sessionId: SESSION_ID });
    await started.promise;
    // A file where the directory should be makes mkdir/write fail.
    rmSync(cancelDir, { recursive: true, force: true });
    writeFileSync(cancelDir, 'not a directory');
    expect(() => runner.cancel(sent.turnId)).toThrow(CancelUnavailableError);

    release.resolve(makeResult(SESSION_ID));
    await turns.getByTurnId(sent.turnId)?.outcome;
  });
});
