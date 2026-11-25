import { describe, expect, it } from 'vitest';
import { createApp } from './app.js';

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
});
