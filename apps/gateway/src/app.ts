import type { HarnessNotification } from '@deepseek-ai/dsh-sdk-client';
import { type Context, Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { type ChatHarness, type ChatResult, createHarness, extractFailure } from './harness.js';

type RpcRequest = {
  id?: string;
  method?: string;
  params?: unknown;
};

type ChatBody = {
  text: string;
  sessionId?: string;
};

type AppOptions = {
  harness?: ChatHarness;
};

export function createApp(options: AppOptions = {}) {
  const harness = options.harness ?? createHarness();
  const app = new Hono();

  app.get('/api/v1/health', (c) =>
    c.json({ ok: true, service: 'marvis-gateway', version: '0.0.0' }),
  );

  app.post('/api/v1/rpc', async (c) => {
    let body: RpcRequest | null = null;
    try {
      body = await c.req.json<RpcRequest>();
    } catch {
      body = null;
    }

    if (!body || typeof body.method !== 'string' || body.method.length === 0) {
      return c.json({ error: 'invalid_request' }, 400);
    }

    return c.json({
      id: body.id ?? null,
      ok: true,
      method: body.method,
      echoed: body.params ?? null,
    });
  });

  app.post('/api/v1/chat', async (c) => {
    const body = await readChatBody(c);
    if (!body) {
      return c.json({ error: 'invalid_request' }, 400);
    }

    try {
      const result = await harness.session(body.sessionId).run(body.text);
      const failure = result.notifications
        .map((notification) => extractFailure(notification))
        .find((message): message is string => message !== null);

      if (failure || result.finishReason === 'error') {
        return c.json({ error: 'harness_error', message: failure ?? 'model turn failed' }, 502);
      }

      return c.json(toChatResult(result));
    } catch (error) {
      return c.json({ error: 'harness_error', message: errorMessage(error) }, 502);
    }
  });

  app.post('/api/v1/chat/stream', async (c) => {
    const body = await readChatBody(c);
    if (!body) {
      return c.json({ error: 'invalid_request' }, 400);
    }

    return streamSSE(c, async (stream) => {
      let aborted = false;
      let failure: string | null = null;
      const writes: Promise<void>[] = [];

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

      try {
        const session = harness.session(body.sessionId);
        notify('session', { sessionId: session.id });

        const result = await session.run(body.text, {
          onNotification: (notification: HarnessNotification) => {
            failure ??= extractFailure(notification);
            notify('notification', notification);
          },
        });

        await Promise.all(writes);
        if (!aborted) {
          if (failure || result.finishReason === 'error') {
            await stream.writeSSE({
              event: 'error',
              data: JSON.stringify({
                error: 'harness_error',
                message: failure ?? 'model turn failed',
              }),
            });
          } else {
            await stream.writeSSE({ event: 'done', data: JSON.stringify(toChatResult(result)) });
          }
        }
      } catch (error) {
        await Promise.allSettled(writes);
        if (!aborted) {
          await stream.writeSSE({
            event: 'error',
            data: JSON.stringify({ error: 'harness_error', message: errorMessage(error) }),
          });
        }
      }
    });
  });

  app.get('/api/v1/events', (c) =>
    streamSSE(c, async (stream) => {
      let n = 0;
      const timer = setInterval(() => {
        void stream.writeSSE({ event: 'tick', data: JSON.stringify({ n: n++ }) });
      }, 1000);

      stream.onAbort(() => clearInterval(timer));

      await stream.writeSSE({ event: 'ready', data: JSON.stringify({ ok: true }) });
      await new Promise<void>((resolve) => {
        stream.onAbort(resolve);
      });
    }),
  );

  return app;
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

  const { text, sessionId } = value as { text?: unknown; sessionId?: unknown };
  if (typeof text !== 'string' || text.trim().length === 0) {
    return null;
  }
  if (sessionId !== undefined && typeof sessionId !== 'string') {
    return null;
  }

  return sessionId ? { text, sessionId } : { text };
}

function toChatResult(result: {
  sessionId: string;
  finalResponse: string;
  finishReason: string | null;
}): ChatResult {
  return {
    sessionId: result.sessionId,
    finalResponse: result.finalResponse,
    finishReason: result.finishReason,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
