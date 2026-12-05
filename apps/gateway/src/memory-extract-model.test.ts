import { describe, expect, it } from 'vitest';
import {
  createOpenAiExtractModel,
  ExtractModelError,
  extractModelFromEnv,
} from './memory-extract-model.js';

interface CapturedRequest {
  readonly url: string;
  readonly init: RequestInit;
}

function fakeFetch(
  response: Response | (() => Response),
  captured: CapturedRequest[] = [],
): typeof fetch {
  return async (input, init) => {
    captured.push({ url: String(input), init: init ?? {} });
    return typeof response === 'function' ? response() : response.clone();
  };
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('createOpenAiExtractModel', () => {
  it('sends a temperature-0 chat completion and returns the text', async () => {
    const captured: CapturedRequest[] = [];
    const model = createOpenAiExtractModel({
      baseUrl: 'https://provider.example/v1/',
      apiKey: 'test-key',
      model: 'cheap-model',
      fetch: fakeFetch(
        jsonResponse({
          model: 'cheap-model-2026',
          choices: [{ message: { content: '{"memories":[]}' } }],
        }),
        captured,
      ),
    });

    const result = await model.complete({ system: 'system prompt', user: 'user prompt' });

    expect(result).toEqual({ text: '{"memories":[]}', model: 'cheap-model-2026', costUsd: null });
    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe('https://provider.example/v1/chat/completions');
    expect(captured[0]?.init.method).toBe('POST');
    const headers = captured[0]?.init.headers as Record<string, string> | undefined;
    expect(headers?.authorization).toBe('Bearer test-key');
    expect(headers?.['x-opencode-session']).toMatch(/^[0-9a-f-]{36}$/);
    const body = JSON.parse(String(captured[0]?.init.body)) as {
      model: string;
      temperature: number;
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.model).toBe('cheap-model');
    expect(body.temperature).toBe(0);
    expect(body.messages).toEqual([
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: 'user prompt' },
    ]);
    expect(model.name).toBe('cheap-model');
  });

  it('reports non-2xx responses without leaking the response body', async () => {
    const model = createOpenAiExtractModel({
      baseUrl: 'https://provider.example/v1',
      apiKey: 'test-key',
      model: 'cheap-model',
      fetch: fakeFetch(
        new Response('secret upstream detail', { status: 429, statusText: 'Too Many Requests' }),
      ),
    });

    await expect(model.complete({ system: 's', user: 'u' })).rejects.toThrow(
      'extract model HTTP 429',
    );
  });

  it('rejects a response without completion text', async () => {
    const model = createOpenAiExtractModel({
      baseUrl: 'https://provider.example/v1',
      apiKey: 'test-key',
      model: 'cheap-model',
      fetch: fakeFetch(jsonResponse({ choices: [{ message: { content: '   ' } }] })),
    });

    await expect(model.complete({ system: 's', user: 'u' })).rejects.toBeInstanceOf(
      ExtractModelError,
    );
  });

  it('rejects an invalid JSON response', async () => {
    const model = createOpenAiExtractModel({
      baseUrl: 'https://provider.example/v1',
      apiKey: 'test-key',
      model: 'cheap-model',
      fetch: fakeFetch(new Response('not json', { status: 200 })),
    });

    await expect(model.complete({ system: 's', user: 'u' })).rejects.toBeInstanceOf(
      ExtractModelError,
    );
  });
});

describe('extractModelFromEnv', () => {
  it('returns null when no provider key is configured', () => {
    expect(extractModelFromEnv({})).toBeNull();
  });

  it('defaults to the chat provider and allows overrides', () => {
    const fallback = extractModelFromEnv({ OPENCODE_API_KEY: 'key' });
    expect(fallback?.name).toBe('deepseek-v4.1-flash');

    const overridden = extractModelFromEnv({
      OPENCODE_API_KEY: 'key',
      MARVIS_EXTRACT_MODEL: 'cheaper-model',
    });
    expect(overridden?.name).toBe('cheaper-model');
  });
});
