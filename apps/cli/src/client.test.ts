import { describe, expect, it, vi } from 'vitest';
import {
  GatewayClient,
  GatewayError,
  RpcError,
  type SseFrame,
  SseParser,
  UnauthorizedError,
} from './client.js';

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function sseResponse(text: string): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('GatewayClient RPC', () => {
  it('posts JSON-RPC with the bearer token and returns the result', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return json({ jsonrpc: '2.0', id: 'id', result: { ok: true } });
    };
    const client = new GatewayClient({
      baseUrl: 'http://gw/',
      token: 'token-1',
      fetchImpl,
    });

    await expect(client.rpc('session.list', { limit: 2 })).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://gw/api/v1/rpc');
    expect(new Headers(calls[0]?.init?.headers).get('authorization')).toBe('Bearer token-1');
    expect(JSON.parse(String(calls[0]?.init?.body))).toMatchObject({
      jsonrpc: '2.0',
      method: 'session.list',
      params: { limit: 2 },
    });
  });

  it('maps JSON-RPC errors and HTTP 401s to typed errors', async () => {
    const rpcClient = new GatewayClient({
      baseUrl: 'http://gw',
      fetchImpl: async () =>
        json({
          jsonrpc: '2.0',
          id: 'id',
          error: { code: 4004, message: 'Session not found', data: { session_id: 's1' } },
        }),
    });
    await expect(rpcClient.rpc('chat.send')).rejects.toMatchObject({
      name: 'RpcError',
      code: 4004,
      data: { session_id: 's1' },
    });
    await expect(rpcClient.rpc('chat.send')).rejects.toBeInstanceOf(RpcError);

    const unauthorized = new GatewayClient({
      baseUrl: 'http://gw',
      fetchImpl: async () => json({ error: 'unauthorized' }, 401),
    });
    await expect(unauthorized.rpc('session.list')).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('includes retry-after on HTTP errors', async () => {
    const client = new GatewayClient({
      baseUrl: 'http://gw',
      fetchImpl: async () => json({ error: 'rate_limited' }, 429, { 'retry-after': '5' }),
    });

    await expect(client.rpc('session.list')).rejects.toThrow(
      'gateway 429: rate_limited (retry after 5s)',
    );
    await expect(client.rpc('session.list')).rejects.toBeInstanceOf(GatewayError);
  });

  it('logs in with client=cli and returns the token', async () => {
    let body: unknown;
    const client = new GatewayClient({
      baseUrl: 'http://gw',
      fetchImpl: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return json({
          ok: true,
          mode: 'password',
          aud: 'cli',
          token: 'token-1',
          expires_at: '2026-12-31T00:00:00.000Z',
        });
      },
    });

    await expect(client.login('hunter2')).resolves.toEqual({
      mode: 'password',
      token: 'token-1',
      expiresAt: '2026-12-31T00:00:00.000Z',
    });
    expect(body).toEqual({ client: 'cli', password: 'hunter2' });
  });

  it('detects local mode through auth/me', async () => {
    const client = new GatewayClient({
      baseUrl: 'http://gw',
      fetchImpl: async () => json({ ok: true, mode: 'local', aud: 'local', via: 'local' }),
    });
    await expect(client.authMe()).resolves.toEqual({
      mode: 'local',
      aud: 'local',
      via: 'local',
    });
  });
});

describe('SSE parser', () => {
  it('parses events, ids, retry, comments and multi-line data', () => {
    const parser = new SseParser();
    const frames = parser.feed(
      ': comment\r\nid: 7\r\nevent: message.done\r\nretry: 3000\r\ndata: {"text":\r\ndata: "hi"}\r\n\r\n',
    );

    expect(frames).toEqual([
      {
        id: '7',
        event: 'message.done',
        retry: 3000,
        data: { text: 'hi' },
      },
    ]);
  });

  it('keeps invalid JSON as raw text and ignores comment-only blocks', () => {
    const parser = new SseParser();
    expect(parser.feed(': hello\n\n')).toEqual([]);
    expect(parser.feed('event: raw\ndata: not-json\n\n')).toEqual([
      { event: 'raw', data: 'not-json' },
    ]);
  });

  it('buffers a frame split across chunks', () => {
    const parser = new SseParser();
    expect(parser.feed('event: ti')).toEqual([]);
    expect(parser.feed('ck\ndata: 1')).toEqual([]);
    expect(parser.feed('\n\n')).toEqual([{ event: 'tick', data: 1 }]);
  });
});

describe('GatewayClient SSE', () => {
  it('opens the session stream with Last-Event-ID and replay=all', async () => {
    let url = '';
    let headers: Headers | undefined;
    const client = new GatewayClient({
      baseUrl: 'http://gw',
      token: 'token-1',
      fetchImpl: async (input, init) => {
        url = input;
        headers = new Headers(init?.headers);
        return sseResponse(
          'event: ready\ndata: {"mode":"live"}\n\n' +
            'id: d:sess-1:1\nevent: message.done\ndata: {"text":"hi"}\n\n',
        );
      },
    });

    const stream = await client.openEvents('sess-1', {
      lastEventId: 'g:sess-1:epoch:2',
      replayAll: true,
    });
    const frames: SseFrame[] = [];
    for await (const frame of stream.frames) {
      frames.push(frame);
    }

    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/api/v1/events');
    expect(parsed.searchParams.get('session_id')).toBe('sess-1');
    expect(parsed.searchParams.get('replay')).toBe('all');
    expect(headers?.get('last-event-id')).toBe('g:sess-1:epoch:2');
    expect(headers?.get('authorization')).toBe('Bearer token-1');
    expect(frames).toEqual([
      { event: 'ready', data: { mode: 'live' } },
      { id: 'd:sess-1:1', event: 'message.done', data: { text: 'hi' } },
    ]);
  });

  it('rejects an SSE response without a body', async () => {
    const client = new GatewayClient({
      baseUrl: 'http://gw',
      fetchImpl: async () => new Response(null, { status: 200 }),
    });
    await expect(client.openEvents('sess-1')).rejects.toThrow('no body');
  });
});

describe('GatewayClient request cancellation', () => {
  it('passes an abort signal to fetch', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.signal).toBe(controller.signal);
      return json({ jsonrpc: '2.0', id: 'id', result: null });
    });
    const client = new GatewayClient({ baseUrl: 'http://gw', fetchImpl });

    await client.rpc('session.list', undefined, controller.signal);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
