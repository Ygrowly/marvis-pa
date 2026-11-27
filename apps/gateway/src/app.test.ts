import type { HarnessNotification, RunResult } from '@deepseek-ai/dsh-sdk-client';
import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { type BudgetDirective, BudgetExtraError, type ChatBudget } from './budget.js';
import { type ChatHarness, extractFailure } from './harness.js';
import type { BudgetWarning } from './warnings.js';

const TEST_DIRECTIVE: BudgetDirective = {
  version: 1,
  sessionId: 'sess-test',
  issuedAt: 0,
  expiresAt: 0,
  maxSteps: 8,
  maxTurnMs: 600_000,
  dailyUsedTokens: 0,
  dailyLimitTokens: 300_000,
  dailyResetAt: 0,
};

function fakeBudget(
  calls: string[] = [],
  options: {
    warning?: BudgetWarning | null;
    directive?: Partial<BudgetDirective>;
    prepareError?: Error;
    turnTokens?: number;
  } = {},
): ChatBudget {
  return {
    prepare(sessionId, extra) {
      calls.push(
        extra === undefined
          ? `prepare:${sessionId}`
          : `prepare:${sessionId}:${JSON.stringify(extra)}`,
      );
      if (options.prepareError) {
        throw options.prepareError;
      }
      return {
        directive: { ...TEST_DIRECTIVE, sessionId, ...options.directive },
        usage: { tokens: 0, usageMissing: 0, invalidLines: 0, unreadableFiles: 0 },
        warning: options.warning ?? null,
      };
    },
    record(sessionId) {
      calls.push(`record:${sessionId}`);
      return options.turnTokens ?? 0;
    },
    clear(sessionId) {
      calls.push(`clear:${sessionId}`);
    },
  };
}

function failingBudget(): ChatBudget {
  return {
    prepare() {
      throw new Error('disk full');
    },
    record() {
      return 0;
    },
    clear() {},
  };
}

function blockingHarness(order: string[] = []): {
  harness: ChatHarness;
  runStarted: Promise<void>;
  release(): void;
} {
  let started!: () => void;
  let release!: () => void;
  const runStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const harness: ChatHarness = {
    session(sessionId = 'sess-test') {
      return {
        id: sessionId,
        run: async (input) => {
          order.push(`start:${sessionId}:${input}`);
          started();
          await gate;
          order.push(`end:${sessionId}:${input}`);
          return {
            sessionId,
            finalResponse: `echo:${input}`,
            finishReason: 'stop',
            events: [],
            notifications: [],
          };
        },
      };
    },
    close: async () => {},
  };
  return { harness, runStarted, release };
}

function eventHarness(types: readonly string[]): ChatHarness {
  return {
    session(sessionId = 'sess-test') {
      return {
        id: sessionId,
        run: async (input, options) => {
          for (const type of types) {
            options?.onNotification?.({
              method: 'session.event',
              params: { event: { type } },
            } as HarnessNotification);
          }
          return {
            sessionId,
            finalResponse: `echo:${input}`,
            finishReason: 'stop',
            events: [],
            notifications: [],
          };
        },
      };
    },
    close: async () => {},
  };
}

function fakeHarness(onRun?: (sessionId: string) => void): ChatHarness {
  return {
    session(sessionId = 'sess-test') {
      return {
        id: sessionId,
        run: async (input, options) => {
          onRun?.(sessionId);
          const notification: HarnessNotification = {
            method: 'session.event',
            params: { event: { type: 'assistant/message' } },
          };
          options?.onNotification?.(notification);
          return {
            sessionId,
            finalResponse: `echo:${input}`,
            finishReason: 'stop',
            events: [],
            notifications: [notification],
          };
        },
      };
    },
    close: async () => {},
  };
}

function budgetStopHarness(
  reason = 'budget:tokens',
  preamble: readonly Record<string, unknown>[] = [],
  failure: string | null = null,
): ChatHarness {
  const notifications: HarnessNotification[] =
    failure === null
      ? []
      : [
          {
            method: 'session.event',
            params: {
              event: {
                type: 'assistant/attempt',
                data: {
                  stream: [
                    {
                      type: 'chunk',
                      chunk: {
                        type: 'finish',
                        reason: { kind: 'error', failure: { message: failure } },
                      },
                    },
                  ],
                },
              },
            },
          },
        ];
  return {
    session(sessionId = 'sess-budget') {
      return {
        id: sessionId,
        run: async () => ({
          sessionId,
          finalResponse: '',
          finishReason: 'aborted',
          events: [
            ...preamble,
            {
              type: 'turn/end',
              seq: preamble.length + 1,
              time: 2_000,
              data: {
                turn: 1,
                reason: {
                  kind: 'aborted',
                  reason: { kind: 'hook', reason },
                },
              },
            },
          ] as unknown as RunResult['events'],
          notifications,
        }),
      };
    },
    close: async () => {},
  };
}

function failingHarness(): ChatHarness {
  return {
    session(sessionId = 'sess-fail') {
      return {
        id: sessionId,
        run: async (_input, options) => {
          const notification: HarnessNotification = {
            method: 'session.event',
            params: {
              event: {
                type: 'assistant/attempt',
                data: {
                  stream: [
                    {
                      type: 'chunk',
                      chunk: {
                        type: 'finish',
                        reason: { kind: 'error', failure: { message: 'missing key' } },
                      },
                    },
                  ],
                },
              },
            },
          };
          options?.onNotification?.(notification);
          return {
            sessionId,
            finalResponse: '',
            finishReason: 'error',
            events: [],
            notifications: [notification],
          };
        },
      };
    },
    close: async () => {},
  };
}

describe('gateway app', () => {
  it('reports health', async () => {
    const res = await createApp({ budget: fakeBudget() }).request('/api/v1/health');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      service: 'marvis-gateway',
    });
  });

  it('echoes rpc params', async () => {
    const res = await createApp({ budget: fakeBudget() }).request('/api/v1/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'req-1', method: 'echo', params: { text: 'hi' } }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      id: 'req-1',
      ok: true,
      method: 'echo',
      echoed: { text: 'hi' },
    });
  });

  it('rejects a request without method', async () => {
    const res = await createApp({ budget: fakeBudget() }).request('/api/v1/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'req-2' }),
    });
    expect(res.status).toBe(400);
  });

  it('runs a chat through the injected harness', async () => {
    const app = createApp({ harness: fakeHarness(), budget: fakeBudget() });
    const res = await app.request('/api/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi', sessionId: 'sess-42' }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      sessionId: 'sess-42',
      finalResponse: 'echo:hi',
      finishReason: 'stop',
    });
  });

  it('prepares the budget before the run and clears it after', async () => {
    const calls: string[] = [];
    const app = createApp({
      harness: fakeHarness((sessionId) => calls.push(`run:${sessionId}`)),
      budget: fakeBudget(calls),
    });
    const res = await app.request('/api/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi', sessionId: 'sess-42' }),
    });

    expect(res.status).toBe(200);
    expect(calls).toEqual(['prepare:sess-42', 'run:sess-42', 'record:sess-42', 'clear:sess-42']);
  });

  it('returns budget_exceeded when the plugin cancelled the turn', async () => {
    const res = await createApp({
      harness: budgetStopHarness(),
      budget: fakeBudget(),
    }).request('/api/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi', sessionId: 'sess-budget' }),
    });

    expect(res.status).toBe(429);
    await expect(res.json()).resolves.toMatchObject({
      error: 'budget_exceeded',
      budget: 'tokens',
    });
  });

  it('streams budget.exceeded and keeps the turn out of done', async () => {
    const res = await createApp({
      harness: budgetStopHarness(),
      budget: fakeBudget(),
    }).request('/api/v1/chat/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi', sessionId: 'sess-budget' }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('event: budget.exceeded');
    expect(text).toContain('"error":"budget_exceeded"');
    expect(text).toContain('event: error');
    expect(text).not.toContain('event: done');
  });

  it('fails closed when the budget directive cannot be written', async () => {
    const res = await createApp({
      harness: fakeHarness(),
      budget: failingBudget(),
    }).request('/api/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi', sessionId: 'sess-42' }),
    });

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({
      error: 'budget_unavailable',
      message: 'disk full',
    });
  });

  it('streams budget_unavailable when the ledger fails', async () => {
    const res = await createApp({
      harness: fakeHarness(),
      budget: failingBudget(),
    }).request('/api/v1/chat/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi', sessionId: 'sess-42' }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('event: error');
    expect(text).toContain('"error":"budget_unavailable"');
    expect(text).not.toContain('event: done');
  });

  it('rejects an unsafe session id before touching the budget', async () => {
    const res = await createApp({
      harness: fakeHarness(),
      budget: fakeBudget(),
    }).request('/api/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi', sessionId: '../escape' }),
    });

    expect(res.status).toBe(400);
  });

  it('rejects an empty chat prompt', async () => {
    const res = await createApp({ harness: fakeHarness(), budget: fakeBudget() }).request(
      '/api/v1/chat',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '  ' }),
      },
    );

    expect(res.status).toBe(400);
  });

  it('streams session, notifications, and the final result', async () => {
    const app = createApp({ harness: fakeHarness(), budget: fakeBudget() });
    const res = await app.request('/api/v1/chat/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('event: session');
    expect(text).toContain('"sessionId":"sess-test"');
    expect(text).toContain('event: notification');
    expect(text).toContain('"type":"assistant/message"');
    expect(text).toContain('event: done');
    expect(text).toContain('"finalResponse":"echo:hi"');
  });

  it('extracts a model failure from an assistant attempt', () => {
    const notification: HarnessNotification = {
      method: 'session.event',
      params: {
        event: {
          type: 'assistant/attempt',
          data: {
            stream: [
              {
                type: 'chunk',
                chunk: {
                  type: 'finish',
                  reason: { kind: 'error', failure: { message: 'missing key' } },
                },
              },
            ],
          },
        },
      },
    };

    expect(extractFailure(notification)).toBe('missing key');
    expect(
      extractFailure({ method: 'session.event', params: { event: { type: 'turn/end' } } }),
    ).toBeNull();
  });

  it('returns a harness error for a failed model attempt', async () => {
    const res = await createApp({ harness: failingHarness(), budget: fakeBudget() }).request(
      '/api/v1/chat',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi' }),
      },
    );

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toEqual({
      error: 'harness_error',
      message: 'missing key',
    });
  });

  it('streams a harness error for a failed model attempt', async () => {
    const res = await createApp({ harness: failingHarness(), budget: fakeBudget() }).request(
      '/api/v1/chat/stream',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi' }),
      },
    );

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('event: error');
    expect(text).toContain('missing key');
    expect(text).not.toContain('event: done');
  });

  it('serializes runs across sessions and rejects a busy session with 409', async () => {
    const order: string[] = [];
    const { harness, runStarted, release } = blockingHarness(order);
    const app = createApp({ harness, budget: fakeBudget() });
    const chat = (sessionId: string, text: string) =>
      app.request('/api/v1/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, sessionId }),
      });

    const first = chat('sess-1', 'a');
    await runStarted;

    const conflict = await chat('sess-1', 'again');
    expect(conflict.status).toBe(409);
    await expect(conflict.json()).resolves.toEqual({ error: 'session_busy' });

    const second = chat('sess-2', 'b');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(['start:sess-1:a']);

    release();
    const [firstRes, secondRes] = await Promise.all([first, second]);
    expect(firstRes.status).toBe(200);
    expect(secondRes.status).toBe(200);
    expect(order).toEqual(['start:sess-1:a', 'end:sess-1:a', 'start:sess-2:b', 'end:sess-2:b']);
  });

  it('rejects a busy session on the stream route before opening the stream', async () => {
    const { harness, runStarted, release } = blockingHarness();
    const app = createApp({ harness, budget: fakeBudget() });
    const stream = (sessionId: string) =>
      app.request('/api/v1/chat/stream', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi', sessionId }),
      });

    const first = stream('sess-1');
    await runStarted;

    const conflict = await stream('sess-1');
    expect(conflict.status).toBe(409);
    await expect(conflict.json()).resolves.toEqual({ error: 'session_busy' });

    release();
    expect((await first).status).toBe(200);
  });

  it('passes extra budget to the ledger', async () => {
    const calls: string[] = [];
    const app = createApp({ harness: fakeHarness(), budget: fakeBudget(calls) });
    const res = await app.request('/api/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'hi',
        sessionId: 'sess-42',
        extraBudget: { steps: 4, minutes: 5, tokens: 100_000 },
      }),
    });

    expect(res.status).toBe(200);
    expect(calls[0]).toBe('prepare:sess-42:{"steps":4,"minutes":5,"tokens":100000}');
  });

  it('rejects a malformed extra budget', async () => {
    const app = createApp({ harness: fakeHarness(), budget: fakeBudget() });
    for (const extraBudget of [{ steps: 0 }, { minutes: -1 }, { tokens: 'many' }, [1]]) {
      const res = await app.request('/api/v1/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi', extraBudget }),
      });
      expect(res.status).toBe(400);
    }
  });

  it('returns 400 when the extra budget exceeds the hard cap', async () => {
    const app = createApp({
      harness: fakeHarness(),
      budget: fakeBudget([], {
        prepareError: new BudgetExtraError('extra budget exceeds the hard cap'),
      }),
    });
    const res = await app.request('/api/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi', extraBudget: { steps: 25 } }),
    });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({
      error: 'budget_extra_exceeds_hard_cap',
      message: 'extra budget exceeds the hard cap',
    });
  });

  it('streams a hard-cap extra budget error without done', async () => {
    const app = createApp({
      harness: fakeHarness(),
      budget: fakeBudget([], {
        prepareError: new BudgetExtraError('extra budget exceeds the hard cap'),
      }),
    });
    const res = await app.request('/api/v1/chat/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi', extraBudget: { steps: 25 } }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"error":"budget_extra_exceeds_hard_cap"');
    expect(text).not.toContain('event: done');
  });

  it('streams the daily token warning', async () => {
    const warning: BudgetWarning = {
      budget: 'tokens',
      used: 240_000,
      limit: 300_000,
      ratio: 0.8,
      resetsAt: 1,
    };
    const app = createApp({ harness: fakeHarness(), budget: fakeBudget([], { warning }) });
    const res = await app.request('/api/v1/chat/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });

    const text = await res.text();
    expect(text).toContain('event: budget.warning');
    expect(text).toContain('"budget":"tokens"');
    expect(text).toContain('event: done');
  });

  it('returns the daily token warning on the non-streaming route', async () => {
    const warning: BudgetWarning = {
      budget: 'tokens',
      used: 240_000,
      limit: 300_000,
      ratio: 0.8,
      resetsAt: 1,
    };
    const app = createApp({ harness: fakeHarness(), budget: fakeBudget([], { warning }) });
    const res = await app.request('/api/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });

    await expect(res.json()).resolves.toMatchObject({ warning });
  });

  it('warns when the step budget reaches 80 percent', async () => {
    const app = createApp({
      harness: eventHarness(['step/start', 'step/start', 'assistant/message']),
      budget: fakeBudget([], { directive: { maxSteps: 2 } }),
    });
    const res = await app.request('/api/v1/chat/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });

    const text = await res.text();
    expect(text).toContain('event: budget.warning');
    expect(text).toContain('"budget":"steps"');
    expect(text.match(/event: budget\.warning/g)).toHaveLength(1);
  });

  it('reports used and limit on budget_exceeded', async () => {
    const app = createApp({
      harness: budgetStopHarness(),
      budget: fakeBudget([], { directive: { dailyUsedTokens: 300_000 } }),
    });
    const res = await app.request('/api/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi', sessionId: 'sess-budget' }),
    });

    expect(res.status).toBe(429);
    await expect(res.json()).resolves.toMatchObject({
      error: 'budget_exceeded',
      budget: 'tokens',
      used: 300_000,
      limit: 300_000,
      resetsAt: 0,
    });
  });

  it('counts steps for a steps budget stop', async () => {
    const harness = budgetStopHarness('budget:steps', [
      { type: 'turn/start', time: 1_000 },
      { type: 'step/start', time: 1_100 },
      { type: 'step/start', time: 1_200 },
      { type: 'step/start', time: 1_300 },
    ]);
    const app = createApp({ harness, budget: fakeBudget() });
    const res = await app.request('/api/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });

    expect(res.status).toBe(429);
    await expect(res.json()).resolves.toMatchObject({
      budget: 'steps',
      used: 3,
      limit: 8,
    });
  });

  it('reports a budget stop, not a harness error, when the stopped attempt also failed', async () => {
    const harness = budgetStopHarness('budget:tokens', [], 'refused by provider');
    const app = createApp({
      harness,
      budget: fakeBudget([], { directive: { dailyUsedTokens: 0 } }),
    });
    const res = await app.request('/api/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });

    expect(res.status).toBe(429);
    await expect(res.json()).resolves.toMatchObject({
      error: 'budget_exceeded',
      budget: 'tokens',
      detail: 'refused by provider',
    });
  });

  it('streams a budget stop with the attempt failure as detail', async () => {
    const harness = budgetStopHarness('budget:tokens', [], 'refused by provider');
    const app = createApp({ harness, budget: fakeBudget() });
    const res = await app.request('/api/v1/chat/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });

    const text = await res.text();
    expect(text).toContain('event: budget.exceeded');
    expect(text).toContain('"detail":"refused by provider"');
    expect(text).not.toContain('"error":"harness_error"');
  });

  it('attaches a retried non-stream turn instead of running it twice', async () => {
    const order: string[] = [];
    const { harness, runStarted, release } = blockingHarness(order);
    const app = createApp({ harness, budget: fakeBudget() });
    const chat = () =>
      app.request('/api/v1/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi', sessionId: 'sess-1', clientMsgId: 'cm-1' }),
      });

    const first = chat();
    await runStarted;
    const retry = chat();
    release();

    const [firstRes, retryRes] = await Promise.all([first, retry]);
    expect(firstRes.status).toBe(200);
    expect(retryRes.status).toBe(200);
    const [firstBody, retryBody] = [await firstRes.json(), await retryRes.json()];
    expect(retryBody).toEqual(firstBody);
    expect(order).toEqual(['start:sess-1:hi', 'end:sess-1:hi']);
  });

  it('answers a late retry from the settled window without touching the budget', async () => {
    const calls: string[] = [];
    const app = createApp({ harness: fakeHarness(), budget: fakeBudget(calls) });
    const chat = () =>
      app.request('/api/v1/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi', sessionId: 'sess-1', clientMsgId: 'cm-2' }),
      });

    const first = await chat();
    const retry = await chat();

    expect(retry.status).toBe(200);
    await expect(retry.json()).resolves.toEqual(await first.json());
    expect(calls).toEqual(['prepare:sess-1', 'record:sess-1', 'clear:sess-1']);
  });

  it('attaches a retried stream and replays session and done', async () => {
    const order: string[] = [];
    const { harness, runStarted, release } = blockingHarness(order);
    const app = createApp({ harness, budget: fakeBudget() });
    const stream = () =>
      app.request('/api/v1/chat/stream', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi', sessionId: 'sess-1', clientMsgId: 'cm-3' }),
      });

    const first = stream();
    await runStarted;
    const retry = stream();
    release();

    const [firstRes, retryRes] = await Promise.all([first, retry]);
    const [firstText, retryText] = [await firstRes.text(), await retryRes.text()];
    expect(order).toEqual(['start:sess-1:hi', 'end:sess-1:hi']);
    expect(firstText).toContain('event: done');
    expect(retryText).toContain('event: session');
    expect(retryText).toContain('event: done');
  });

  it('rejects a clientMsgId reused with a different session', async () => {
    const order: string[] = [];
    const { harness, runStarted, release } = blockingHarness(order);
    const app = createApp({ harness, budget: fakeBudget() });
    const chat = (sessionId: string) =>
      app.request('/api/v1/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi', sessionId, clientMsgId: 'cm-4' }),
      });

    const first = chat('sess-1');
    await runStarted;
    const conflict = await chat('sess-2');
    release();

    expect(conflict.status).toBe(409);
    await expect(conflict.json()).resolves.toEqual({ error: 'client_msg_in_use' });
    expect((await first).status).toBe(200);
  });

  it('rejects an unsafe clientMsgId', async () => {
    const res = await createApp({ harness: fakeHarness(), budget: fakeBudget() }).request(
      '/api/v1/chat',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi', clientMsgId: 'bad id!' }),
      },
    );

    expect(res.status).toBe(400);
  });
});
