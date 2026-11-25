import type { HarnessNotification } from '@deepseek-ai/dsh-sdk-client';
import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';
import { type ChatHarness, extractFailure } from './harness.js';

function fakeHarness(): ChatHarness {
  return {
    session(sessionId = 'sess-test') {
      return {
        id: sessionId,
        run: async (input, options) => {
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
    const res = await createApp().request('/api/v1/health');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      ok: true,
      service: 'marvis-gateway',
    });
  });

  it('echoes rpc params', async () => {
    const res = await createApp().request('/api/v1/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'req-1', method: 'echo', params: { text: 'hi' } }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      id: 'req-1',
      ok: true,
      method: 'echo',
      echoed: { text: 'hi' },
    });
  });

  it('rejects a request without method', async () => {
    const res = await createApp().request('/api/v1/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'req-2' }),
    });
    expect(res.status).toBe(400);
  });

  it('runs a chat through the injected harness', async () => {
    const app = createApp({ harness: fakeHarness() });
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

  it('rejects an empty chat prompt', async () => {
    const res = await createApp({ harness: fakeHarness() }).request('/api/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '  ' }),
    });

    expect(res.status).toBe(400);
  });

  it('streams session, notifications, and the final result', async () => {
    const app = createApp({ harness: fakeHarness() });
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
    const res = await createApp({ harness: failingHarness() }).request('/api/v1/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });

    expect(res.status).toBe(502);
    await expect(res.json()).resolves.toEqual({
      error: 'harness_error',
      message: 'missing key',
    });
  });

  it('streams a harness error for a failed model attempt', async () => {
    const res = await createApp({ harness: failingHarness() }).request('/api/v1/chat/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('event: error');
    expect(text).toContain('missing key');
    expect(text).not.toContain('event: done');
  });
});
