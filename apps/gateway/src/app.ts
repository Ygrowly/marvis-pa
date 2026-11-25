import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';

type RpcRequest = {
  id?: string;
  method?: string;
  params?: unknown;
};

export function createApp() {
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
