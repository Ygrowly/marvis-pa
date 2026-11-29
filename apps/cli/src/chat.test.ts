import { describe, expect, it, vi } from 'vitest';
import { type ChatClient, type ChatOptions, parseChatArgs, runChat } from './chat.js';
import {
  type EventStream,
  type EventStreamOptions,
  GatewayError,
  RpcError,
  type SseFrame,
} from './client.js';

interface RpcCall {
  readonly method: string;
  readonly params?: unknown;
}

interface OpenCall {
  readonly sessionId: string;
  readonly options?: EventStreamOptions;
}

function frame(event: string, data: unknown, id?: string): SseFrame {
  return { event, data, ...(id === undefined ? {} : { id }) };
}

function ready(): SseFrame {
  return frame('ready', { mode: 'live' });
}

function framesFrom(items: readonly SseFrame[]): AsyncGenerator<SseFrame> {
  return (async function* () {
    for (const item of items) {
      yield item;
    }
  })();
}

function streamOf(frames: AsyncGenerator<SseFrame>): EventStream {
  return {
    frames,
    close: async () => {
      await frames.return(undefined);
    },
  };
}

function fakeClient(handlers: {
  readonly rpc?: (method: string, params?: unknown) => unknown;
  readonly streams?: ReadonlyArray<EventStream | (() => EventStream)>;
}): ChatClient & {
  readonly rpcCalls: RpcCall[];
  readonly openCalls: OpenCall[];
  readonly order: string[];
} {
  const rpcCalls: RpcCall[] = [];
  const openCalls: OpenCall[] = [];
  const order: string[] = [];
  let streamIndex = 0;

  return {
    rpcCalls,
    openCalls,
    order,
    async rpc<T = unknown>(method: string, params?: unknown): Promise<T> {
      order.push(`rpc:${method}`);
      rpcCalls.push({ method, params });
      if (handlers.rpc === undefined) {
        throw new RpcError(-32601, 'Method not found');
      }
      return (await handlers.rpc(method, params)) as T;
    },
    async openEvents(sessionId: string, options?: EventStreamOptions): Promise<EventStream> {
      order.push(`open:${sessionId}`);
      openCalls.push({ sessionId, options });
      const next = handlers.streams?.[streamIndex];
      streamIndex += 1;
      if (next === undefined) {
        throw new GatewayError('no stream configured');
      }
      return typeof next === 'function' ? next() : next;
    },
  };
}

function chatOptions(overrides: Partial<ChatOptions> = {}): ChatOptions {
  return { text: 'hi', clientMsgId: 'cm-1', ...overrides };
}

function chatIo(
  overrides: {
    readonly out?: (text: string) => void;
    readonly err?: (text: string) => void;
    readonly signal?: AbortSignal;
  } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (text: string) => {
        out.push(text);
        overrides.out?.(text);
      },
      err: (text: string) => {
        err.push(text);
        overrides.err?.(text);
      },
      reconnectDelayMs: 0,
      ...(overrides.signal === undefined ? {} : { signal: overrides.signal }),
    },
  };
}

describe('parseChatArgs', () => {
  it('joins text and parses session, budget and client message id', () => {
    expect(
      parseChatArgs([
        '--session',
        's1',
        '--client-msg-id',
        'cm-1',
        '--extra-steps',
        '4',
        '--extra-tokens',
        '1000',
        'keep',
        'going',
      ]),
    ).toEqual({
      text: 'keep going',
      sessionId: 's1',
      clientMsgId: 'cm-1',
      extraBudget: { steps: 4, tokens: 1000 },
    });
  });

  it('rejects unknown options and invalid values', () => {
    expect(parseChatArgs(['--nope', 'hi'])).toContain('unknown option');
    expect(parseChatArgs(['--session'])).toContain('missing value');
    expect(parseChatArgs(['--client-msg-id', 'bad id', 'hi'])).toContain('safe characters');
    expect(parseChatArgs(['--extra-minutes', '0', 'hi'])).toContain('positive integer');
    expect(parseChatArgs([])).toContain('usage: marvis chat');
  });
});

describe('runChat', () => {
  it('subscribes before sending for an existing session', async () => {
    const client = fakeClient({
      rpc: (method) => {
        if (method === 'chat.send') {
          return { turn_id: 'turn-1', session_id: 'sess-1' };
        }
        throw new RpcError(-32601, 'unexpected');
      },
      streams: [
        streamOf(
          framesFrom([
            ready(),
            frame('turn.start', { turn_id: 'turn-1' }),
            frame('message.done', { turn_id: 'turn-1', text: 'hello' }, 'd:sess-1:3'),
            frame('turn.end', { turn_id: 'turn-1', status: 'ok' }, 'g:sess-1:epoch:4'),
          ]),
        ),
      ],
    });
    const { io, out, err } = chatIo();

    await expect(runChat(client, chatOptions({ sessionId: 'sess-1' }), io)).resolves.toBe(0);

    expect(client.order).toEqual(['open:sess-1', 'rpc:chat.send']);
    expect(client.openCalls[0]?.options?.replayAll).toBeUndefined();
    expect(client.rpcCalls[0]?.params).toMatchObject({
      text: 'hi',
      session_id: 'sess-1',
      client_msg_id: 'cm-1',
    });
    expect(out).toEqual(['hello\n']);
    expect(err.join('\n')).toContain('session sess-1  turn turn-1');
  });

  it('times out when the event stream never becomes ready', async () => {
    vi.useFakeTimers();
    try {
      const client = fakeClient({
        streams: [
          {
            frames: (async function* () {
              await new Promise<never>(() => {});
            })(),
            close: async () => {},
          },
        ],
      });
      const { io, err } = chatIo();

      const outcome = runChat(client, chatOptions({ sessionId: 'sess-1' }), io);
      await vi.advanceTimersByTimeAsync(15_000);

      await expect(outcome).resolves.toBe(1);
      expect(err.join('\n')).toContain('did not become ready');
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends first for a new session, then replay-connects with the new id', async () => {
    const client = fakeClient({
      rpc: () => ({ turn_id: 'turn-2', session_id: 'sess-new' }),
      streams: [
        streamOf(
          framesFrom([
            ready(),
            frame('message.done', { turn_id: 'turn-2', text: 'created' }, 'd:sess-new:2'),
            frame('turn.end', { turn_id: 'turn-2', status: 'ok' }),
          ]),
        ),
      ],
    });
    const { io, out } = chatIo();

    await expect(runChat(client, chatOptions(), io)).resolves.toBe(0);

    expect(client.order).toEqual(['rpc:chat.send', 'open:sess-new']);
    expect(client.openCalls[0]?.options?.replayAll).toBe(true);
    expect(client.rpcCalls[0]?.params).not.toHaveProperty('session_id');
    expect(out).toEqual(['created\n']);
  });

  it('replays a ring when the gateway reports a replayed send', async () => {
    const client = fakeClient({
      rpc: () => ({ turn_id: 'turn-1', session_id: 'sess-1', replayed: true }),
      streams: [
        streamOf(framesFrom([ready()])),
        streamOf(
          framesFrom([
            ready(),
            frame('message.done', { turn_id: 'turn-1', text: 'late' }, 'd:sess-1:1'),
            frame('turn.end', { turn_id: 'turn-1', status: 'ok' }),
          ]),
        ),
      ],
    });
    const { io, out } = chatIo();

    await expect(runChat(client, chatOptions({ sessionId: 'sess-1' }), io)).resolves.toBe(0);

    expect(client.order).toEqual(['open:sess-1', 'rpc:chat.send', 'open:sess-1']);
    expect(client.openCalls[1]?.options?.replayAll).toBe(true);
    expect(out).toEqual(['late\n']);
  });

  it('maps a budget terminal to exit 3 and keeps the hint', async () => {
    const client = fakeClient({
      rpc: () => ({ turn_id: 'turn-1', session_id: 'sess-1' }),
      streams: [
        streamOf(
          framesFrom([
            ready(),
            frame('budget.exceeded', { hint: 'daily token budget reached' }),
            frame('turn.end', { turn_id: 'turn-1', status: 'budget' }),
          ]),
        ),
      ],
    });
    const { io, err } = chatIo();

    await expect(runChat(client, chatOptions({ sessionId: 'sess-1' }), io)).resolves.toBe(3);
    expect(err.join('\n')).toContain('daily token budget reached');
  });

  it('maps an error terminal to exit 1 without printing the same message twice', async () => {
    const client = fakeClient({
      rpc: () => ({ turn_id: 'turn-1', session_id: 'sess-1' }),
      streams: [
        streamOf(
          framesFrom([
            ready(),
            frame('error', { turn_id: 'turn-1', code: 'turn_failed', message: 'boom' }),
            frame('turn.end', {
              turn_id: 'turn-1',
              status: 'error',
              code: 'turn_failed',
              message: 'boom',
            }),
          ]),
        ),
      ],
    });
    const { io, err } = chatIo();

    await expect(runChat(client, chatOptions({ sessionId: 'sess-1' }), io)).resolves.toBe(1);
    expect(err.filter((line) => line === 'error: boom')).toHaveLength(1);
  });

  it('maps a cancelled terminal to exit 130', async () => {
    const client = fakeClient({
      rpc: () => ({ turn_id: 'turn-1', session_id: 'sess-1' }),
      streams: [
        streamOf(
          framesFrom([ready(), frame('turn.end', { turn_id: 'turn-1', status: 'cancelled' })]),
        ),
      ],
    });
    const { io, err } = chatIo();

    await expect(runChat(client, chatOptions({ sessionId: 'sess-1' }), io)).resolves.toBe(130);
    expect(err.join('\n')).toContain('turn cancelled');
  });

  it('reconnects with Last-Event-ID after a dropped stream', async () => {
    const first = (async function* () {
      yield ready();
      yield frame('message.done', { turn_id: 'turn-1', text: 'part' }, 'd:sess-1:2');
      throw new Error('socket hang up');
    })();
    const client = fakeClient({
      rpc: () => ({ turn_id: 'turn-1', session_id: 'sess-1' }),
      streams: [
        streamOf(first),
        streamOf(
          framesFrom([
            ready(),
            frame('message.done', { turn_id: 'turn-1', text: 'rest' }, 'd:sess-1:3'),
            frame('turn.end', { turn_id: 'turn-1', status: 'ok' }),
          ]),
        ),
      ],
    });
    const { io, out, err } = chatIo();

    await expect(runChat(client, chatOptions({ sessionId: 'sess-1' }), io)).resolves.toBe(0);

    expect(client.openCalls[1]?.options).toMatchObject({
      lastEventId: 'd:sess-1:2',
      replayAll: false,
    });
    expect(out).toEqual(['part\n', 'rest\n']);
    expect(err.join('\n')).toContain('reconnecting (1/3)');
  });

  it('recovers the transcript after a resync gap', async () => {
    const client = fakeClient({
      rpc: (method) => {
        if (method === 'chat.send') {
          return { turn_id: 'turn-1', session_id: 'sess-1' };
        }
        if (method === 'session.history') {
          return {
            session_id: 'sess-1',
            messages: [{ role: 'assistant', text: 'recovered', seq: 5 }],
            last_seq: 5,
          };
        }
        throw new RpcError(-32601, 'unexpected');
      },
      streams: [
        streamOf(
          framesFrom([
            ready(),
            frame('resync', { reason: 'history_gap' }),
            frame('turn.end', { turn_id: 'turn-1', status: 'ok' }),
          ]),
        ),
      ],
    });
    const { io, out, err } = chatIo();

    await expect(runChat(client, chatOptions({ sessionId: 'sess-1' }), io)).resolves.toBe(0);

    expect(client.rpcCalls.map((call) => call.method)).toContain('session.history');
    expect(out).toEqual(['recovered\n']);
    expect(err.join('\n')).toContain('event history gap');
  });

  it('does not reprint live messages already covered by the resync history', async () => {
    const client = fakeClient({
      rpc: (method) => {
        if (method === 'chat.send') {
          return { turn_id: 'turn-1', session_id: 'sess-1' };
        }
        if (method === 'session.history') {
          return {
            session_id: 'sess-1',
            messages: [{ role: 'assistant', text: 'recovered', seq: 5 }],
            last_seq: 5,
          };
        }
        throw new RpcError(-32601, 'unexpected');
      },
      streams: [
        streamOf(
          framesFrom([
            ready(),
            frame('resync', { reason: 'history_gap' }),
            frame('message.done', { turn_id: 'turn-1', text: 'recovered' }, 'd:sess-1:5'),
            frame('message.done', { turn_id: 'turn-1', text: 'new' }, 'd:sess-1:6'),
            frame('turn.end', { turn_id: 'turn-1', status: 'ok' }, 'g:sess-1:epoch:7'),
          ]),
        ),
      ],
    });
    const { io, out } = chatIo();

    await expect(runChat(client, chatOptions({ sessionId: 'sess-1' }), io)).resolves.toBe(0);

    expect(out).toEqual(['recovered\n', 'new\n']);
  });

  it('reports a session-not-found send error', async () => {
    const client = fakeClient({
      rpc: () => {
        throw new RpcError(4004, 'Session not found', { session_id: 'sess-missing' });
      },
      streams: [streamOf(framesFrom([ready()]))],
    });
    const { io, err } = chatIo();

    await expect(runChat(client, chatOptions({ sessionId: 'sess-missing' }), io)).resolves.toBe(1);
    expect(err.join('\n')).toContain('session not found');
  });

  it('Ctrl-C aborts rendering but never sends chat.cancel', async () => {
    const controller = new AbortController();
    let printed!: () => void;
    const sawMessage = new Promise<void>((resolve) => {
      printed = resolve;
    });
    const stream = (async function* () {
      yield ready();
      yield frame('message.done', { turn_id: 'turn-1', text: 'working' }, 'd:sess-1:2');
      await new Promise<never>((_resolve, reject) => {
        const fail = () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        };
        if (controller.signal.aborted) {
          fail();
          return;
        }
        controller.signal.addEventListener('abort', fail, { once: true });
      });
    })();
    const client = fakeClient({
      rpc: () => ({ turn_id: 'turn-1', session_id: 'sess-1' }),
      streams: [streamOf(stream)],
    });
    const { io, out, err } = chatIo({
      signal: controller.signal,
      out: () => {
        printed();
      },
    });

    const running = runChat(client, chatOptions({ sessionId: 'sess-1' }), io);
    await sawMessage;
    controller.abort();

    await expect(running).resolves.toBe(130);
    expect(out).toEqual(['working\n']);
    expect(err.join('\n')).toContain('turn turn-1 is still running');
    expect(err.join('\n')).toContain('marvis cancel turn-1');
    expect(client.rpcCalls.some((call) => call.method === 'chat.cancel')).toBe(false);
  });

  it('ignores terminal frames from another turn when replaying the ring', async () => {
    const client = fakeClient({
      rpc: () => ({ turn_id: 'turn-2', session_id: 'sess-1' }),
      streams: [
        streamOf(
          framesFrom([
            ready(),
            frame('turn.end', { turn_id: 'turn-old', status: 'error', message: 'old' }),
            frame('message.done', { turn_id: 'turn-2', text: 'current' }, 'd:sess-1:8'),
            frame('turn.end', { turn_id: 'turn-2', status: 'ok' }),
          ]),
        ),
      ],
    });
    const { io, out, err } = chatIo();

    await expect(runChat(client, chatOptions({ sessionId: 'sess-1' }), io)).resolves.toBe(0);
    expect(out).toEqual(['current\n']);
    expect(err.join('\n')).not.toContain('error: old');
  });
});
