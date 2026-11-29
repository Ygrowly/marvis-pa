import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { getConnInfo } from '@hono/node-server/conninfo';
import { serveStatic } from '@hono/node-server/serve-static';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, setCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import { type AuthService, type AuthVariables, createLocalAuthService } from './auth.js';
import {
  BudgetExtraError,
  BudgetLedger,
  type BudgetPrepareResult,
  type ChatBudget,
  type ExtraBudget,
} from './budget.js';
import { resolveCancelDir } from './cancel.js';
import { SessionEventBus } from './event-bus.js';
import { type ChatHarness, createHarness, resolveDshHome } from './harness.js';
import { isSafeClientMsgId, isSafeSessionId } from './ids.js';
import { FixedWindowRateLimiter } from './rate-limit.js';
import { handleRpc, type SessionHistoryReader } from './rpc.js';
import { RunGate } from './run-gate.js';
import { readSessionHistory } from './session-history.js';
import type { TurnEventIndexer } from './session-index.js';
import type { SessionRepository } from './session-store.js';
import { executeTurn, internalError } from './turn-executor.js';
import type { TurnOutcome } from './turn-registry.js';
import { TurnRegistry } from './turn-registry.js';
import { type ChatService, TurnRunner } from './turn-runner.js';
import { TurnWarnings } from './warnings.js';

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
  sessions?: SessionRepository;
  onTurnEvents?: TurnEventIndexer;
  auth?: AuthService;
  events?: SessionEventBus;
  chat?: ChatService;
  cancelDir?: string;
  dshHome?: string;
  history?: SessionHistoryReader;
  /** Built Vite output; `null` disables static hosting (tests / API-only). */
  webDist?: string | null;
};

export function createApp(options: AppOptions = {}) {
  const dshHome = options.dshHome ?? resolveDshHome();
  const webDist = options.webDist === undefined ? resolveWebDist() : options.webDist;
  const harness = options.harness ?? createHarness();
  const budget = options.budget ?? new BudgetLedger({ dshHome, logger: console });
  const gate = options.gate ?? new RunGate();
  const turns = options.turns ?? new TurnRegistry();
  const sessions = options.sessions;
  const onTurnEvents = options.onTurnEvents;
  const auth = options.auth ?? createLocalAuthService();
  const events = options.events ?? new SessionEventBus();
  const history =
    options.history ?? ((sessionId, limit) => readSessionHistory(dshHome, sessionId, limit));
  const chat =
    options.chat ??
    new TurnRunner({
      harness,
      budget,
      gate,
      events,
      turns,
      onTurnEvents,
      cancelDir: options.cancelDir ?? resolveCancelDir(dshHome),
      ...(sessions === undefined
        ? {}
        : {
            sessionExists: async (sessionId: string) =>
              (await sessions.getSession(sessionId)) !== null,
          }),
      logger: console,
    });
  const loginLimiter = new FixedWindowRateLimiter();
  const rpcLimiter = new FixedWindowRateLimiter();
  const app = new Hono<{ Variables: AuthVariables }>();

  app.use('*', async (c, next) => {
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Frame-Options', 'DENY');
    await next();
  });

  app.use(
    '/api/v1/*',
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) => c.json({ error: 'payload_too_large' }, 413),
    }),
  );

  // JSON-only bodies also keep cross-origin form/text posts out of loopback
  // local mode, where no cookie/CSRF token is involved.
  app.use('/api/v1/*', async (c, next) => {
    if (c.req.method === 'POST' && c.req.path !== '/api/v1/auth/logout') {
      const contentType = c.req.header('content-type')?.toLowerCase() ?? '';
      if (!contentType.startsWith('application/json')) {
        return c.json({ error: 'unsupported_media_type' }, 415);
      }
    }
    await next();
  });

  app.use('/api/v1/auth/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });

  app.use('/api/v1/*', async (c, next) => {
    if (isPublicApiPath(c.req.path)) {
      await next();
      return;
    }
    if (auth.mode === 'local' && !isAllowedLocalOrigin(c.req.header('origin'))) {
      return c.json({ error: 'forbidden_origin' }, 403);
    }

    const context = auth.authenticate(c.req.raw.headers);
    if (context === null) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    if (context.via === 'cookie' && requiresCsrf(c.req.method)) {
      if (c.req.header('x-marvis-csrf') !== '1') {
        return c.json({ error: 'csrf_required' }, 403);
      }
    }
    if (auth.mode === 'password' && c.req.path === '/api/v1/rpc') {
      const limited = rpcLimiter.take(`${context.aud}:${clientKey(c)}`, 120, 60_000);
      if (!limited.allowed) {
        return c.json({ error: 'rate_limited' }, 429, {
          'Retry-After': String(limited.retryAfterSeconds),
        });
      }
    }

    c.set('auth', context);
    await next();
  });

  app.get('/api/v1/health', async (c) => {
    if (sessions === undefined) {
      return c.json({ ok: true, service: 'marvis-gateway', version: '0.0.0' });
    }
    try {
      await sessions.countSessions();
      return c.json({
        ok: true,
        service: 'marvis-gateway',
        version: '0.0.0',
        db: 'ok',
      });
    } catch {
      return c.json({ ok: false, service: 'marvis-gateway', version: '0.0.0', db: 'error' }, 503);
    }
  });

  app.post('/api/v1/auth/login', async (c) => {
    if (auth.mode === 'local') {
      return c.json({ ok: true, mode: 'local' });
    }

    const limited = loginLimiter.take(clientKey(c), 5, 60_000);
    if (!limited.allowed) {
      return c.json({ error: 'rate_limited' }, 429, {
        'Retry-After': String(limited.retryAfterSeconds),
      });
    }

    let value: unknown;
    try {
      value = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_request' }, 400);
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return c.json({ error: 'invalid_request' }, 400);
    }
    const { password, client } = value as { password?: unknown; client?: unknown };
    if (
      typeof password !== 'string' ||
      password.length === 0 ||
      password.length > 1024 ||
      (client !== undefined && client !== 'web' && client !== 'cli')
    ) {
      return c.json({ error: 'invalid_request' }, 400);
    }
    if (!auth.verifyPassword(password)) {
      return c.json({ error: 'invalid_credentials' }, 401);
    }

    const audience = client === 'cli' ? 'cli' : 'web';
    const issued = auth.issueToken(audience);
    const expiresAt = new Date(issued.expiresAt * 1000).toISOString();
    if (audience === 'web') {
      setCookie(c, auth.cookieName, issued.token, {
        httpOnly: true,
        sameSite: 'Strict',
        secure: auth.cookieSecure,
        path: '/',
        maxAge: auth.tokenTtlSeconds,
      });
      return c.json({ ok: true, mode: 'password', aud: 'web', expires_at: expiresAt });
    }
    return c.json({
      ok: true,
      mode: 'password',
      aud: 'cli',
      token: issued.token,
      expires_at: expiresAt,
    });
  });

  app.post('/api/v1/auth/logout', (c) => {
    deleteCookie(c, auth.cookieName, { path: '/' });
    return c.json({ ok: true });
  });

  app.get('/api/v1/auth/me', (c) => {
    const context = c.get('auth');
    return c.json({
      ok: true,
      mode: context.mode,
      aud: context.aud,
      via: context.via,
    });
  });

  app.post('/api/v1/rpc', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        },
        400,
      );
    }

    return c.json(await handleRpc(body, { sessions, chat, history }));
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
    const turn = turns.start(session.id, body.clientMsgId);
    const release = await entered;
    let outcome: TurnOutcome | null = null;

    try {
      let prepared: BudgetPrepareResult;
      try {
        prepared = budget.prepare(session.id, body.extraBudget, turn.turnId);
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
        turn.settle(outcome);
        return c.json(payload, outcome.status as 400 | 500);
      }

      const executed = await executeTurn(
        session,
        body.text,
        prepared,
        budget,
        undefined,
        onTurnEvents,
      );
      outcome =
        executed.outcome.status === 200 && prepared.warning
          ? {
              ...executed.outcome,
              body: { ...executed.outcome.body, warning: prepared.warning },
            }
          : executed.outcome;
      turn.settle(outcome);
      return c.json(outcome.body, outcome.status as 200 | 400 | 429 | 502);
    } finally {
      turn.settle(outcome ?? internalError(session.id));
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
    const turn = turns.start(session.id, body.clientMsgId);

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
          prepared = budget.prepare(session.id, body.extraBudget, turn.turnId);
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
          turn.settle(outcome);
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

        const executed = await executeTurn(
          session,
          body.text,
          prepared,
          budget,
          (notification) => {
            if (notification.method === 'session.event') {
              warnings?.onEvent(notification.params.event as { type?: unknown });
            }
            notify('notification', notification);
          },
          onTurnEvents,
        );
        outcome = executed.outcome;
        turn.settle(outcome);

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
        turn.settle(outcome ?? internalError(session.id));
        budget.clear(session.id);
        release();
      }
    });
  });

  app.get('/api/v1/events', (c) => {
    const sessionId = c.req.query('session_id');
    if (sessionId === undefined || !isSafeSessionId(sessionId)) {
      return c.json({ error: 'invalid_request' }, 400);
    }
    const lastEventId = c.req.header('last-event-id');
    const replayAll = c.req.query('replay') === 'all';

    c.header('Cache-Control', 'no-store');
    c.header('X-Accel-Buffering', 'no');

    return streamSSE(c, async (stream) => {
      let closed = false;
      let chain: Promise<void> = Promise.resolve();

      const write = (
        event: string,
        data: unknown,
        options: { id?: string; retry?: number } = {},
      ) => {
        chain = chain
          .then(() =>
            stream.writeSSE({
              event,
              data: JSON.stringify(data),
              ...(options.id === undefined ? {} : { id: options.id }),
              ...(options.retry === undefined ? {} : { retry: options.retry }),
            }),
          )
          .catch(() => {
            closed = true;
          });
      };

      const abort = new Promise<void>((resolve) => {
        stream.onAbort(resolve);
      });

      const subscription = events.subscribe(
        sessionId,
        lastEventId,
        (frame) => {
          write(frame.event, frame.data, { id: frame.id });
        },
        { replayAll },
      );

      write(
        'ready',
        {
          session_id: sessionId,
          mode: subscription.missed ? 'resync' : subscription.replay.length > 0 ? 'replay' : 'live',
          active_turn_id: turns.activeForSession(sessionId),
        },
        { retry: 3000 },
      );
      if (subscription.missed) {
        write('resync', { session_id: sessionId, reason: 'history_gap' });
      } else {
        for (const frame of subscription.replay) {
          write(frame.event, frame.data, { id: frame.id });
        }
      }

      const heartbeat = setInterval(() => {
        if (!closed) {
          write('heartbeat', { time: Date.now() });
        }
      }, 15_000);
      (heartbeat as { unref?: () => void }).unref?.();

      try {
        await abort;
      } finally {
        clearInterval(heartbeat);
        subscription.unsubscribe();
        await chain;
      }
    });
  });

  if (webDist !== null) {
    const indexHtml = readFileSync(path.join(webDist, 'index.html'), 'utf8');
    const staticRoot = path.resolve(webDist);
    const staticFiles = serveStatic({ root: staticRoot });
    app.use('*', async (c, next) => {
      if (isApiPath(c.req.path)) {
        await next();
        return;
      }
      if (c.req.path.startsWith('/assets/')) {
        // Vite emits content-hashed assets; a missing one must stay uncached.
        const file = path.resolve(staticRoot, `.${c.req.path}`);
        if (file.startsWith(staticRoot + path.sep) && isFile(file)) {
          c.header('Cache-Control', 'public, max-age=31536000, immutable');
        }
      } else {
        c.header('Cache-Control', 'no-cache');
      }
      return staticFiles(c, next);
    });
    app.get('*', (c) => {
      if (isApiPath(c.req.path) || path.extname(c.req.path).length > 0) {
        return c.notFound();
      }
      c.header('Cache-Control', 'no-cache');
      return c.html(indexHtml);
    });
  }

  return app;
}

function resolveWebDist(): string | null {
  const override = process.env.MARVIS_WEB_DIST?.trim();
  const dir =
    override !== undefined && override.length > 0
      ? path.resolve(override)
      : path.resolve(import.meta.dirname, '../../web/dist');
  return existsSync(path.join(dir, 'index.html')) ? dir : null;
}

function isApiPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/');
}

/** Local mode has no cookie: only loopback pages may drive the agent. */
function isAllowedLocalOrigin(origin: string | undefined): boolean {
  if (origin === undefined || origin.length === 0) {
    return true;
  }
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return (
    host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]'
  );
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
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

function isPublicApiPath(path: string): boolean {
  return (
    path === '/api/v1/health' || path === '/api/v1/auth/login' || path === '/api/v1/auth/logout'
  );
}

function requiresCsrf(method: string): boolean {
  return method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
}

/** Prefer the socket address; only trust proxy headers when the peer is local. */
function clientKey(c: Context): string {
  let remote: string | undefined;
  try {
    remote = getConnInfo(c).remote.address;
  } catch {
    // Hono unit tests and non-Node adapters have no socket info.
  }
  if (
    remote !== undefined &&
    remote.length > 0 &&
    !remote.startsWith('127.') &&
    remote !== '::1' &&
    remote !== '::ffff:127.0.0.1'
  ) {
    return remote.slice(0, 200);
  }

  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  const real = c.req.header('x-real-ip')?.trim();
  return (forwarded || real || remote || 'unknown').slice(0, 200);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
