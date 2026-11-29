import { randomUUID } from 'node:crypto';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const RPC_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 15_000;

export class GatewayError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

export class UnauthorizedError extends GatewayError {
  constructor(message = 'unauthorized') {
    super(message, 401);
    this.name = 'UnauthorizedError';
  }
}

export class RpcError extends GatewayError {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

export interface LoginResult {
  readonly mode: 'local' | 'password';
  readonly token?: string;
  readonly expiresAt?: string;
}

export interface AuthMe {
  readonly mode: string;
  readonly aud: string;
  readonly via: string;
}

export interface SseFrame {
  readonly id?: string;
  readonly event: string;
  readonly data: unknown;
  readonly retry?: number;
}

export interface EventStreamOptions {
  readonly lastEventId?: string;
  readonly replayAll?: boolean;
  readonly signal?: AbortSignal;
}

export interface EventStream {
  readonly frames: AsyncGenerator<SseFrame>;
  close(): Promise<void>;
}

export interface GatewayClientOptions {
  readonly baseUrl: string;
  readonly token?: string;
  readonly fetchImpl?: FetchLike;
}

export class GatewayClient {
  readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly fetchImpl: FetchLike;

  constructor(options: GatewayClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async rpc<T = unknown>(
    method: string,
    params?: unknown,
    signal: AbortSignal = AbortSignal.timeout(RPC_TIMEOUT_MS),
  ): Promise<T> {
    const body = {
      jsonrpc: '2.0',
      id: randomUUID(),
      method,
      ...(params === undefined ? {} : { params }),
    };
    const res = await this.request('/api/v1/rpc', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      throw await httpError(res);
    }

    const payload: unknown = await res.json().catch(() => null);
    if (!isRecord(payload) || payload.jsonrpc !== '2.0') {
      throw new GatewayError('invalid JSON-RPC response');
    }
    if (isRecord(payload.error) && typeof payload.error.code === 'number') {
      throw new RpcError(
        payload.error.code,
        typeof payload.error.message === 'string' ? payload.error.message : 'RPC error',
        payload.error.data,
      );
    }
    if (!('result' in payload)) {
      throw new GatewayError('JSON-RPC response has no result');
    }
    return payload.result as T;
  }

  async authMe(): Promise<AuthMe> {
    const res = await this.request('/api/v1/auth/me', {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw await httpError(res);
    }
    const payload: unknown = await res.json().catch(() => null);
    if (!isRecord(payload) || typeof payload.mode !== 'string') {
      throw new GatewayError('invalid auth response');
    }
    return {
      mode: payload.mode,
      aud: typeof payload.aud === 'string' ? payload.aud : 'unknown',
      via: typeof payload.via === 'string' ? payload.via : 'unknown',
    };
  }

  async login(password?: string): Promise<LoginResult> {
    const res = await this.request('/api/v1/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        client: 'cli',
        ...(password === undefined ? {} : { password }),
      }),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw await httpError(res);
    }

    const payload: unknown = await res.json().catch(() => null);
    if (!isRecord(payload) || payload.ok !== true) {
      throw new GatewayError('invalid login response');
    }
    if (payload.mode === 'local') {
      return { mode: 'local' };
    }
    if (payload.mode !== 'password') {
      throw new GatewayError('invalid login response: unknown mode');
    }
    if (typeof payload.token !== 'string' || payload.token.length === 0) {
      throw new GatewayError('login response is missing a CLI token');
    }
    return {
      mode: 'password',
      token: payload.token,
      ...(typeof payload.expires_at === 'string' ? { expiresAt: payload.expires_at } : {}),
    };
  }

  async health(): Promise<unknown> {
    const res = await this.request('/api/v1/health', {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw await httpError(res);
    }
    return res.json();
  }

  /**
   * Open the per-session SSE stream. `fetch` resolves once the response headers
   * are in, so callers can send immediately; the chat command waits for `ready`
   * to know the subscription exists.
   */
  async openEvents(sessionId: string, options: EventStreamOptions = {}): Promise<EventStream> {
    const query = new URLSearchParams({ session_id: sessionId });
    if (options.replayAll === true) {
      query.set('replay', 'all');
    }
    const headers = new Headers({ accept: 'text/event-stream' });
    if (options.lastEventId !== undefined) {
      headers.set('last-event-id', options.lastEventId);
    }

    // Time out only the response headers. The stream itself has no total
    // deadline; the caller's signal still aborts the body after a reconnection.
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (options.signal?.aborted === true) {
      controller.abort();
    } else {
      options.signal?.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS);
    let res: Response;
    try {
      res = await this.request(`/api/v1/events?${query.toString()}`, {
        headers,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) {
        throw await httpError(res);
      }
      if (res.body === null) {
        throw new GatewayError('event stream has no body');
      }
    } catch (error) {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      throw error;
    }

    const reader = res.body.getReader();
    return {
      frames: readSseFrames(reader),
      close: async () => {
        options.signal?.removeEventListener('abort', onAbort);
        await reader.cancel().catch(() => {});
      },
    };
  }

  private async request(pathname: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.token !== undefined) {
      headers.set('authorization', `Bearer ${this.token}`);
    }
    return this.fetchImpl(`${this.baseUrl}${pathname}`, { ...init, headers });
  }
}

export class SseParser {
  private buffer = '';

  feed(chunk: string): SseFrame[] {
    this.buffer = `${this.buffer}${chunk}`.replaceAll('\r\n', '\n');
    const frames: SseFrame[] = [];

    while (true) {
      const boundary = this.buffer.indexOf('\n\n');
      if (boundary === -1) {
        break;
      }
      const block = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      const frame = parseBlock(block);
      if (frame !== null) {
        frames.push(frame);
      }
    }
    return frames;
  }
}

async function* readSseFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): AsyncGenerator<SseFrame> {
  const decoder = new TextDecoder();
  const parser = new SseParser();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      for (const frame of parser.feed(decoder.decode(value, { stream: true }))) {
        yield frame;
      }
    }
    for (const frame of parser.feed(decoder.decode())) {
      yield frame;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function parseBlock(block: string): SseFrame | null {
  let event = 'message';
  const data: string[] = [];
  let id: string | undefined;
  let retry: number | undefined;
  let sawField = false;

  for (const line of block.split('\n')) {
    if (line.length === 0 || line.startsWith(':')) {
      continue;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    switch (field) {
      case 'event':
        event = value;
        sawField = true;
        break;
      case 'data':
        data.push(value);
        sawField = true;
        break;
      case 'id':
        if (!value.includes('\0')) {
          id = value;
          sawField = true;
        }
        break;
      case 'retry': {
        const parsed = Number(value);
        if (Number.isSafeInteger(parsed) && parsed >= 0) {
          retry = parsed;
          sawField = true;
        }
        break;
      }
      default:
        break;
    }
  }

  if (!sawField) {
    return null;
  }

  const raw = data.join('\n');
  let parsed: unknown = raw;
  if (raw.length > 0) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Keep the raw text, matching the M0 CLI's tolerant behavior.
    }
  }

  return {
    ...(id === undefined ? {} : { id }),
    event,
    data: parsed,
    ...(retry === undefined ? {} : { retry }),
  };
}

async function httpError(res: Response): Promise<GatewayError> {
  const text = await res.text().catch(() => '');
  let detail = text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed) && typeof parsed.error === 'string') {
      detail = parsed.error;
    }
  } catch {
    // Keep the raw body.
  }

  const retryAfter = res.headers.get('retry-after');
  const suffix = retryAfter === null ? '' : ` (retry after ${retryAfter}s)`;
  const message =
    detail.length > 0
      ? `gateway ${res.status}: ${detail}${suffix}`
      : `gateway ${res.status}${suffix}`;
  return res.status === 401
    ? new UnauthorizedError(message)
    : new GatewayError(message, res.status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
