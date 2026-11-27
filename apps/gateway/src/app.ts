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
  type ChatSession,
  createHarness,
  extractFailure,
  resolveDshHome,
} from './harness.js';
import { RunGate } from './run-gate.js';
import { type TurnOutcome, TurnRegistry } from './turn-registry.js';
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
  clientMsgId?: string;
};

type AppOptions = {
  harness?: ChatHarness;
  budget?: ChatBudget;
  gate?: RunGate;
  turns?: TurnRegistry;
};

export function createApp(options: AppOptions = {}) {
  const harness = options.harness ?? createHarness();
  const budget = options.budget ?? new BudgetLedger({ dshHome: resolveDshHome(), logger: console });
  const gate = options.gate ?? new RunGate();
  const turns = options.turns ?? new TurnRegistry();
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

    const attached = attach(c, turns, body);
    if (attached) {
      return attached;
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
    const turn = body.clientMsgId === undefined ? null : turns.begin(body.clientMsgId, session.id);
    const release = await entered;
    let outcome: TurnOutcome | null = null;

    try {
      let prepared: BudgetPrepareResult;
      try {
        prepared = budget.prepare(session.id, body.extraBudget);
      } catch (error) {
        const payload =
          error instanceof BudgetExtraError
            ? { error: 'budget_extra_exceeds_hard_cap', message: error.message }
            : { error: 'budget_unavailable', message: errorMessage(error) };
        outcome = {
          sessionId: session.id,
          status: error instanceof BudgetExtraError ? 400 : 500,
          body: payload,
        };
        turn?.settle(outcome);
        return c.json(payload, outcome.status as 400 | 500);
      }

      const executed = await executeTurn(session, body.text, prepared, budget);
      outcome =
        executed.status === 200 && prepared.warning
          ? { ...executed, body: { ...executed.body, warning: prepared.warning } }
          : executed;
      turn?.settle(outcome);
      return c.json(outcome.body, outcome.status as 200 | 400 | 429 | 502);
    } finally {
      turn?.settle(outcome ?? internalError(session.id));
      budget.clear(session.id);
      release();
    }
  });

  app.post('/api/v1/chat/stream', async (c) => {
    const body = await readChatBody(c);
    if (!body) {
      return c.json({ error: 'invalid_request' }, 400);
    }

    const attached = attachStream(c, turns, body);
    if (attached) {
      return attached;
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
    const turn = body.clientMsgId === undefined ? null : turns.begin(body.clientMsgId, session.id);

    return streamSSE(c, async (stream) => {
      let aborted = false;
      let warnings: TurnWarnings | null = null;
      const writes: Promise<void>[] = [];
      let outcome: TurnOutcome | null = null;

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
          const payload =
            error instanceof BudgetExtraError
              ? { error: 'budget_extra_exceeds_hard_cap', message: error.message }
              : { error: 'budget_unavailable', message: errorMessage(error) };
          outcome = {
            sessionId: session.id,
            status: error instanceof BudgetExtraError ? 400 : 500,
            body: payload,
          };
          turn?.settle(outcome);
          await Promise.all(writes);
          if (!aborted) {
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

        outcome = await executeTurn(session, body.text, prepared, budget, (notification) => {
          if (notification.method === 'session.event') {
            warnings?.onEvent(notification.params.event as { type?: unknown });
          }
          notify('notification', notification);
        });
        turn?.settle(outcome);

        await Promise.all(writes);
        if (!aborted) {
          if (outcome.status === 200 && outcome.result) {
            await stream.writeSSE({
              event: 'done',
              data: JSON.stringify(outcome.result),
            });
          } else if (outcome.status === 429) {
            await stream.writeSSE({
              event: 'budget.exceeded',
              data: JSON.stringify(outcome.body),
            });
            await stream.writeSSE({ event: 'error', data: JSON.stringify(outcome.body) });
          } else {
            await stream.writeSSE({ event: 'error', data: JSON.stringify(outcome.body) });
          }
        }
      } finally {
        warnings?.dispose();
        turn?.settle(outcome ?? internalError(session.id));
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

/** Run one turn and map it to the response shape shared by owners and reconnects. */
async function executeTurn(
  session: ChatSession,
  text: string,
  prepared: BudgetPrepareResult,
  budget: ChatBudget,
  onNotification?: (notification: HarnessNotification) => void,
): Promise<TurnOutcome> {
  try {
    const result = await session.run(
      text,
      onNotification === undefined ? undefined : { onNotification },
    );
    const turnTokens = budget.record(session.id, result.events);
    const failure = result.notifications
      .map((notification) => extractFailure(notification))
      .find((message): message is string => message !== null);

    const stop = budgetStop(result.events);
    if (stop) {
      return {
        sessionId: session.id,
        status: 429,
        body: budgetError(stop, prepared.directive, result.events, turnTokens, failure),
      };
    }
    if (failure || result.finishReason === 'error') {
      return {
        sessionId: session.id,
        status: 502,
        body: { error: 'harness_error', message: failure ?? 'model turn failed' },
      };
    }

    const chat = toChatResult(result);
    return { sessionId: session.id, status: 200, body: { ...chat }, result: chat };
  } catch (error) {
    return {
      sessionId: session.id,
      status: 502,
      body: { error: 'harness_error', message: errorMessage(error) },
    };
  }
}

/** Answer a retry of an in-flight or recently completed turn instead of starting another. */
function attach(c: Context, turns: TurnRegistry, body: ChatBody) {
  if (body.clientMsgId === undefined) {
    return null;
  }
  const entry = turns.get(body.clientMsgId);
  if (entry === undefined) {
    return null;
  }
  if (body.sessionId !== undefined && body.sessionId !== entry.sessionId) {
    return c.json({ error: 'client_msg_in_use' }, 409);
  }
  return entry.outcome.then((outcome) =>
    c.json(outcome.body, outcome.status as 200 | 400 | 429 | 502),
  );
}

function attachStream(c: Context, turns: TurnRegistry, body: ChatBody) {
  if (body.clientMsgId === undefined) {
    return null;
  }
  const entry = turns.get(body.clientMsgId);
  if (entry === undefined) {
    return null;
  }
  if (body.sessionId !== undefined && body.sessionId !== entry.sessionId) {
    return c.json({ error: 'client_msg_in_use' }, 409);
  }

  return streamSSE(c, async (stream) => {
    await stream.writeSSE({
      event: 'session',
      data: JSON.stringify({ sessionId: entry.sessionId }),
    });
    const outcome = await entry.outcome;
    if (outcome.status === 200 && outcome.result) {
      await stream.writeSSE({ event: 'done', data: JSON.stringify(outcome.result) });
    } else if (outcome.status === 429) {
      await stream.writeSSE({ event: 'budget.exceeded', data: JSON.stringify(outcome.body) });
      await stream.writeSSE({ event: 'error', data: JSON.stringify(outcome.body) });
    } else {
      await stream.writeSSE({ event: 'error', data: JSON.stringify(outcome.body) });
    }
  });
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

  const { text, sessionId, extraBudget, clientMsgId } = value as {
    text?: unknown;
    sessionId?: unknown;
    extraBudget?: unknown;
    clientMsgId?: unknown;
  };
  if (typeof text !== 'string' || text.trim().length === 0) {
    return null;
  }
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !isSafeSessionId(sessionId))) {
    return null;
  }
  if (
    clientMsgId !== undefined &&
    (typeof clientMsgId !== 'string' || !isSafeClientMsgId(clientMsgId))
  ) {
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
    ...(clientMsgId !== undefined ? { clientMsgId } : {}),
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

function isSafeClientMsgId(value: string): boolean {
  return /^[A-Za-z0-9._:-]{1,200}$/.test(value);
}

function internalError(sessionId: string): TurnOutcome {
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
