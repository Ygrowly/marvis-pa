import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

/**
 * Local OpenAI-compatible provider for session-level E2E tests.
 *
 * Two request shapes are served, matching the two callers in this repo:
 * - dsh's pi-ai agent loop always streams (`stream: true`), so it gets SSE.
 * - the gateway's extraction / mastery seam is a single non-streaming call; an
 *   extraction request is recognised by its system prompt and answered with the
 *   JSON contract `memory-extract.ts` parses.
 *
 * Nothing leaves the machine; no real API key is read or sent.
 */

export const EXTRACT_SYSTEM_MARKER = '记忆抽取器';

export type FakeRequestKind = 'agent' | 'extract';

export interface FakeChatMessage {
  readonly role?: string;
  readonly content?: unknown;
}

export interface FakeChatRequest {
  readonly model?: string;
  readonly stream?: boolean;
  readonly messages?: readonly FakeChatMessage[];
  readonly [key: string]: unknown;
}

export interface FakeCapturedRequest {
  readonly kind: FakeRequestKind;
  readonly body: FakeChatRequest;
  readonly at: number;
}

export interface FakeExtractMemory {
  readonly kind: 'preference';
  readonly content: string;
  readonly origin: 'inferred';
  readonly sensitivity: 'normal';
  readonly subject_type: null;
  readonly subject_id: null;
  readonly importance: number;
  readonly observed_at: string;
  readonly source_event_ids: readonly string[];
  readonly action: 'create';
  readonly target_memory_id: null;
  readonly reason: string;
}

export interface FakeExtractOutput {
  readonly memories: readonly FakeExtractMemory[];
  readonly skipped: readonly string[];
}

export interface FakeOpenAiServer {
  /** Base URL including `/v1`, ready for a profile `baseURL`. */
  readonly url: string;
  /** Every chat-completions request, in arrival order. */
  readonly requests: FakeCapturedRequest[];
  close(): Promise<void>;
}

export interface StartFakeOpenAiOptions {
  /** Injected clock so tests can pin `created` / `observed_at`. */
  readonly now?: () => number;
}

export async function startFakeOpenAi(
  options: StartFakeOpenAiOptions = {},
): Promise<FakeOpenAiServer> {
  const now = options.now ?? Date.now;
  const requests: FakeCapturedRequest[] = [];
  let agentTurns = 0;
  const server = createServer((request, response) => {
    // An aborted client / SSE stream emits 'error' on the response; without a
    // listener that uncaught error takes down the whole fake provider.
    request.on('error', () => {});
    response.on('error', () => {});
    void handle(request, response).catch(() => {
      if (response.headersSent) {
        // Headers are out (mid-SSE); a second head would corrupt the stream.
        response.destroy();
        return;
      }
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'fake provider handler failed' }));
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST' || request.url?.split('?')[0] !== '/v1/chat/completions') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'not found' }));
      return;
    }

    let body: FakeChatRequest;
    try {
      body = JSON.parse(await readBody(request)) as FakeChatRequest;
    } catch {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'invalid json' }));
      return;
    }

    if (body.stream === true) {
      requests.push({ kind: 'agent', body, at: now() });
      agentTurns += 1;
      respondAgentStream(response, body, `fake provider reply #${agentTurns}`, now());
      return;
    }

    if (findMessageText(body, 'system')?.includes(EXTRACT_SYSTEM_MARKER) === true) {
      requests.push({ kind: 'extract', body, at: now() });
      respondExtract(response, body, now());
      return;
    }

    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'unsupported request' }));
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('fake provider did not bind a TCP port');
  }

  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      });
    },
  };
}

/** The memory a fake extraction run proposes for one user message. */
export function buildFakeExtractOutput(
  userPrompt: string,
  nowMs: number = Date.now(),
): FakeExtractOutput {
  const source = /^\[([A-Za-z0-9._-]{1,200}):(\d+)\] user: (.+)$/mu.exec(userPrompt);
  if (source === null) {
    return { memories: [], skipped: ['no user source in prompt'] };
  }
  const [, sessionId, seq, text] = source;
  if (sessionId === undefined || seq === undefined || text === undefined) {
    return { memories: [], skipped: ['no user source in prompt'] };
  }
  return {
    memories: [
      {
        kind: 'preference',
        content: truncateContent(`用户自述：${oneLine(text)}`),
        // Inferred + preference deliberately stays a candidate, so the E2E
        // exercises user confirmation instead of the user_stated fast path.
        origin: 'inferred',
        sensitivity: 'normal',
        subject_type: null,
        subject_id: null,
        importance: 8,
        observed_at: new Date(nowMs).toISOString().slice(0, 10),
        source_event_ids: [`${sessionId}:${seq}`],
        action: 'create',
        target_memory_id: null,
        reason: 'fake provider E2E candidate',
      },
    ],
    skipped: [],
  };
}

/** Text a model-visible request carries, one entry per message. */
export function requestMessageTexts(body: FakeChatRequest): string[] {
  const texts: string[] = [];
  for (const message of body.messages ?? []) {
    const text = messageText(message.content);
    if (text.length > 0) {
      texts.push(text);
    }
  }
  return texts;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > 20 * 1024 * 1024) {
      throw new Error('request body too large');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function findMessageText(body: FakeChatRequest, role: string): string | null {
  for (const message of body.messages ?? []) {
    if (message.role === role) {
      return messageText(message.content);
    }
  }
  return null;
}

function messageText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part);
      continue;
    }
    if (typeof part === 'object' && part !== null) {
      const text = (part as { text?: unknown }).text;
      if (typeof text === 'string') {
        parts.push(text);
      }
    }
  }
  return parts.join('\n');
}

function respondAgentStream(
  response: ServerResponse,
  body: FakeChatRequest,
  reply: string,
  now: number,
): void {
  const id = `chatcmpl-fake-${now}`;
  const created = Math.floor(now / 1000);
  const model = typeof body.model === 'string' ? body.model : 'fake-model';
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  response.flushHeaders();
  writeChunk(response, {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }],
  });
  writeChunk(response, {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  });
  writeChunk(response, {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [],
    usage: {
      prompt_tokens: 1,
      completion_tokens: 1,
      total_tokens: 2,
    },
  });
  response.write('data: [DONE]\n\n');
  response.end();
}

function respondExtract(response: ServerResponse, body: FakeChatRequest, now: number): void {
  const output = buildFakeExtractOutput(findMessageText(body, 'user') ?? '', now);
  const model = typeof body.model === 'string' ? body.model : 'fake-extract-model';
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(
    JSON.stringify({
      id: `chatcmpl-fake-extract-${now}`,
      object: 'chat.completion',
      created: Math.floor(now / 1000),
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: JSON.stringify(output) },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
  );
}

function writeChunk(response: ServerResponse, payload: unknown): void {
  response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function truncateContent(text: string): string {
  const chars = [...text];
  return chars.length <= 200 ? text : `${chars.slice(0, 199).join('')}…`;
}
