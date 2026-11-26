import type { HarnessNotification } from '@deepseek-ai/dsh-sdk-client';
import { type Context, Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import {
  type BudgetDirective,
  BudgetExtraError,
  BudgetLedger,
  type BudgetPrepareResult,
  budgetStop,
  type ChatBudget,
  type ExtraBudget,
  type SessionEventLike,
} from './budget.js';
import {
  type ChatHarness,
  type ChatResult,
  createHarness,
  extractFailure,
  resolveDshHome,
} from './harness.js';
import { RunGate } from './run-gate.js';
import { type BudgetKind, TurnWarnings } from './warnings.js';

type RpcRequest = {
  id?: string;
  method?: string;
  params?: unknown;
};

type ChatBody = {
  text: string;
  sessionId?: string;
  extraBudget?: ExtraBudget;
};

type AppOptions = {
  harness?: ChatHarness;
  budget?: ChatBudget;
  gate?: RunGate;
};

export function createApp(options: AppOptions = {}) {
  const harness = options.harness ?? createHarness();
  const budget = options.budget ?? new BudgetLedger({ dshHome: resolveDshHome(), logger: console });
  const gate = options.gate ?? new RunGate();
  const app = new Hono();

  app.get('/api/v1/health', (c) =>
    c.json({ ok: true, service: 'marvis-gateway', version: '0.0.0' }),
  );

  app.post('/api/v1/rpc', async (c) => {
    let body: RpcRequest | null = null;
    try {
      body = await c.req.json<RpcRequest>();
    } catch {
      body = null;
    }

    if (!body || typeof body.method !== 'string' || body.method.length === 0) {
      return c.json({ error: 'invalid_request' }, 400);
    }

    return c.json({
      id: body.id ?? null,
      ok: true,
      method: body.method,
      echoed: body.params ?? null,
    });
  });

  app.post('/api/v1/chat', async (c) => {
    const body = await readChatBody(c);
    if (!body) {
      return c.json({ error: 'invalid_request' }, 400);
    }
    const busy = checkBusy(c, gate, body.sessionId);
    if (busy) {
      return busy;
    }

    const session = harness.session(body.sessionId);
    const entered = gate.enter(session.id);
    if (entered === null) {
      return c.json({ error: 'session_busy' }, 409);
    }
    const release = await entered;

    try {
      let prepared: BudgetPrepareResult;
      try {
        prepared = budget.prepare(session.id, body.extraBudget);
      } catch (error) {
        if (error instanceof BudgetExtraError) {
          return c.json({ error: 'budget_extra_exceeds_hard_cap', message: error.message }, 400);
        }
        return c.json({ error: 'budget_unavailable', message: errorMessage(error) }, 500);
      }

      try {
        const result = await session.run(body.text);
        const turnTokens = budget.record(session.id, result.events);
        const failure = result.notifications
          .map((notification) => extractFailure(notification))
          .find((message): message is string => message !== null);

        if (failure || result.finishReason === 'error') {
          return c.json({ error: 'harness_error', message: failure ?? 'model turn failed' }, 502);
        }

        const stop = budgetStop(result.events);
        if (stop) {
          return c.json(budgetError(stop, prepared.directive, result.events, turnTokens), 429);
        }

        return c.json({
          ...toChatResult(result),
          ...(prepared.warning ? { warning: prepared.warning } : {}),
        });
      } catch (error) {
        return c.json({ error: 'harness_error', message: errorMessage(error) }, 502);
      }
    } finally {
      budget.clear(session.id);
      release();
    }
  });

  app.post('/api/v1/chat/stream', async (c) => {
    const body = await readChatBody(c);
    if (!body) {
      return c.json({ error: 'invalid_request' }, 400);
    }
    const busy = checkBusy(c, gate, body.sessionId);
    if (busy) {
      return busy;
    }

    const session = harness.session(body.sessionId);
    const entered = gate.enter(session.id);
    if (entered === null) {
      return c.json({ error: 'session_busy' }, 409);
    }

    return streamSSE(c, async (stream) => {
      let aborted = false;
      let failure: string | null = null;
      let warnings: TurnWarnings | null = null;
      const writes: Promise<void>[] = [];

      stream.onAbort(() => {
        aborted = true;
      });

      const notify = (event: string, data: unknown) => {
        if (aborted) {
          return;
        }
        writes.push(
          stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => {
            aborted = true;
          }),
        );
      };

      const release = await entered;
      try {
        notify('session', { sessionId: session.id });

        let prepared: BudgetPrepareResult;
        try {
          prepared = budget.prepare(session.id, body.extraBudget);
        } catch (error) {
          await Promise.all(writes);
          if (!aborted) {
            const payload =
              error instanceof BudgetExtraError
                ? { error: 'budget_extra_exceeds_hard_cap', message: error.message }
                : { error: 'budget_unavailable', message: errorMessage(error) };
            await stream.writeSSE({ event: 'error', data: JSON.stringify(payload) });
          }
          return;
        }

        if (prepared.warning) {
          notify('budget.warning', prepared.warning);
        }
        warnings = new TurnWarnings(
          { maxSteps: prepared.directive.maxSteps, maxTurnMs: prepared.directive.maxTurnMs },
          (warning) => notify('budget.warning', warning),
        );
        warnings.start();

        try {
          const result = await session.run(body.text, {
            onNotification: (notification: HarnessNotification) => {
              failure ??= extractFailure(notification);
              if (notification.method === 'session.event') {
                warnings?.onEvent(notification.params.event as { type?: unknown });
              }
              notify('notification', notification);
            },
          });
          const turnTokens = budget.record(session.id, result.events);

          await Promise.all(writes);
          if (!aborted) {
            const stop = budgetStop(result.events);
            if (failure || result.finishReason === 'error') {
              await stream.writeSSE({
                event: 'error',
                data: JSON.stringify({
                  error: 'harness_error',
                  message: failure ?? 'model turn failed',
                }),
              });
            } else if (stop) {
              const payload = budgetError(stop, prepared.directive, result.events, turnTokens);
              await stream.writeSSE({ event: 'budget.exceeded', data: JSON.stringify(payload) });
              await stream.writeSSE({ event: 'error', data: JSON.stringify(payload) });
            } else {
              await stream.writeSSE({ event: 'done', data: JSON.stringify(toChatResult(result)) });
            }
          }
        } catch (error) {
          await Promise.allSettled(writes);
          if (!aborted) {
            await stream.writeSSE({
              event: 'error',
              data: JSON.stringify({ error: 'harness_error', message: errorMessage(error) }),
            });
          }
        }
      } finally {
        warnings?.dispose();
        budget.clear(session.id);
        release();
      }
    });
  });

  app.get('/api/v1/events', (c) =>
    streamSSE(c, async (stream) => {
      let n = 0;
      const timer = setInterval(() => {
        void stream.writeSSE({ event: 'tick', data: JSON.stringify({ n: n++ }) });
      }, 1000);

      stream.onAbort(() => clearInterval(timer));

      await stream.writeSSE({ event: 'ready', data: JSON.stringify({ ok: true }) });
      await new Promise<void>((resolve) => {
        stream.onAbort(resolve);
      });
    }),
  );

  return app;
}

function checkBusy(c: Context, gate: RunGate, sessionId: string | undefined) {
  if (sessionId !== undefined && gate.isBusy(sessionId)) {
    return c.json({ error: 'session_busy' }, 409);
  }
  return null;
}

async function readChatBody(c: Context): Promise<ChatBody | null> {
  let value: unknown;
  try {
    value = await c.req.json();
  } catch {
    return null;
  }

  if (!value || typeof value !== 'object') {
    return null;
  }

  const { text, sessionId, extraBudget } = value as {
    text?: unknown;
    sessionId?: unknown;
    extraBudget?: unknown;
  };
  if (typeof text !== 'string' || text.trim().length === 0) {
    return null;
  }
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !isSafeSessionId(sessionId))) {
    return null;
  }
  const extra = readExtraBudget(extraBudget);
  if (extra === null) {
    return null;
  }

  return {
    text,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(extra !== undefined ? { extraBudget: extra } : {}),
  };
}

function readExtraBudget(value: unknown): ExtraBudget | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }

  const extra: { steps?: number; minutes?: number; tokens?: number } = {};
  for (const key of ['steps', 'minutes', 'tokens'] as const) {
    const raw = (value as Record<string, unknown>)[key];
    if (raw === undefined) {
      continue;
    }
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
      return null;
    }
    extra[key] = raw;
  }
  return extra;
}

function isSafeSessionId(value: string): boolean {
  return /^[A-Za-z0-9._-]{1,200}$/.test(value) && value !== '.' && value !== '..';
}

function budgetError(
  stop: { readonly budget: BudgetKind },
  directive: BudgetDirective,
  events: readonly SessionEventLike[],
  turnTokens: number,
) {
  return {
    error: 'budget_exceeded',
    budget: stop.budget,
    used: stopUsed(stop.budget, directive, events, turnTokens),
    limit: stopLimit(stop.budget, directive),
    ...(stop.budget === 'tokens' ? { resetsAt: directive.dailyResetAt } : {}),
    hint: budgetHint(stop.budget),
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
