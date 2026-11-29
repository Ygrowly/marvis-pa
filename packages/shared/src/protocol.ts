/** Types and pure helpers shared by the gateway, CLI, and web client. */

export const RPC_ERROR_CODES = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  sessionUnavailable: 4000,
  sessionNotFound: 4004,
  sessionBusy: 4090,
  clientMsgInUse: 4091,
} as const;

export type RpcErrorKind =
  | 'parse'
  | 'invalid_request'
  | 'method_not_found'
  | 'invalid_params'
  | 'internal'
  | 'session_unavailable'
  | 'session_not_found'
  | 'session_busy'
  | 'client_msg_id_in_use'
  | 'unknown';

export interface RpcErrorPayload {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export type RpcEnvelope =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly error: RpcErrorPayload };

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

export type TurnStatus = 'ok' | 'cancelled' | 'budget' | 'error';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function rpcErrorKind(code: number): RpcErrorKind {
  switch (code) {
    case RPC_ERROR_CODES.parse:
      return 'parse';
    case RPC_ERROR_CODES.invalidRequest:
      return 'invalid_request';
    case RPC_ERROR_CODES.methodNotFound:
      return 'method_not_found';
    case RPC_ERROR_CODES.invalidParams:
      return 'invalid_params';
    case RPC_ERROR_CODES.internal:
      return 'internal';
    case RPC_ERROR_CODES.sessionUnavailable:
      return 'session_unavailable';
    case RPC_ERROR_CODES.sessionNotFound:
      return 'session_not_found';
    case RPC_ERROR_CODES.sessionBusy:
      return 'session_busy';
    case RPC_ERROR_CODES.clientMsgInUse:
      return 'client_msg_id_in_use';
    default:
      return 'unknown';
  }
}

/**
 * Validate the JSON-RPC envelope once so both clients reject the same shapes.
 * A valid error is still a parsed envelope; transport errors stay separate.
 */
export function parseRpcEnvelope(payload: unknown): RpcEnvelope | null {
  if (!isRecord(payload) || payload.jsonrpc !== '2.0') {
    return null;
  }
  if (isRecord(payload.error) && typeof payload.error.code === 'number') {
    return {
      ok: false,
      error: {
        code: payload.error.code,
        message: typeof payload.error.message === 'string' ? payload.error.message : 'RPC error',
        ...(payload.error.data === undefined ? {} : { data: payload.error.data }),
      },
    };
  }
  if (!('result' in payload)) {
    return null;
  }
  return { ok: true, result: payload.result };
}

export function gatewayHttpErrorMessage(
  status: number,
  bodyText: string,
  retryAfter: string | null,
): string {
  let detail = bodyText;
  try {
    const payload: unknown = JSON.parse(bodyText);
    if (isRecord(payload) && typeof payload.error === 'string') {
      detail = payload.error;
    }
  } catch {
    // Keep the raw body.
  }

  const suffix = retryAfter === null ? '' : ` (retry after ${retryAfter}s)`;
  return detail.length > 0 ? `gateway ${status}: ${detail}${suffix}` : `gateway ${status}${suffix}`;
}

/** Highest dsh sequence represented so far; null means "no events yet". */
export function maxSeq(a: number | null, b: number | null): number | null {
  if (a === null) {
    return b;
  }
  if (b === null) {
    return a;
  }
  return Math.max(a, b);
}

/** dsh event ids are `d:<session>:<seq>`; gateway ids (`g:`) are not dsh seqs. */
export function dshSequence(eventId: string | undefined, sessionId: string): number | null {
  if (eventId === undefined) {
    return null;
  }
  const prefix = `d:${sessionId}:`;
  if (!eventId.startsWith(prefix)) {
    return null;
  }
  const seq = Number(eventId.slice(prefix.length));
  return Number.isSafeInteger(seq) ? seq : null;
}

export function isTurnStatus(value: unknown): value is TurnStatus {
  return value === 'ok' || value === 'cancelled' || value === 'budget' || value === 'error';
}

export function readString(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const raw = value[key];
  return typeof raw === 'string' ? raw : undefined;
}

export function readNumber(value: unknown, key: string): number | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const raw = value[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

export function readBoolean(value: unknown, key: string): boolean | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const raw = value[key];
  return typeof raw === 'boolean' ? raw : undefined;
}
