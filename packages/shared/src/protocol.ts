/** Types and pure helpers shared by the gateway, CLI, and web client. */

export const RPC_ERROR_CODES = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  sessionUnavailable: 4000,
  sessionNotFound: 4004,
  memoryUnavailable: 4010,
  memoryNotFound: 4014,
  masteryUnavailable: 4020,
  masteryNotFound: 4024,
  coachUnavailable: 4030,
  coachNotFound: 4034,
  evalUnavailable: 4040,
  evalNotFound: 4044,
  proactiveUnavailable: 4050,
  proactiveNotFound: 4054,
  proactiveState: 4058,
  dispatchUnavailable: 4060,
  dispatchNotFound: 4064,
  dispatchState: 4068,
  reviewUnavailable: 4070,
  reviewNotFound: 4074,
  reviewState: 4078,
  issueUnavailable: 4080,
  issueNotFound: 4084,
  issueState: 4088,
  sessionBusy: 4090,
  clientMsgInUse: 4091,
  memoryState: 4092,
  memoryPermission: 4093,
  memoryRejected: 4094,
  masteryState: 4095,
  coachState: 4096,
  evalState: 4097,
} as const;

export type RpcErrorKind =
  | 'parse'
  | 'invalid_request'
  | 'method_not_found'
  | 'invalid_params'
  | 'internal'
  | 'session_unavailable'
  | 'session_not_found'
  | 'memory_unavailable'
  | 'memory_not_found'
  | 'mastery_unavailable'
  | 'mastery_not_found'
  | 'coach_unavailable'
  | 'coach_not_found'
  | 'eval_unavailable'
  | 'eval_not_found'
  | 'proactive_unavailable'
  | 'proactive_not_found'
  | 'proactive_state'
  | 'dispatch_unavailable'
  | 'dispatch_not_found'
  | 'dispatch_state'
  | 'review_unavailable'
  | 'review_not_found'
  | 'review_state'
  | 'issue_unavailable'
  | 'issue_not_found'
  | 'issue_state'
  | 'session_busy'
  | 'client_msg_id_in_use'
  | 'memory_state'
  | 'memory_permission'
  | 'memory_rejected'
  | 'mastery_state'
  | 'coach_state'
  | 'eval_state'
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

export type MemoryKind = 'preference' | 'fact' | 'event' | 'procedure';
export type MemoryStatus = 'candidate' | 'active' | 'contested' | 'superseded' | 'archived';
export type MemoryOrigin = 'user_stated' | 'inferred' | 'imported';
export type MemorySensitivity = 'normal' | 'sensitive';
export type MemoryScopeType = 'user' | 'project' | 'agent';
export type MemoryAuthority = 'user' | 'agent';
export type MemorySubjectType = 'goal' | 'project' | 'person' | 'topic';

export interface MemorySummary {
  readonly id: string;
  readonly kind: MemoryKind;
  readonly content: string;
  readonly origin: MemoryOrigin;
  readonly sensitivity: MemorySensitivity;
  readonly scope_type: MemoryScopeType;
  readonly scope_id: string;
  readonly authority: MemoryAuthority;
  readonly pinned: boolean;
  readonly subject_type: MemorySubjectType | null;
  readonly subject_id: string | null;
  readonly importance: number;
  readonly confidence: number;
  readonly status: MemoryStatus;
  readonly supersedes_id: string | null;
  readonly superseded_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly last_retrieved_at: string | null;
  readonly retrieved_count: number;
  readonly last_used_at: string | null;
  readonly used_count: number;
  readonly feedback_score: number;
  readonly evidence_count: number;
}

export interface MemoryEvidenceSummary {
  readonly id: string;
  readonly memory_id: string;
  readonly source_ref: string;
  readonly observed_at: string;
  readonly session_ref: string | null;
  readonly excerpt: string | null;
  readonly created_at: string;
}

export interface MemoryDetail {
  readonly memory: MemorySummary;
  readonly evidence: readonly MemoryEvidenceSummary[];
}

export interface MemorySearchHit {
  readonly memory: MemorySummary;
  readonly score: number;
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
    case RPC_ERROR_CODES.memoryUnavailable:
      return 'memory_unavailable';
    case RPC_ERROR_CODES.memoryNotFound:
      return 'memory_not_found';
    case RPC_ERROR_CODES.masteryUnavailable:
      return 'mastery_unavailable';
    case RPC_ERROR_CODES.masteryNotFound:
      return 'mastery_not_found';
    case RPC_ERROR_CODES.coachUnavailable:
      return 'coach_unavailable';
    case RPC_ERROR_CODES.coachNotFound:
      return 'coach_not_found';
    case RPC_ERROR_CODES.evalUnavailable:
      return 'eval_unavailable';
    case RPC_ERROR_CODES.evalNotFound:
      return 'eval_not_found';
    case RPC_ERROR_CODES.proactiveUnavailable:
      return 'proactive_unavailable';
    case RPC_ERROR_CODES.proactiveNotFound:
      return 'proactive_not_found';
    case RPC_ERROR_CODES.proactiveState:
      return 'proactive_state';
    case RPC_ERROR_CODES.dispatchUnavailable:
      return 'dispatch_unavailable';
    case RPC_ERROR_CODES.dispatchNotFound:
      return 'dispatch_not_found';
    case RPC_ERROR_CODES.dispatchState:
      return 'dispatch_state';
    case RPC_ERROR_CODES.reviewUnavailable:
      return 'review_unavailable';
    case RPC_ERROR_CODES.reviewNotFound:
      return 'review_not_found';
    case RPC_ERROR_CODES.reviewState:
      return 'review_state';
    case RPC_ERROR_CODES.issueUnavailable:
      return 'issue_unavailable';
    case RPC_ERROR_CODES.issueNotFound:
      return 'issue_not_found';
    case RPC_ERROR_CODES.issueState:
      return 'issue_state';
    case RPC_ERROR_CODES.sessionBusy:
      return 'session_busy';
    case RPC_ERROR_CODES.clientMsgInUse:
      return 'client_msg_id_in_use';
    case RPC_ERROR_CODES.memoryState:
      return 'memory_state';
    case RPC_ERROR_CODES.masteryState:
      return 'mastery_state';
    case RPC_ERROR_CODES.coachState:
      return 'coach_state';
    case RPC_ERROR_CODES.evalState:
      return 'eval_state';
    case RPC_ERROR_CODES.memoryPermission:
      return 'memory_permission';
    case RPC_ERROR_CODES.memoryRejected:
      return 'memory_rejected';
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
