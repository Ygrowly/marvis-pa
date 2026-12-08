import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractGlobalOptions, run, usage } from './bin.js';
import type { FetchLike } from './client.js';
import { loadConfig, saveConfig } from './config.js';

const dirs: string[] = [];

function tempConfig(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-cli-bin-'));
  dirs.push(dir);
  return path.join(dir, 'marvis', 'config.json');
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sse(text: string): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(text));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

function collect() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { out: (text: string) => out.push(text), err: (text: string) => err.push(text) },
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('global options', () => {
  it('extracts --url and --config from any position', () => {
    expect(
      extractGlobalOptions(['chat', '--url', 'http://gw', '--config=cfg.json', 'hello', 'world']),
    ).toEqual({
      options: { url: 'http://gw', configPath: 'cfg.json' },
      args: ['chat', 'hello', 'world'],
      terminated: false,
    });
  });

  it('stops parsing after --', () => {
    expect(extractGlobalOptions(['chat', '--', '--url', 'literal'])).toEqual({
      options: {},
      args: ['chat', '--url', 'literal'],
      terminated: true,
    });
  });

  it('rejects missing values', () => {
    expect(extractGlobalOptions(['--url'])).toContain('missing value');
    expect(extractGlobalOptions(['--config'])).toContain('missing value');
  });
});

describe('run', () => {
  it('prints help without loading config or network', async () => {
    const { io, out } = collect();
    await expect(run(['help'], { ...io, env: { MARVIS_CONFIG: tempConfig() } })).resolves.toBe(0);
    expect(out.join('\n')).toBe(usage());
  });

  it('returns usage errors before touching the gateway', async () => {
    const env = { MARVIS_CONFIG: tempConfig() };
    const { io, err } = collect();
    await expect(run(['chat', '--help'], { ...io, env })).resolves.toBe(0);
    expect(err).toHaveLength(0);

    await expect(run(['--url'], { ...io, env })).resolves.toBe(2);
    await expect(run(['sessions', '--limit', '0'], { ...io, env })).resolves.toBe(2);
    await expect(run(['history'], { ...io, env })).resolves.toBe(2);
    await expect(run(['inbox', '--limit', '0'], { ...io, env })).resolves.toBe(2);
    await expect(
      run(['inbox', 'resume', '--until', '2026-12-10T00:00:00.000Z'], { ...io, env }),
    ).resolves.toBe(2);
    await expect(run(['nope'], { ...io, env })).resolves.toBe(2);
    await expect(run(['chat', '--', '--help'], { ...io, env })).resolves.toBe(2);
    expect(err.join('\n')).toContain('unknown command: nope');
  });

  it('dispatches inbox through the gateway', async () => {
    const { io, out } = collect();
    const fetchImpl: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { id?: string; method: string };
      expect(body.method).toBe('proactive.inbox');
      return json({
        jsonrpc: '2.0',
        id: body.id ?? 'id',
        result: { messages: [], pending_confirmation: 0, pending: [], paused_categories: [] },
      });
    };
    await expect(
      run(['inbox'], { ...io, env: { MARVIS_CONFIG: tempConfig() }, fetchImpl }),
    ).resolves.toBe(0);
    expect(out).toContain('inbox empty');
  });

  it('dispatches task pool commands through the gateway', async () => {
    const { io, out } = collect();
    const fetchImpl: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { id?: string; method: string };
      expect(body.method).toBe('dispatch.item_list');
      return json({ jsonrpc: '2.0', id: body.id ?? 'id', result: { items: [] } });
    };
    await expect(
      run(['dispatch', 'item-list'], { ...io, env: { MARVIS_CONFIG: tempConfig() }, fetchImpl }),
    ).resolves.toBe(0);
    expect(out).toContain('no dispatch items');
  });

  it('returns dispatch usage errors before touching the gateway', async () => {
    const env = { MARVIS_CONFIG: tempConfig() };
    const { io } = collect();
    await expect(run(['dispatch', 'plan-close', 'plan-1'], { ...io, env })).resolves.toBe(2);
    await expect(run(['dispatch', 'item-list', '--status', 'nope'], { ...io, env })).resolves.toBe(
      2,
    );
  });

  it('dispatches weekly review commands through the gateway', async () => {
    const { io, out } = collect();
    const fetchImpl: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { id?: string; method: string };
      expect(body.method).toBe('review.prepare');
      return json({
        jsonrpc: '2.0',
        id: body.id ?? 'id',
        result: {
          review: {
            id: 'review-1',
            week_start: '2026-12-05',
            week_end: '2026-12-11',
            status: 'draft',
            goal_snapshot: { goals: [] },
            stats: {
              dispatch: { plans: 0, items: { done: 0, partial: 0, missed: 0 } },
              mistakes: { open: 0 },
            },
            threshold_check: { checks: [] },
            errors: [],
            solutions: [],
            skip_reason: null,
            closed_at: null,
          },
        },
      });
    };
    await expect(
      run(['review', 'prepare', '--week', '2026-12-05'], {
        ...io,
        env: { MARVIS_CONFIG: tempConfig() },
        fetchImpl,
      }),
    ).resolves.toBe(0);
    expect(out.join('\n')).toContain('review 2026-12-05..2026-12-11 draft');
  });

  it('returns review usage errors before touching the gateway', async () => {
    const env = { MARVIS_CONFIG: tempConfig() };
    const { io } = collect();
    await expect(run(['review', 'get'], { ...io, env })).resolves.toBe(2);
    await expect(run(['review', 'update', 'review-1'], { ...io, env })).resolves.toBe(2);
    await expect(
      run(['review', 'mistake-add', '--type', 'careless'], { ...io, env }),
    ).resolves.toBe(2);
  });

  it('logs in to a local gateway without a token', async () => {
    const configPath = tempConfig();
    const { io, out } = collect();
    const fetchImpl: FetchLike = async (url) => {
      expect(url).toBe('http://127.0.0.1:8787/api/v1/auth/me');
      return json({ ok: true, mode: 'local', aud: 'local', via: 'local' });
    };

    await expect(
      run(['login'], { ...io, env: { MARVIS_CONFIG: configPath }, fetchImpl }),
    ).resolves.toBe(0);
    await expect(loadConfig(configPath)).resolves.toEqual({
      url: 'http://127.0.0.1:8787',
    });
    expect(out.join('\n')).toContain('local mode');
  });

  it('logs in with MARVIS_PASSWORD and never echoes the token', async () => {
    const configPath = tempConfig();
    const { io, out, err } = collect();
    let loginBody: unknown;
    const fetchImpl: FetchLike = async (url, init) => {
      if (url.endsWith('/auth/me')) {
        return json({ error: 'unauthorized' }, 401);
      }
      if (url.endsWith('/auth/login')) {
        loginBody = JSON.parse(String(init?.body));
        return json({
          ok: true,
          mode: 'password',
          aud: 'cli',
          token: 'super-secret-token',
          expires_at: '2026-12-31T00:00:00.000Z',
        });
      }
      throw new Error(`unexpected URL ${url}`);
    };

    await expect(
      run(['login'], {
        ...io,
        env: { MARVIS_CONFIG: configPath, MARVIS_PASSWORD: 'hunter2' },
        fetchImpl,
      }),
    ).resolves.toBe(0);

    expect(loginBody).toEqual({ client: 'cli', password: 'hunter2' });
    await expect(loadConfig(configPath)).resolves.toEqual({
      url: 'http://127.0.0.1:8787',
      token: 'super-secret-token',
    });
    expect(out.join('\n')).toContain('logged in');
    expect([...out, ...err].join('\n')).not.toContain('super-secret-token');
  });

  it('warns before sending credentials to a remote plaintext gateway', async () => {
    const configPath = tempConfig();
    const { io, err } = collect();
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith('/auth/me')) {
        return json({ error: 'unauthorized' }, 401);
      }
      if (url.endsWith('/auth/login')) {
        return json({
          ok: true,
          mode: 'password',
          aud: 'cli',
          token: 'remote-token',
          expires_at: '2026-12-31T00:00:00.000Z',
        });
      }
      throw new Error(`unexpected URL ${url}`);
    };

    await expect(
      run(['--url', 'http://192.0.2.1:8787', 'login'], {
        ...io,
        env: { MARVIS_CONFIG: configPath, MARVIS_PASSWORD: 'hunter2' },
        fetchImpl,
      }),
    ).resolves.toBe(0);

    expect(err.join('\n')).toContain('plaintext HTTP');
    expect(err.join('\n')).not.toContain('remote-token');
  });

  it('shows config without printing the token and clears it on logout', async () => {
    const configPath = tempConfig();
    await saveConfig({ url: 'https://gw.example', token: 'secret-token' }, configPath);
    const { io, out } = collect();

    await expect(
      run(['config', '--json'], { ...io, env: { MARVIS_CONFIG: configPath } }),
    ).resolves.toBe(0);
    const configJson = JSON.parse(out.join('\n')) as Record<string, unknown>;
    expect(configJson).toMatchObject({
      gateway: 'https://gw.example',
      token_set: true,
      token_used: true,
    });
    expect(JSON.stringify(configJson)).not.toContain('secret-token');

    await expect(run(['logout'], { ...io, env: { MARVIS_CONFIG: configPath } })).resolves.toBe(0);
    await expect(loadConfig(configPath)).resolves.toEqual({ url: 'https://gw.example' });
  });

  it('runs chat through JSON-RPC and the SSE stream', async () => {
    const configPath = tempConfig();
    const { io, out } = collect();
    const seen: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      seen.push(url);
      if (url.endsWith('/api/v1/rpc')) {
        const body = JSON.parse(String(init?.body)) as { method?: unknown };
        expect(body.method).toBe('chat.send');
        return json({
          jsonrpc: '2.0',
          id: 'id',
          result: { turn_id: 'turn-1', session_id: 'sess-new' },
        });
      }
      if (url.includes('/api/v1/events')) {
        const parsed = new URL(url);
        expect(parsed.searchParams.get('session_id')).toBe('sess-new');
        expect(parsed.searchParams.get('replay')).toBe('all');
        return sse(
          'event: ready\ndata: {"mode":"live"}\n\n' +
            'id: d:sess-new:2\nevent: message.done\ndata: {"turn_id":"turn-1","text":"hello from gateway"}\n\n' +
            'event: turn.end\ndata: {"turn_id":"turn-1","status":"ok"}\n\n',
        );
      }
      throw new Error(`unexpected URL ${url}`);
    };

    await expect(
      run(['chat', 'hello'], {
        ...io,
        env: { MARVIS_CONFIG: configPath, MARVIS_GATEWAY_URL: 'http://gw' },
        fetchImpl,
        reconnectDelayMs: 0,
      }),
    ).resolves.toBe(0);

    expect(out.join('\n')).toContain('hello from gateway');
    expect(seen[0]).toBe('http://gw/api/v1/rpc');
    expect(seen[1]).toContain('http://gw/api/v1/events');
  });

  it('lists sessions as a table and history as role blocks', async () => {
    const configPath = tempConfig();
    const { io, out } = collect();
    const fetchImpl: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === 'session.list') {
        return json({
          jsonrpc: '2.0',
          id: 'id',
          result: {
            sessions: [
              {
                id: 'sess-1',
                title: 'First session',
                status: 'active',
                last_event_at: '2026-01-01T00:00:00.000Z',
              },
            ],
          },
        });
      }
      if (body.method === 'session.history') {
        return json({
          jsonrpc: '2.0',
          id: 'id',
          result: {
            session_id: 'sess-1',
            messages: [
              { role: 'user', text: 'hello' },
              { role: 'assistant', text: 'hi' },
            ],
            last_seq: 2,
          },
        });
      }
      throw new Error('unexpected method');
    };
    const deps = {
      ...io,
      env: { MARVIS_CONFIG: configPath, MARVIS_GATEWAY_URL: 'http://gw' },
      fetchImpl,
    };

    await expect(run(['sessions'], deps)).resolves.toBe(0);
    expect(out.join('\n')).toContain('sess-1');
    expect(out.join('\n')).toContain('First session');

    out.length = 0;
    await expect(run(['history', 'sess-1'], deps)).resolves.toBe(0);
    expect(out.join('\n')).toContain('[user]\nhello');
    expect(out.join('\n')).toContain('[assistant]\nhi');
  });
});
