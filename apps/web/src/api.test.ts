import { afterEach, describe, expect, it, vi } from 'vitest';
import { eventsUrl, getAuth, login, RpcError, rpc, sendChat, UnauthorizedError } from './api';

afterEach(() => {
  vi.unstubAllGlobals();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('api', () => {
  it('treats 401 from auth/me as signed out', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ error: 'unauthorized' }, 401)),
    );

    await expect(getAuth()).resolves.toBeNull();
  });

  it('parses local and password auth', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ ok: true, mode: 'local', aud: 'local', via: 'local' }))
      .mockResolvedValueOnce(json({ ok: true, mode: 'password', aud: 'web', via: 'cookie' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(getAuth()).resolves.toEqual({ mode: 'local', aud: 'local', via: 'local' });
    await expect(getAuth()).resolves.toEqual({
      mode: 'password',
      aud: 'web',
      via: 'cookie',
    });
  });

  it('sends JSON-RPC with the CSRF header and unwraps the result', async () => {
    const fetchMock = vi.fn(async (_input: string, _init?: RequestInit) =>
      json({ jsonrpc: '2.0', id: 'ignored', result: { sessions: [] } }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(rpc('session.list', { limit: 5 })).resolves.toEqual({ sessions: [] });

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('/api/v1/rpc');
    expect(init?.headers).toMatchObject({
      'content-type': 'application/json',
      'x-marvis-csrf': '1',
    });
    expect(JSON.parse(String(init?.body))).toMatchObject({
      jsonrpc: '2.0',
      method: 'session.list',
      params: { limit: 5 },
    });
  });

  it('maps JSON-RPC and HTTP errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({
          jsonrpc: '2.0',
          id: 'x',
          error: { code: 4090, message: 'Session busy', data: { session_id: 's1' } },
        }),
      ),
    );
    await expect(rpc('chat.send')).rejects.toMatchObject({
      name: 'RpcError',
      code: 4090,
      message: 'Session busy',
    });
    await expect(rpc('chat.send')).rejects.toBeInstanceOf(RpcError);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ error: 'unauthorized' }, 401)),
    );
    await expect(rpc('session.list')).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('logs in with client=web and then reads the cookie session', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ ok: true, mode: 'password', aud: 'web' }))
      .mockResolvedValueOnce(json({ ok: true, mode: 'password', aud: 'web', via: 'cookie' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(login('hunter2')).resolves.toEqual({
      mode: 'password',
      aud: 'web',
      via: 'cookie',
    });

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('/api/v1/auth/login');
    expect(JSON.parse(String(init?.body))).toEqual({ client: 'web', password: 'hunter2' });
  });

  it('explains when login succeeded but the cookie was not stored', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ ok: true, mode: 'password', aud: 'web' }))
      .mockResolvedValueOnce(json({ error: 'unauthorized' }, 401));
    vi.stubGlobal('fetch', fetchMock);

    await expect(login('hunter2')).rejects.toThrow(/AUTH_COOKIE_SECURE=false/);
  });

  it('builds the SSE URL and sends chat params', async () => {
    expect(eventsUrl('sess 1', true)).toBe('/api/v1/events?session_id=sess+1&replay=all');
    expect(eventsUrl('s1')).toBe('/api/v1/events?session_id=s1');

    const fetchMock = vi.fn(async (_input: string, _init?: RequestInit) =>
      json({ jsonrpc: '2.0', id: 'x', result: { turn_id: 't1', session_id: 's1' } }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(sendChat('hello', 's1', 'cm-1')).resolves.toEqual({
      turn_id: 't1',
      session_id: 's1',
    });
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({
      method: 'chat.send',
      params: { text: 'hello', session_id: 's1', client_msg_id: 'cm-1' },
    });
  });
});
