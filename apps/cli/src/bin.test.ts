import { describe, expect, it, vi } from 'vitest';
import { type ChatOptions, handleFrame, parseChatArgs, streamChat } from './bin.js';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function sse(frames: ReadonlyArray<readonly [string, unknown]>): string {
  return frames
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
}

/** Emit one chunk, then fail the read: a socket drop after the stream started. */
function interruptedBody(chunk: string): Response {
  const encoder = new TextEncoder();
  let pulled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!pulled) {
        pulled = true;
        controller.enqueue(encoder.encode(chunk));
        return;
      }
      controller.error(new Error('socket hang up'));
    },
  });
  return new Response(body, { status: 200 });
}

function recordingFetch(responses: ReadonlyArray<() => Response>): {
  fetchImpl: FetchLike;
  bodies: Array<Record<string, unknown>>;
} {
  const bodies: Array<Record<string, unknown>> = [];
  let call = 0;
  const fetchImpl: FetchLike = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const next = responses[Math.min(call, responses.length - 1)];
    call += 1;
    if (!next) {
      throw new Error('no response');
    }
    return next();
  };
  return { fetchImpl, bodies };
}

describe('parseChatArgs', () => {
  it('joins plain words into the prompt', () => {
    expect(parseChatArgs(['hello', 'world'])).toEqual({ text: 'hello world' });
  });

  it('parses the session and extra budget options', () => {
    expect(
      parseChatArgs([
        '--session',
        's1',
        '--extra-steps',
        '4',
        '--extra-minutes',
        '5',
        '--extra-tokens',
        '100000',
        'keep',
        'going',
      ]),
    ).toEqual({
      text: 'keep going',
      sessionId: 's1',
      extraBudget: { steps: 4, minutes: 5, tokens: 100_000 },
    });
  });

  it('rejects unknown options', () => {
    expect(parseChatArgs(['--nope', 'hi'])).toContain('unknown option');
  });

  it('rejects missing and non-positive option values', () => {
    expect(parseChatArgs(['--session'])).toContain('missing value');
    expect(parseChatArgs(['--extra-steps', '0', 'hi'])).toContain('positive integer');
    expect(parseChatArgs(['--extra-tokens', '1.5', 'hi'])).toContain('positive integer');
  });

  it('requires prompt text', () => {
    expect(parseChatArgs([])).toContain('usage: marvis chat');
  });
});

describe('handleFrame', () => {
  it('maps a budget_exceeded error to the budget outcome', () => {
    expect(
      handleFrame({
        event: 'error',
        data: { error: 'budget_exceeded', hint: 'Daily token budget reached.' },
      }),
    ).toEqual({ kind: 'budget', message: 'Daily token budget reached.' });
  });

  it('maps a budget.exceeded frame to the budget outcome', () => {
    expect(handleFrame({ event: 'budget.exceeded', data: { hint: 'start a new turn' } })).toEqual({
      kind: 'budget',
      message: 'start a new turn',
    });
  });

  it('keeps other errors as errors', () => {
    expect(handleFrame({ event: 'error', data: { message: 'missing key' } })).toEqual({
      kind: 'error',
      message: 'missing key',
    });
  });

  it('prints budget warnings without changing the outcome', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(
      handleFrame({
        event: 'budget.warning',
        data: { budget: 'tokens', used: 240_000, limit: 300_000 },
      }),
    ).toBeNull();
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('240000/300000'));
    spy.mockRestore();
  });
});

function chatOptions(overrides: Partial<ChatOptions> = {}): ChatOptions {
  return { text: 'hi', clientMsgId: 'cm-1', ...overrides };
}

describe('streamChat reconnect', () => {
  it('retries with the same clientMsgId and session after a transport drop', async () => {
    const { fetchImpl, bodies } = recordingFetch([
      () =>
        interruptedBody(
          sse([
            ['session', { sessionId: 'sess-1' }],
            [
              'notification',
              { method: 'session.event', params: { event: { type: 'step/start' } } },
            ],
          ]),
        ),
      () =>
        new Response(
          sse([
            ['session', { sessionId: 'sess-1' }],
            ['done', { finalResponse: 'recovered' }],
          ]),
          { status: 200 },
        ),
    ]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const code = await streamChat(chatOptions(), 'http://gw', fetchImpl);

    expect(code).toBe(0);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.clientMsgId).toBe('cm-1');
    expect(bodies[1]?.clientMsgId).toBe('cm-1');
    expect(bodies[1]?.sessionId).toBe('sess-1');
    expect(log).toHaveBeenCalledWith('\nrecovered');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('reconnecting'));

    log.mockRestore();
    error.mockRestore();
  });

  it('keeps a terminal frame that arrived before the socket dropped', async () => {
    const { fetchImpl, bodies } = recordingFetch([
      () =>
        interruptedBody(
          sse([
            ['session', { sessionId: 'sess-1' }],
            ['done', { finalResponse: 'complete' }],
          ]),
        ),
    ]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const code = await streamChat(chatOptions(), 'http://gw', fetchImpl);

    expect(code).toBe(0);
    expect(bodies).toHaveLength(1);
    expect(log).toHaveBeenCalledWith('\ncomplete');

    log.mockRestore();
  });

  it('gives up after the retry budget when every stream drops', async () => {
    const { fetchImpl, bodies } = recordingFetch([
      () => interruptedBody(sse([['session', { sessionId: 'sess-1' }]])),
    ]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const code = await streamChat(chatOptions(), 'http://gw', fetchImpl);

    expect(code).toBe(1);
    expect(bodies).toHaveLength(3);
    expect(error).toHaveBeenCalledWith('stream ended without a final result');

    log.mockRestore();
    error.mockRestore();
  });

  it('does not retry when the turn never started', async () => {
    const { fetchImpl, bodies } = recordingFetch([() => interruptedBody(': hello\n\n')]);

    await expect(streamChat(chatOptions(), 'http://gw', fetchImpl)).rejects.toThrow(
      'socket hang up',
    );
    expect(bodies).toHaveLength(1);
  });
});
