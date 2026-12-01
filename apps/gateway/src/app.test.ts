import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HarnessNotification } from '@deepseek-ai/dsh-sdk-client';
import { RPC_ERROR_CODES } from '@marvis/shared';
import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { type AuthService, createAuthService, hashPassword } from './auth.js';
import type { BudgetDirective, ChatBudget } from './budget.js';
import { openGatewayDatabase } from './db.js';
import { SessionEventBus } from './event-bus.js';
import type { ChatHarness } from './harness.js';
import type { Logger } from './logger.js';
import { SqliteMemoryRepository } from './memory-store.js';
import { SqliteSessionRepository } from './session-store.js';
import { TurnRegistry } from './turn-registry.js';
import { localDayKey } from './usage.js';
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

const AUTH_PASSWORD = 'test-password';
const AUTH_HASH = hashPassword(AUTH_PASSWORD);

function passwordAuth(): AuthService {
  return createAuthService({
    mode: 'password',
    secret: 's'.repeat(40),
    passwordHash: AUTH_HASH,
    tokenTtlSeconds: 60,
    cookieSecure: false,
    cookieName: 'marvis_session',
  });
}

type CapturedLog = { level: string; fields: Record<string, unknown>; message?: string };

function captureLogger(): { logger: Logger; entries: CapturedLog[] } {
  const entries: CapturedLog[] = [];
  const record = (level: string) => (fields: Record<string, unknown>, message?: string) => {
    entries.push({ level, fields, message });
  };
  return {
    logger: {
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    },
    entries,
  };
}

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

describe('gateway app', () => {
  it('reports health', async () => {
    const res = await createApp({ budget: fakeBudget() }).request('/api/v1/health');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      service: 'marvis-gateway',
    });
  });

  it('reports database health when a session repository is wired', async () => {
    const sessions = new SqliteSessionRepository(':memory:');
    try {
      const res = await createApp({ budget: fakeBudget(), sessions }).request('/api/v1/health');
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({ ok: true, db: 'ok' });
    } finally {
      await sessions.close();
    }
  });

  it('reports backup degradation without failing liveness', async () => {
    const app = createApp({
      budget: fakeBudget(),
      backupStatus: () => ({
        last_success_at: null,
        last_error: 'disk full',
        consecutive_failures: 2,
        state: 'degraded',
      }),
    });

    const res = await app.request('/api/v1/health');

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ ok: true, backup: 'degraded' });
  });

  it('serves the built web app and falls back to index for SPA routes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-web-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><div id="root"></div>');
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log("web")');

    try {
      const app = createApp({ budget: fakeBudget(), webDist: dir });

      const index = await app.request('/');
      expect(index.status).toBe(200);
      expect(index.headers.get('cache-control')).toBe('no-cache');
      await expect(index.text()).resolves.toContain('id="root"');

      const asset = await app.request('/assets/app.js');
      expect(asset.status).toBe(200);
      expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      await expect(asset.text()).resolves.toContain('console.log');

      const spa = await app.request('/sessions/session-1');
      expect(spa.status).toBe(200);
      expect(spa.headers.get('cache-control')).toBe('no-cache');
      await expect(spa.text()).resolves.toContain('id="root"');

      const api = await app.request('/api/v1/nope');
      expect(api.status).toBe(404);

      const bareApi = await app.request('/api');
      expect(bareApi.status).toBe(404);

      const missing = await app.request('/assets/missing.js');
      expect(missing.status).toBe(404);
      expect(missing.headers.get('cache-control')).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves session.list over JSON-RPC', async () => {
    const sessions = new SqliteSessionRepository(':memory:');
    try {
      await sessions.upsertSession({ dshSessionId: 'sess-1', title: 'First' });
      const res = await createApp({ budget: fakeBudget(), sessions }).request('/api/v1/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'req-1',
          method: 'session.list',
          params: {},
        }),
      });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({
        jsonrpc: '2.0',
        id: 'req-1',
        result: {
          sessions: [{ id: 'sess-1', title: 'First', status: 'active' }],
        },
      });
    } finally {
      await sessions.close();
    }
  });

  it('serves session.history over JSON-RPC', async () => {
    const res = await createApp({
      budget: fakeBudget(),
      history: () => ({
        messages: [{ role: 'user', text: 'hello', seq: 2, time: 1_002 }],
        lastSeq: 4,
      }),
    }).request('/api/v1/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'req-history',
        method: 'session.history',
        params: { session_id: 'session-1' },
      }),
    });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      jsonrpc: '2.0',
      id: 'req-history',
      result: {
        session_id: 'session-1',
        messages: [{ role: 'user', text: 'hello', seq: 2, time: 1_002 }],
        last_seq: 4,
      },
    });
  });

  it('serves memory.list over JSON-RPC', async () => {
    const db = openGatewayDatabase(':memory:');
    const memory = new SqliteMemoryRepository(db);
    try {
      await memory.create({
        kind: 'preference',
        content: '面试时不喜欢被问八股',
        origin: 'inferred',
        importance: 6,
        evidence: [{ sourceRef: 'evt-1', observedAt: '2026-11-20', sessionRef: 'session-a' }],
      });
      const res = await createApp({ budget: fakeBudget(), memory }).request('/api/v1/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'req-memory',
          method: 'memory.list',
          params: { status: 'candidate' },
        }),
      });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({
        jsonrpc: '2.0',
        id: 'req-memory',
        result: {
          memories: [
            {
              kind: 'preference',
              content: '面试时不喜欢被问八股',
              status: 'candidate',
              scope_type: 'user',
              scope_id: 'owner',
            },
          ],
        },
      });
    } finally {
      db.close();
    }
  });

  it('returns memory_unavailable when the app has no memory store', async () => {
    const res = await createApp({ budget: fakeBudget() }).request('/api/v1/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'req-memory-missing',
        method: 'memory.list',
        params: {},
      }),
    });
    await expect(res.json()).resolves.toMatchObject({
      error: { code: RPC_ERROR_CODES.memoryUnavailable },
    });
  });

  it('returns a JSON-RPC invalid-request error for a missing method', async () => {
    const res = await createApp({ budget: fakeBudget() }).request('/api/v1/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'req-2' }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      jsonrpc: '2.0',
      id: 'req-2',
      error: { code: -32600 },
    });
  });

  it('returns parse error for malformed JSON', async () => {
    const res = await createApp({ budget: fakeBudget() }).request('/api/v1/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700 },
    });
  });

  it('rejects a non-JSON POST body', async () => {
    const res = await createApp({ budget: fakeBudget() }).request('/api/v1/rpc', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'req-3', method: 'session.list' }),
    });
    expect(res.status).toBe(415);
    await expect(res.json()).resolves.toEqual({ error: 'unsupported_media_type' });
  });

  it('does not expose the removed M0 chat routes', async () => {
    const app = createApp({ harness: fakeHarness(), budget: fakeBudget(), webDist: null });
    for (const path of ['/api/v1/chat', '/api/v1/chat/stream']) {
      const res = await app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi' }),
      });
      expect(res.status).toBe(404);
    }
  });

  it('reports local auth in local mode', async () => {
    const res = await createApp({ budget: fakeBudget() }).request('/api/v1/auth/me');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      ok: true,
      mode: 'local',
      aud: 'local',
      via: 'local',
    });
  });

  it('rejects password-mode API calls without a token', async () => {
    const app = createApp({ budget: fakeBudget(), auth: passwordAuth() });
    const res = await app.request('/api/v1/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session.list' }),
    });
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ error: 'unauthorized' });
  });

  it('only lets loopback pages call local mode', async () => {
    const app = createApp({ budget: fakeBudget() });

    const allowed = await app.request('/api/v1/auth/me', {
      headers: { origin: 'http://127.0.0.1:5173' },
    });
    expect(allowed.status).toBe(200);

    const blocked = await app.request('/api/v1/auth/me', {
      headers: { origin: 'https://evil.example' },
    });
    expect(blocked.status).toBe(403);
    await expect(blocked.json()).resolves.toEqual({ error: 'forbidden_origin' });
  });

  it('issues a CLI bearer token that skips CSRF', async () => {
    const auth = passwordAuth();
    const sessions = new SqliteSessionRepository(':memory:');
    try {
      const app = createApp({ budget: fakeBudget(), auth, sessions });
      const login = await app.request('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: AUTH_PASSWORD, client: 'cli' }),
      });
      expect(login.status).toBe(200);
      const loginBody = (await login.json()) as { token?: string; aud?: string };
      expect(loginBody).toMatchObject({ aud: 'cli' });
      expect(typeof loginBody.token).toBe('string');

      const res = await app.request('/api/v1/rpc', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${loginBody.token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session.list' }),
      });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({ jsonrpc: '2.0', id: 2 });
    } finally {
      await sessions.close();
    }
  });

  it('sets a web cookie and requires the CSRF header for writes', async () => {
    const auth = passwordAuth();
    const sessions = new SqliteSessionRepository(':memory:');
    try {
      const app = createApp({ budget: fakeBudget(), auth, sessions });
      const login = await app.request('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: AUTH_PASSWORD, client: 'web' }),
      });
      expect(login.status).toBe(200);
      const setCookie = login.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('marvis_session=');
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Strict');
      const cookie = setCookie.split(';')[0] ?? '';

      const withoutCsrf = await app.request('/api/v1/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session.list' }),
      });
      expect(withoutCsrf.status).toBe(403);
      await expect(withoutCsrf.json()).resolves.toEqual({ error: 'csrf_required' });

      const withCsrf = await app.request('/api/v1/rpc', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie,
          'x-marvis-csrf': '1',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session.list' }),
      });
      expect(withCsrf.status).toBe(200);
      await expect(withCsrf.json()).resolves.toMatchObject({ jsonrpc: '2.0', id: 4 });
    } finally {
      await sessions.close();
    }
  });

  it('rejects the wrong password and clears the cookie on logout', async () => {
    const app = createApp({ budget: fakeBudget(), auth: passwordAuth() });
    const rejected = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    expect(rejected.status).toBe(401);
    await expect(rejected.json()).resolves.toEqual({ error: 'invalid_credentials' });

    const logout = await app.request('/api/v1/auth/logout', { method: 'POST' });
    expect(logout.status).toBe(200);
    expect(logout.headers.get('set-cookie') ?? '').toContain('marvis_session=');
  });

  it('rate-limits repeated login attempts', async () => {
    const auth: AuthService = {
      mode: 'password',
      cookieName: 'marvis_session',
      cookieSecure: false,
      tokenTtlSeconds: 60,
      authenticate: () => null,
      verifyPassword: () => true,
      issueToken: () => ({ token: 'token', expiresAt: Math.floor(Date.now() / 1000) + 60 }),
    };
    const app = createApp({ budget: fakeBudget(), auth });
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await app.request('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'x', client: 'cli' }),
      });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  });
});

describe('events endpoint', () => {
  it('rejects a missing or unsafe session_id', async () => {
    const app = createApp({ harness: fakeHarness(), budget: fakeBudget() });
    for (const url of ['/api/v1/events', '/api/v1/events?session_id=../bad']) {
      const res = await app.request(url);
      expect(res.status).toBe(400);
    }
  });

  it('replays frames after Last-Event-ID', async () => {
    const events = new SessionEventBus();
    const first = events.publish('sess-test', 'tick', { n: 1 });
    const target = events.publish('sess-test', 'turn.start', { turn_id: 'turn-1' });

    const app = createApp({ harness: fakeHarness(), budget: fakeBudget(), events });
    const res = await app.request('/api/v1/events?session_id=sess-test', {
      headers: { 'last-event-id': first.id },
    });

    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('event: turn.start')) {
      const chunk = await reader?.read();
      if (chunk === undefined || chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    await reader?.cancel();

    expect(text).toContain('event: ready');
    expect(text).toContain('"mode":"replay"');
    expect(text).toContain('"active_turn_id":null');
    expect(text).toContain('event: turn.start');
    expect(text).toContain(target.id);
  });

  it('replays the whole ring on replay=all for send-then-connect clients', async () => {
    const events = new SessionEventBus();
    const target = events.publish('sess-test', 'turn.start', { turn_id: 'turn-1' });

    const app = createApp({ harness: fakeHarness(), budget: fakeBudget(), events });
    const res = await app.request('/api/v1/events?session_id=sess-test&replay=all');

    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('event: turn.start')) {
      const chunk = await reader?.read();
      if (chunk === undefined || chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    await reader?.cancel();

    expect(text).toContain('"mode":"replay"');
    expect(text).toContain('event: turn.start');
    expect(text).toContain(target.id);
  });

  it('asks for a resync when the id is outside the ring', async () => {
    const events = new SessionEventBus();
    events.publish('sess-test', 'tick', { n: 1 });

    const app = createApp({ harness: fakeHarness(), budget: fakeBudget(), events });
    const res = await app.request('/api/v1/events?session_id=sess-test', {
      headers: { 'last-event-id': 'g:sess-test:stale-epoch:999' },
    });

    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('event: resync')) {
      const chunk = await reader?.read();
      if (chunk === undefined || chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    await reader?.cancel();

    expect(text).toContain('"mode":"resync"');
    expect(text).toContain('"reason":"history_gap"');
  });

  it('reports an active turn in ready so a reconnecting client can cancel it', async () => {
    const events = new SessionEventBus();
    const turns = new TurnRegistry();
    const turn = turns.start('sess-test');

    const app = createApp({ harness: fakeHarness(), budget: fakeBudget(), events, turns });
    const res = await app.request('/api/v1/events?session_id=sess-test');

    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('event: ready')) {
      const chunk = await reader?.read();
      if (chunk === undefined || chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    await reader?.cancel();

    expect(text).toContain(`"active_turn_id":"${turn.turnId}"`);
  });
});

describe('request logging', () => {
  it('logs one structured line per request and echoes the client request id', async () => {
    const { logger, entries } = captureLogger();
    const app = createApp({ budget: fakeBudget(), logger, webDist: null });

    const res = await app.request('/api/v1/health', {
      headers: { 'x-request-id': 'req-test-1' },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('x-request-id')).toBe('req-test-1');
    const request = entries.find((entry) => entry.message === 'request');
    expect(request?.fields).toMatchObject({
      request_id: 'req-test-1',
      method: 'GET',
      path: '/api/v1/health',
      status: 200,
    });
    expect(typeof request?.fields.duration_ms).toBe('number');
  });

  it('replaces an unsafe client request id with a generated one', async () => {
    const { logger, entries } = captureLogger();
    const app = createApp({ budget: fakeBudget(), logger, webDist: null });

    const res = await app.request('/api/v1/health', {
      headers: { 'x-request-id': 'bad id!' },
    });

    const id = res.headers.get('x-request-id');
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(entries.find((entry) => entry.message === 'request')?.fields.request_id).toBe(id);
  });

  it('returns 500 with the request id and logs the error stack', async () => {
    const { logger, entries } = captureLogger();
    const sessions = new SqliteSessionRepository(':memory:');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-app-usage-error-'));
    sessions.replaceUsageDaily = async () => {
      throw new Error('boom');
    };
    try {
      const app = createApp({
        budget: fakeBudget(),
        sessions,
        logger,
        dshHome: dir,
        webDist: null,
      });
      const res = await app.request('/api/v1/usage');

      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: string; request_id: string };
      expect(body.error).toBe('internal_error');
      expect(body.request_id).toBe(res.headers.get('x-request-id'));

      const failure = entries.find((entry) => entry.message === 'request failed');
      if (failure === undefined) {
        throw new Error('missing request failed log');
      }
      expect(failure.fields.request_id).toBe(body.request_id);
      expect((failure.fields.err as Error).message).toBe('boom');
    } finally {
      await sessions.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('usage endpoint', () => {
  it('rebuilds usage_daily from dsh logs and returns daily rows plus totals', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-app-usage-'));
    const sessionDir = path.join(dir, 'sessions', 's1');
    fs.mkdirSync(sessionDir, { recursive: true });
    const time = Date.now();
    fs.writeFileSync(
      path.join(sessionDir, 'session.v4.jsonl'),
      JSON.stringify({
        type: 'assistant/message',
        time,
        data: { usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 } },
      }),
    );

    const sessions = new SqliteSessionRepository(':memory:');
    try {
      const app = createApp({ budget: fakeBudget(), sessions, dshHome: dir, webDist: null });
      const res = await app.request('/api/v1/usage?days=2');

      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        days: Array<Record<string, unknown>>;
        totals: Record<string, unknown>;
      };
      expect(body.days).toEqual([
        {
          day: localDayKey(time),
          requests: 1,
          input_tokens: 12,
          output_tokens: 5,
          cost_usd: null,
        },
      ]);
      expect(body.totals).toEqual({
        requests: 1,
        input_tokens: 12,
        output_tokens: 5,
        cost_usd: null,
      });

      const invalid = await app.request('/api/v1/usage?days=0');
      expect(invalid.status).toBe(400);
      await expect(invalid.json()).resolves.toEqual({ error: 'invalid_request' });
    } finally {
      await sessions.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires authentication in password mode', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-app-usage-auth-'));
    const sessions = new SqliteSessionRepository(':memory:');
    try {
      const app = createApp({
        budget: fakeBudget(),
        sessions,
        auth: passwordAuth(),
        dshHome: dir,
        webDist: null,
      });

      const unauthorized = await app.request('/api/v1/usage');
      expect(unauthorized.status).toBe(401);

      const login = await app.request('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: AUTH_PASSWORD, client: 'cli' }),
      });
      const { token } = (await login.json()) as { token: string };

      const allowed = await app.request('/api/v1/usage', {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(allowed.status).toBe(200);
    } finally {
      await sessions.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
