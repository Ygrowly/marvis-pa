import { isRecord, RPC_ERROR_CODES } from '@marvis/shared';
import { pausedCategories } from './proactive-scheduler.js';
import {
  ProactiveNotFoundError,
  ProactiveStateError,
  ProactiveValidationError,
  type PushAuthorizationRecord,
  type PushRecord,
  type SqliteProactiveRepository,
} from './proactive-store.js';
import {
  isFeedbackType,
  isProactiveCategory,
  isV1Channel,
  type ProactiveCategory,
  type V1Channel,
} from './proactive-timing.js';
import type { JsonRpcFailure, JsonRpcId, JsonRpcResponse } from './rpc.js';

const AUTHORIZE_KEYS = [
  'channel',
  'category',
  'window_start',
  'window_end',
  'days_of_week',
  'expires_at',
  'note',
] as const;
const ID_KEYS = ['id'] as const;
const PAUSE_KEYS = ['category', 'channel', 'until'] as const;
const INBOX_KEYS = ['limit'] as const;
const BADCASE_KEYS = ['id', 'type', 'note'] as const;
const STATS_KEYS = ['days'] as const;

const DEFAULT_INBOX_LIMIT = 20;
const MAX_INBOX_LIMIT = 200;
const DEFAULT_STATS_DAYS = 7;
const MAX_STATS_DAYS = 90;

/**
 * JSON-RPC `proactive.*` methods: authorization management plus the pull
 * inbox. The scheduler itself has no RPC surface; it runs in-process.
 */
export async function handleProactiveRpc(
  method: string,
  id: JsonRpcId,
  params: unknown,
  proactive: SqliteProactiveRepository | undefined,
): Promise<JsonRpcResponse> {
  if (proactive === undefined) {
    return failure(id, RPC_ERROR_CODES.proactiveUnavailable, 'Proactive scheduler unavailable');
  }
  switch (method) {
    case 'proactive.list':
      if (!hasNoParams(params)) return invalidParams(id);
      return run(id, () => ({ authorizations: proactive.listAuthorizations().map(toApiAuth) }));
    case 'proactive.authorize':
      return authorize(id, params, proactive);
    case 'proactive.revoke':
      return revoke(id, params, proactive);
    case 'proactive.pause':
      return pause(id, params, proactive);
    case 'proactive.resume':
      return resume(id, params, proactive);
    case 'proactive.inbox':
      return inbox(id, params, proactive);
    case 'proactive.read':
      return read(id, params, proactive);
    case 'proactive.answer':
      return answer(id, params, proactive);
    case 'proactive.confirm':
      return confirm(id, params, proactive);
    case 'proactive.badcase':
      return badcase(id, params, proactive);
    case 'proactive.stats':
      return stats(id, params, proactive);
    case 'proactive.channels':
      if (!hasNoParams(params)) return invalidParams(id);
      return run(id, () => ({
        channels: [
          { id: 'cli', capabilities: { pull: true, notify: false } },
          { id: 'web', capabilities: { pull: true, notify: false } },
        ],
      }));
    default:
      return failure(id, RPC_ERROR_CODES.methodNotFound, 'Method not found');
  }
}

async function authorize(
  id: JsonRpcId,
  params: unknown,
  proactive: SqliteProactiveRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, AUTHORIZE_KEYS)) return invalidParams(id);
  const channel = params.channel;
  const category = params.category;
  if (!isV1Channel(channel) || !isProactiveCategory(category)) return invalidParams(id);
  const windowStart = readNullableString(params.window_start);
  const windowEnd = readNullableString(params.window_end);
  const daysOfWeek = readDaysOfWeek(params.days_of_week);
  const expiresAt = readNullableString(params.expires_at);
  const note = readNullableString(params.note);
  if (
    windowStart === INVALID ||
    windowEnd === INVALID ||
    daysOfWeek === INVALID ||
    expiresAt === INVALID ||
    note === INVALID
  ) {
    return invalidParams(id);
  }
  return run(id, async () => ({
    authorization: toApiAuth(
      proactive.authorize({
        channel,
        category,
        ...(windowStart === undefined ? {} : { windowStart }),
        ...(windowEnd === undefined ? {} : { windowEnd }),
        ...(daysOfWeek === undefined ? {} : { daysOfWeek }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(note === undefined ? {} : { note }),
      }),
    ),
  }));
}

async function revoke(
  id: JsonRpcId,
  params: unknown,
  proactive: SqliteProactiveRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, ID_KEYS)) return invalidParams(id);
  const authId = readString(params.id);
  if (authId === null) return invalidParams(id);
  return run(id, () => {
    proactive.revoke(authId);
    return { revoked: true };
  });
}

async function pause(
  id: JsonRpcId,
  params: unknown,
  proactive: SqliteProactiveRepository,
): Promise<JsonRpcResponse> {
  const parsed = readPauseParams(params);
  if (parsed === null) return invalidParams(id);
  return run(id, () => ({ paused: proactive.pause(parsed) }));
}

async function resume(
  id: JsonRpcId,
  params: unknown,
  proactive: SqliteProactiveRepository,
): Promise<JsonRpcResponse> {
  const parsed = readPauseParams(params);
  if (parsed === null) return invalidParams(id);
  return run(id, () => ({ resumed: proactive.resume(parsed) }));
}

async function inbox(
  id: JsonRpcId,
  params: unknown,
  proactive: SqliteProactiveRepository,
): Promise<JsonRpcResponse> {
  if (params !== undefined && !hasOnlyKeys(params, INBOX_KEYS)) return invalidParams(id);
  let limit = DEFAULT_INBOX_LIMIT;
  if (isRecord(params) && params.limit !== undefined) {
    if (
      typeof params.limit !== 'number' ||
      !Number.isSafeInteger(params.limit) ||
      params.limit < 1 ||
      params.limit > MAX_INBOX_LIMIT
    ) {
      return invalidParams(id);
    }
    limit = params.limit;
  }
  const now = Date.now();
  const paused = pausedCategories(proactive.listAuthorizations(), now);
  return run(id, () => ({
    messages: proactive.inbox(now, limit, paused).map(toApiPush),
    pending_confirmation: proactive.countPendingConfirmation(),
    pending: proactive.listPendingConfirmation().map((pending) => ({
      id: pending.id,
      category: pending.category,
      trigger_id: pending.triggerId,
      scheduled_at: pending.scheduledAt,
    })),
    paused_categories: paused,
  }));
}

async function read(
  id: JsonRpcId,
  params: unknown,
  proactive: SqliteProactiveRepository,
): Promise<JsonRpcResponse> {
  const pushId = readIdParam(params);
  if (pushId === null) return invalidParams(id);
  return run(id, () => ({ message: toApiPush(proactive.markRead(pushId, Date.now())) }));
}

async function answer(
  id: JsonRpcId,
  params: unknown,
  proactive: SqliteProactiveRepository,
): Promise<JsonRpcResponse> {
  const pushId = readIdParam(params);
  if (pushId === null) return invalidParams(id);
  return run(id, () => ({ message: toApiPush(proactive.markAnswered(pushId, Date.now())) }));
}

async function confirm(
  id: JsonRpcId,
  params: unknown,
  proactive: SqliteProactiveRepository,
): Promise<JsonRpcResponse> {
  const pushId = readIdParam(params);
  if (pushId === null) return invalidParams(id);
  return run(id, () => ({ message: toApiPush(proactive.confirm(pushId, Date.now())) }));
}

async function badcase(
  id: JsonRpcId,
  params: unknown,
  proactive: SqliteProactiveRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, BADCASE_KEYS)) return invalidParams(id);
  const pushId = readString(params.id);
  const type = params.type;
  if (pushId === null || !isFeedbackType(type)) return invalidParams(id);
  const note = readNullableString(params.note);
  if (note === INVALID) return invalidParams(id);
  return run(id, () => ({
    message: toApiPush(proactive.badcase(pushId, type, note ?? null)),
  }));
}

async function stats(
  id: JsonRpcId,
  params: unknown,
  proactive: SqliteProactiveRepository,
): Promise<JsonRpcResponse> {
  if (params !== undefined && !hasOnlyKeys(params, STATS_KEYS)) return invalidParams(id);
  let days = DEFAULT_STATS_DAYS;
  if (isRecord(params) && params.days !== undefined) {
    if (
      typeof params.days !== 'number' ||
      !Number.isSafeInteger(params.days) ||
      params.days < 1 ||
      params.days > MAX_STATS_DAYS
    ) {
      return invalidParams(id);
    }
    days = params.days;
  }
  const now = Date.now();
  const range = statsRange(days, now);
  return run(id, () => {
    const result = proactive.stats(range.from, range.to);
    return {
      from: range.from,
      to: range.to,
      total: result.total,
      by_status: result.byStatus,
      by_category: result.byCategory,
      feedback: result.feedback,
    };
  });
}

function readPauseParams(
  params: unknown,
): { category?: ProactiveCategory; channel?: V1Channel; until?: string | null } | null {
  if (params !== undefined && !hasOnlyKeys(params, PAUSE_KEYS)) return null;
  const result: { category?: ProactiveCategory; channel?: V1Channel; until?: string | null } = {};
  if (isRecord(params) && params.category !== undefined) {
    if (!isProactiveCategory(params.category)) return null;
    result.category = params.category;
  }
  if (isRecord(params) && params.channel !== undefined) {
    if (!isV1Channel(params.channel)) return null;
    result.channel = params.channel;
  }
  if (isRecord(params) && params.until !== undefined) {
    if (params.until !== null && typeof params.until !== 'string') return null;
    result.until = params.until as string | null;
  }
  return result;
}

function statsRange(days: number, now: number): { from: string; to: string } {
  const date = new Date(now);
  const from = new Date(date.getFullYear(), date.getMonth(), date.getDate() - (days - 1));
  const to = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
  return { from: from.toISOString(), to: to.toISOString() };
}

function toApiAuth(authorization: PushAuthorizationRecord) {
  return {
    id: authorization.id,
    channel: authorization.channel,
    category: authorization.category,
    window_start: authorization.windowStart,
    window_end: authorization.windowEnd,
    days_of_week: authorization.daysOfWeek,
    status: authorization.status,
    paused_until: authorization.pausedUntil,
    granted_at: authorization.grantedAt,
    expires_at: authorization.expiresAt,
    note: authorization.note,
  };
}

function toApiPush(push: PushRecord) {
  return {
    id: push.id,
    category: push.category,
    trigger_id: push.triggerId,
    content_ref: push.contentRef,
    summary: push.summary,
    channel: push.channel,
    priority: push.priority,
    sensitivity: push.sensitivity,
    confirmed_at: push.confirmedAt,
    scheduled_at: push.scheduledAt,
    queued_at: push.queuedAt,
    delivered_at: push.deliveredAt,
    read_at: push.readAt,
    answered_at: push.answeredAt,
    stale_after: push.staleAfter,
    status: push.status,
    skip_reason: push.skipReason,
    feedback_type: push.feedbackType,
    feedback_note: push.feedbackNote,
    created_at: push.createdAt,
  };
}

const INVALID = Symbol('invalid');
type Invalid = typeof INVALID;

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readNullableString(value: unknown): string | null | undefined | Invalid {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return typeof value === 'string' && value.length > 0 ? value : INVALID;
}

function readIdParam(params: unknown): string | null {
  if (!hasOnlyKeys(params, ID_KEYS)) return null;
  return readString(params.id);
}

function readDaysOfWeek(value: unknown): number[] | null | undefined | Invalid {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Array.isArray(value)) return INVALID;
  const days: number[] = [];
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 1 || item > 7) {
      return INVALID;
    }
    days.push(item);
  }
  return days;
}

function hasOnlyKeys(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).every((key) => allowed.includes(key));
}

/** Methods that take no params accept `undefined` or an empty object. */
function hasNoParams(value: unknown): boolean {
  return value === undefined || (isRecord(value) && Object.keys(value).length === 0);
}

function invalidParams(id: JsonRpcId): JsonRpcFailure {
  return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
}

async function run(id: JsonRpcId, fn: () => Promise<unknown> | unknown): Promise<JsonRpcResponse> {
  try {
    return { jsonrpc: '2.0', id, result: await fn() };
  } catch (error) {
    return proactiveFailure(id, error);
  }
}

function proactiveFailure(id: JsonRpcId, error: unknown): JsonRpcFailure {
  if (error instanceof ProactiveNotFoundError) {
    return failure(id, RPC_ERROR_CODES.proactiveNotFound, error.message);
  }
  if (error instanceof ProactiveValidationError) {
    return failure(id, RPC_ERROR_CODES.invalidParams, error.message);
  }
  if (error instanceof ProactiveStateError) {
    return failure(id, RPC_ERROR_CODES.proactiveState, error.message);
  }
  console.warn(`proactive RPC failed: ${error instanceof Error ? error.message : String(error)}`);
  return failure(id, RPC_ERROR_CODES.proactiveUnavailable, 'Proactive scheduler unavailable');
}

function failure(id: JsonRpcId, code: number, message: string): JsonRpcFailure {
  return { jsonrpc: '2.0', id, error: { code, message } };
}
