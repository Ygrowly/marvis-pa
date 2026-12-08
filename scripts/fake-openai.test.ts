import { afterEach, describe, expect, it } from 'vitest';
import {
  buildFakeExtractOutput,
  type FakeOpenAiServer,
  requestMessageTexts,
  startFakeOpenAi,
} from './fake-openai.js';

let server: FakeOpenAiServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe('fake OpenAI-compatible provider', () => {
  it('streams agent replies as SSE with text, finish reason and usage', async () => {
    server = await startFakeOpenAi();
    const response = await fetch(`${server.url}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-model',
        stream: true,
        messages: [{ role: 'user', content: '你好' }],
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const text = await response.text();
    expect(text).toContain('"content":"fake provider reply #1"');
    expect(text).toContain('"finish_reason":"stop"');
    expect(text).toContain('"usage"');
    expect(text).toContain('data: [DONE]');
    expect(server.requests).toEqual([
      expect.objectContaining({ kind: 'agent', body: expect.objectContaining({ stream: true }) }),
    ]);
  });

  it('answers an extraction prompt with the JSON memory contract', async () => {
    server = await startFakeOpenAi();
    const response = await fetch(`${server.url}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'fake-extract-model',
        messages: [
          { role: 'system', content: '你是 Marvis 的记忆抽取器。只输出 JSON。' },
          { role: 'user', content: '[sess-e2e:4] user: 我每周日早上都会去公园跑步。' },
        ],
      }),
    });

    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    const content = payload.choices[0]?.message.content ?? '';
    const output = JSON.parse(content) as {
      memories: Array<{
        kind: string;
        origin: string;
        source_event_ids: string[];
        content: string;
      }>;
      skipped: string[];
    };
    expect(output.memories).toHaveLength(1);
    expect(output.memories[0]).toMatchObject({
      kind: 'preference',
      origin: 'inferred',
      source_event_ids: ['sess-e2e:4'],
    });
    expect(output.memories[0]?.content).toContain('每周日早上都会去公园跑步');
    expect(server.requests[0]?.kind).toBe('extract');
  });

  it('rejects any other chat-completions request', async () => {
    server = await startFakeOpenAi();
    const response = await fetch(`${server.url}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'other',
        messages: [{ role: 'system', content: 'mastery generator' }],
      }),
    });
    expect(response.status).toBe(400);
    expect(server.requests).toHaveLength(0);
  });

  it('builds no candidate without a user source ref', () => {
    expect(buildFakeExtractOutput('## 会话片段\n[assistant] no ref')).toEqual({
      memories: [],
      skipped: ['no user source in prompt'],
    });
  });

  it('pins observed_at with the injected clock', () => {
    const output = buildFakeExtractOutput(
      '[sess-e2e:4] user: 我每周日早上都会去公园跑步。',
      Date.UTC(2026, 11, 8, 12),
    );
    expect(output.memories[0]?.observed_at).toBe('2026-12-08');
  });

  it('exposes request message text for assertions', () => {
    expect(
      requestMessageTexts({
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: [{ type: 'text', text: 'hello' }] },
          { role: 'assistant', content: 'world' },
        ],
      }),
    ).toEqual(['sys', 'hello', 'world']);
  });
});
