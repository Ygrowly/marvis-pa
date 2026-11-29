export interface AuthInfo {
  readonly mode: 'local' | 'password';
  readonly aud: string;
  readonly via: string;
}

export interface SessionSummary {
  readonly id: string;
  readonly title: string | null;
  readonly status: string;
  readonly last_event_at: string | null;
  readonly created_at?: string;
  readonly updated_at?: string;
}

export interface HistoryMessage {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly seq?: number;
  readonly time?: number;
}

export interface HistoryResult {
  readonly session_id: string;
  readonly messages: readonly HistoryMessage[];
  readonly last_seq: number | null;
}

export interface ChatSendResult {
  readonly turn_id: string;
  readonly session_id: string;
  readonly replayed?: boolean;
}

export interface CancelResult {
  readonly cancelled: boolean;
  readonly reason?: string;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export class UnauthorizedError extends ApiError {
  constructor(message = 'unauthorized') {
    super(message, 401);
    this.name = 'UnauthorizedError';
  }
}

export class RpcError extends ApiError {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message, 200);
    this.name = 'RpcError';
  }
}

const JSON_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json',
};
const CSRF_HEADERS = { 'x-marvis-csrf': '1' };

export async function getAuth(): Promise<AuthInfo | null> {
  const res = await fetch('/api/v1/auth/me', {
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  });
  if (res.status === 401) {
    return null;
  }
  if (!res.ok) {
    throw await httpError(res);
  }
  const payload: unknown = await res.json().catch(() => null);
  if (!isRecord(payload) || typeof payload.mode !== 'string') {
    throw new ApiError('invalid auth response');
  }
  return {
    mode: payload.mode === 'password' ? 'password' : 'local',
    aud: typeof payload.aud === 'string' ? payload.aud : 'unknown',
    via: typeof payload.via === 'string' ? payload.via : 'unknown',
  };
}

export async function login(password: string): Promise<AuthInfo> {
  const res = await fetch('/api/v1/auth/login', {
    method: 'POST',
    credentials: 'same-origin',
    headers: JSON_HEADERS,
    body: JSON.stringify({ client: 'web', password }),
  });
  if (!res.ok) {
    throw await httpError(res);
  }
  const payload: unknown = await res.json().catch(() => null);
  if (!isRecord(payload) || payload.ok !== true) {
    throw new ApiError('invalid login response');
  }

  const auth = await getAuth();
  if (auth === null) {
    throw new ApiError(
      '登录响应成功，但浏览器没有保存会话 Cookie；本地 HTTP 调试请设置 AUTH_COOKIE_SECURE=false',
    );
  }
  return auth;
}

export async function logout(): Promise<void> {
  const res = await fetch('/api/v1/auth/logout', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { accept: 'application/json' },
  });
  if (!res.ok) {
    throw await httpError(res);
  }
}

export async function rpc<T = unknown>(method: string, params?: unknown): Promise<T> {
  const id = crypto.randomUUID();
  const res = await fetch('/api/v1/rpc', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { ...JSON_HEADERS, ...CSRF_HEADERS },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params === undefined ? {} : { params }),
    }),
  });
  if (!res.ok) {
    throw await httpError(res);
  }

  const payload: unknown = await res.json().catch(() => null);
  if (!isRecord(payload) || payload.jsonrpc !== '2.0') {
    throw new ApiError('invalid JSON-RPC response');
  }
  if (isRecord(payload.error) && typeof payload.error.code === 'number') {
    throw new RpcError(
      payload.error.code,
      typeof payload.error.message === 'string' ? payload.error.message : 'RPC error',
      payload.error.data,
    );
  }
  if (!('result' in payload)) {
    throw new ApiError('JSON-RPC response has no result');
  }
  return payload.result as T;
}

export async function listSessions(): Promise<SessionSummary[]> {
  const result = await rpc<{ sessions: SessionSummary[] }>('session.list', { limit: 100 });
  return Array.isArray(result.sessions) ? result.sessions : [];
}

export function getHistory(sessionId: string, limit = 50): Promise<HistoryResult> {
  return rpc<HistoryResult>('session.history', { session_id: sessionId, limit });
}

export function sendChat(
  text: string,
  sessionId?: string,
  clientMsgId?: string,
): Promise<ChatSendResult> {
  return rpc<ChatSendResult>('chat.send', {
    text,
    ...(sessionId === undefined ? {} : { session_id: sessionId }),
    ...(clientMsgId === undefined ? {} : { client_msg_id: clientMsgId }),
  });
}

export function cancelTurn(turnId: string): Promise<CancelResult> {
  return rpc<CancelResult>('chat.cancel', { turn_id: turnId });
}

/** Same-origin EventSource; the browser sends the auth cookie automatically. */
export function eventsUrl(sessionId: string, replayAll = false): string {
  const query = new URLSearchParams({ session_id: sessionId });
  if (replayAll) {
    query.set('replay', 'all');
  }
  return `/api/v1/events?${query.toString()}`;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof UnauthorizedError || (error instanceof ApiError && error.status === 401);
}

async function httpError(res: Response): Promise<ApiError> {
  const text = await res.text().catch(() => '');
  let detail = text;
  try {
    const payload: unknown = JSON.parse(text);
    if (isRecord(payload) && typeof payload.error === 'string') {
      detail = payload.error;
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
  return res.status === 401 ? new UnauthorizedError(message) : new ApiError(message, res.status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
