import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { getConnInfo } from '@hono/node-server/conninfo';
import { serveStatic } from '@hono/node-server/serve-static';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, setCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import {
  type AuthContext,
  type AuthService,
  type AuthVariables,
  createLocalAuthService,
} from './auth.js';
import type { BackupStatus } from './backup.js';
import { BudgetLedger, type ChatBudget } from './budget.js';
import { resolveCancelDir } from './cancel.js';
import type { SqliteCoachGoalsRepository } from './coach-goals-store.js';
import type { SqliteDispatchRepository } from './dispatch-store.js';
import type { SqliteEvalRepository } from './eval-store.js';
import { SessionEventBus } from './event-bus.js';
import { type ChatHarness, createHarness, resolveDshHome } from './harness.js';
import { isSafeSessionId } from './ids.js';
import type { SqliteIssueRepository } from './issue-store.js';
import { createLogger, type Logger, messageLogger } from './logger.js';
import type { MasteryCheckRunner } from './mastery-check.js';
import type { SqliteMasteryRepository } from './mastery-store.js';
import type { MemoryExtractRunner } from './memory-extract-service.js';
import type { MemoryInjectRunner } from './memory-inject.js';
import { readInjectedBlocks as readSessionInjectedBlocks } from './memory-inject-history.js';
import type { SqliteMemoryRepository } from './memory-store.js';
import type { SqliteProactiveRepository } from './proactive-store.js';
import { FixedWindowRateLimiter } from './rate-limit.js';
import type { SqliteReviewRepository } from './review-store.js';
import type { SessionHistoryReader } from './rpc.js';
import { handleRpc } from './rpc.js';
import { RunGate } from './run-gate.js';
import { readSessionHistory } from './session-history.js';
import type { TurnEventIndexer } from './session-index.js';
import type { SessionRepository } from './session-store.js';
import { TurnRegistry } from './turn-registry.js';
import { type ChatService, TurnRunner } from './turn-runner.js';
import { scanUsageDays } from './usage.js';

type AppVariables = AuthVariables & { requestId: string };

type AppOptions = {
  harness?: ChatHarness;
  budget?: ChatBudget;
  gate?: RunGate;
  turns?: TurnRegistry;
  sessions?: SessionRepository;
  memory?: SqliteMemoryRepository;
  extract?: MemoryExtractRunner;
  mastery?: SqliteMasteryRepository;
  masteryCheck?: MasteryCheckRunner;
  coach?: SqliteCoachGoalsRepository;
  eval?: SqliteEvalRepository;
  proactive?: SqliteProactiveRepository;
  dispatch?: SqliteDispatchRepository;
  reviews?: SqliteReviewRepository;
  issues?: SqliteIssueRepository;
  inject?: MemoryInjectRunner;
  /** Overrides `<dshHome>/memory/inject-directives`; tests pass a temp dir. */
  injectDir?: string;
  onTurnEvents?: TurnEventIndexer;
  auth?: AuthService;
  events?: SessionEventBus;
  chat?: ChatService;
  cancelDir?: string;
  dshHome?: string;
  history?: SessionHistoryReader;
  logger?: Logger;
  /** Optional so tests / API-only setups can omit the backup runner. */
  backupStatus?: () => BackupStatus;
  /** Built Vite output; `null` disables static hosting (tests / API-only). */
  webDist?: string | null;
};

export function createApp(options: AppOptions = {}) {
  const dshHome = options.dshHome ?? resolveDshHome();
  const webDist = options.webDist === undefined ? resolveWebDist() : options.webDist;
  const logger = options.logger ?? createLogger();
  const harness = options.harness ?? createHarness();
  const budget = options.budget ?? new BudgetLedger({ dshHome, logger: messageLogger(logger) });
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
      ...(options.inject === undefined
        ? {}
        : {
            inject: options.inject,
            injectDir: options.injectDir ?? path.join(dshHome, 'memory', 'inject-directives'),
            readInjectedBlocks: (sessionId) => readSessionInjectedBlocks(dshHome, sessionId),
          }),
      ...(sessions === undefined
        ? {}
        : {
            sessionExists: async (sessionId: string) =>
              (await sessions.getSession(sessionId)) !== null,
          }),
      logger: messageLogger(logger),
    });
  const loginLimiter = new FixedWindowRateLimiter();
  const rpcLimiter = new FixedWindowRateLimiter();
  const app = new Hono<{ Variables: AppVariables }>();

  // Outermost middleware: every request, including 401/404/500, gets one line.
  app.use('*', async (c, next) => {
    const requestId = readRequestId(c.req.header('x-request-id')) ?? randomUUID();
    c.set('requestId', requestId);
    c.header('x-request-id', requestId);
    const started = performance.now();
    try {
      await next();
    } finally {
      const auth = c.get('auth') as AuthContext | undefined;
      logger.info(
        {
          request_id: requestId,
          method: c.req.method,
          path: c.req.path,
          status: c.res?.status ?? 500,
          duration_ms: Math.round(performance.now() - started),
          ...(auth === undefined
            ? {}
            : { auth_mode: auth.mode, auth_aud: auth.aud, auth_via: auth.via }),
        },
        'request',
      );
    }
  });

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
    const backup = options.backupStatus?.();
    const backupField = backup === undefined ? {} : { backup: backup.state };
    if (sessions === undefined) {
      return c.json({ ok: true, service: 'marvis-gateway', version: '0.0.0', ...backupField });
    }
    try {
      await sessions.countSessions();
      return c.json({
        ok: true,
        service: 'marvis-gateway',
        version: '0.0.0',
        db: 'ok',
        ...backupField,
      });
    } catch {
      return c.json(
        { ok: false, service: 'marvis-gateway', version: '0.0.0', db: 'error', ...backupField },
        503,
      );
    }
  });

  app.get('/api/v1/usage', async (c) => {
    if (sessions === undefined) {
      return c.json({ error: 'unavailable' }, 503);
    }
    const rawDays = c.req.query('days');
    const days = rawDays === undefined ? DEFAULT_USAGE_DAYS : parseUsageDays(rawDays);
    if (days === null) {
      return c.json({ error: 'invalid_request' }, 400);
    }

    // The dsh logs are the source of truth; rebuilding keeps the projection
    // correct across restarts and missed live events.
    const scanned = await scanUsageDays(path.join(dshHome, 'sessions'), days, Date.now());
    await sessions.replaceUsageDaily(scanned);
    const rows = await sessions.listUsageDaily('');

    return c.json({
      days: rows.map((row) => ({
        day: row.day,
        requests: row.requests,
        input_tokens: row.inputTokens,
        output_tokens: row.outputTokens,
        cost_usd: row.costUsd,
      })),
      totals: {
        requests: rows.reduce((sum, row) => sum + row.requests, 0),
        input_tokens: rows.reduce((sum, row) => sum + row.inputTokens, 0),
        output_tokens: rows.reduce((sum, row) => sum + row.outputTokens, 0),
        cost_usd: null,
      },
    });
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

    return c.json(
      await handleRpc(body, {
        sessions,
        chat,
        history,
        memory: options.memory,
        extract: options.extract,
        mastery: options.mastery,
        masteryCheck: options.masteryCheck,
        coach: options.coach,
        eval: options.eval,
        proactive: options.proactive,
        dispatch: options.dispatch,
        reviews: options.reviews,
        issues: options.issues,
      }),
    );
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

  app.onError((error, c) => {
    const requestId = c.get('requestId');
    // 5xx stacks belong in the log; the client only gets the request id.
    logger.error({ request_id: requestId, err: error }, 'request failed');
    return c.json({ error: 'internal_error', request_id: requestId }, 500);
  });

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

const DEFAULT_USAGE_DAYS = 7;
const MAX_USAGE_DAYS = 90;

function parseUsageDays(raw: string): number | null {
  const days = Number(raw);
  if (!Number.isSafeInteger(days) || days < 1 || days > MAX_USAGE_DAYS) {
    return null;
  }
  return days;
}

/** Reuse a client id only when it is bounded and log-safe. */
function readRequestId(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  return /^[A-Za-z0-9._:-]{1,64}$/.test(value) ? value : null;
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
