import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HarnessNotification, RunResult } from '@deepseek-ai/dsh-sdk-client';
import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { type AuthService, createAuthService, hashPassword } from './auth.js';
import {
  type BudgetDirective,
  BudgetExtraError,
  type ChatBudget,
  type SessionEventLike,
} from './budget.js';
import { SessionEventBus } from './event-bus.js';
import { type ChatHarness, extractFailure } from './harness.js';
import { SqliteSessionRepository } from './session-store.js';
import { TurnRegistry } from './turn-registry.js';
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

  it('hands run events to the session indexer without failing the turn', async () => {
    const event = {
      type: 'turn/end',
      time: 123,
      data: { turn: 1 },
    } as unknown as RunResult['events'][number];
    const seen: Array<{ sessionId: string; events: readonly SessionEventLike[] }> = [];
    const harness: ChatHarness = {
      session(sessionId = 'sess-test') {
        return {
          id: sessionId,
          run: async () => ({
            sessionId,
            finalResponse: 'ok',
            finishReason: 'stop',
            events: [event],
            notifications: [],
          }),
        };
      },
      close: async () => {},
    };

    const app = createApp({
      harness,
      budget: fakeBudget(),
      onTurnEvents: (sessionId, events) => {
        seen.push({ sessionId, events });
        throw new Error('index unavailable');
      },
    });
    const res = await app.request('/api/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi', sessionId: 'sess-index' }),
    });

    expect(res.status).toBe(200);
    expect(seen).toEqual([{ sessionId: 'sess-index', events: [event] }]);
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
