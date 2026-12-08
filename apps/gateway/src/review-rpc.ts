import { isRecord, RPC_ERROR_CODES } from '@marvis/shared';
import {
  MISTAKE_STATUSES,
  MISTAKE_TYPES,
  type MistakeListOptions,
  type MistakeRecord,
  type MistakeStatus,
  type MistakeType,
  type ReviewErrorInput,
  ReviewNotFoundError,
  type ReviewRecord,
  type ReviewSolution,
  ReviewStateError,
  type ReviewUpdatePatch,
  ReviewValidationError,
  type SqliteReviewRepository,
  type ThresholdJudgement,
  type TimeReport,
} from './review-store.js';
import type { JsonRpcFailure, JsonRpcId, JsonRpcResponse } from './rpc.js';

const PREPARE_KEYS = ['week_start'] as const;
const GET_KEYS = ['id', 'week_start'] as const;
const ID_KEYS = ['id'] as const;
const UPDATE_KEYS = [
  'id',
  'time_report',
  'wins',
  'errors',
  'solutions',
  'threshold_judgements',
  'next_main_obstacle_id',
] as const;
const SKIP_KEYS = ['id', 'reason'] as const;
const DUE_KEYS = ['date'] as const;
const STATS_KEYS = ['from', 'to'] as const;
const MISTAKE_ADD_KEYS = [
  'type',
  'description',
  'cause',
  'elimination_action',
  'category_label',
] as const;
const MISTAKE_UPDATE_KEYS = [
  'id',
  'type',
  'description',
  'cause',
  'elimination_action',
  'category_label',
  'status',
  'upgraded_rule_ref',
] as const;
const MISTAKE_LIST_KEYS = ['type', 'status', 'limit'] as const;
const MAX_MISTAKES_LIMIT = 200;

/**
 * JSON-RPC `review.*` methods for the weekly six-step review and mistake book.
 * Structured judgements are validated in the store; the RPC layer only checks
 * shapes, enums, and param names so failures stay in the 4xxx / -32602 family.
 */
export async function handleReviewRpc(
  method: string,
  id: JsonRpcId,
  params: unknown,
  reviews: SqliteReviewRepository | undefined,
): Promise<JsonRpcResponse> {
  if (reviews === undefined) {
    return failure(id, RPC_ERROR_CODES.reviewUnavailable, 'Review unavailable');
  }
  switch (method) {
    case 'review.prepare':
      return prepare(id, params, reviews);
    case 'review.get':
      return get(id, params, reviews);
    case 'review.send':
      return send(id, params, reviews);
    case 'review.update':
      return update(id, params, reviews);
    case 'review.close':
      return close(id, params, reviews);
    case 'review.skip':
      return skip(id, params, reviews);
    case 'review.due':
      return due(id, params, reviews);
    case 'review.stats':
      return stats(id, params, reviews);
    case 'review.mistake_add':
      return mistakeAdd(id, params, reviews);
    case 'review.mistake_list':
      return mistakeList(id, params, reviews);
    case 'review.mistake_update':
      return mistakeUpdate(id, params, reviews);
    default:
      return failure(id, RPC_ERROR_CODES.methodNotFound, 'Method not found');
  }
}

async function prepare(
  id: JsonRpcId,
  params: unknown,
  reviews: SqliteReviewRepository,
): Promise<JsonRpcResponse> {
  if (params !== undefined && !hasOnlyKeys(params, PREPARE_KEYS)) return invalidParams(id);
  const weekStart = readOptionalString(param(params, 'week_start'));
  if (weekStart === INVALID) return invalidParams(id);
  return run(id, () => ({
    review: toApiReview(reviews.prepare(weekStart === undefined ? {} : { weekStart })),
  }));
}

async function get(
  id: JsonRpcId,
  params: unknown,
  reviews: SqliteReviewRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, GET_KEYS)) return invalidParams(id);
  const reviewId = readOptionalString(params.id);
  const weekStart = readOptionalString(params.week_start);
  if (reviewId === INVALID || weekStart === INVALID) return invalidParams(id);
  if ((reviewId === undefined) === (weekStart === undefined)) return invalidParams(id);
  return run(id, () => {
    if (reviewId !== undefined) {
      const review = reviews.get(reviewId);
      if (review === null) {
        throw new ReviewNotFoundError(`review not found: ${reviewId}`);
      }
      return { review: toApiReview(review) };
    }
    const review = reviews.getByWeek(weekStart as string);
    return { review: review === null ? null : toApiReview(review) };
  });
}

async function send(
  id: JsonRpcId,
  params: unknown,
  reviews: SqliteReviewRepository,
): Promise<JsonRpcResponse> {
  const reviewId = readIdParam(params);
  if (reviewId === null) return invalidParams(id);
  return run(id, () => ({ review: toApiReview(reviews.send(reviewId)) }));
}

async function update(
  id: JsonRpcId,
  params: unknown,
  reviews: SqliteReviewRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, UPDATE_KEYS)) return invalidParams(id);
  const reviewId = readNonEmptyString(params.id);
  if (reviewId === null) return invalidParams(id);
  if (!isRecord(params)) return invalidParams(id);
  const nextMainObstacleId = readNullableString(params.next_main_obstacle_id);
  if (nextMainObstacleId === INVALID) return invalidParams(id);
  const patch: ReviewUpdatePatch = {
    ...('time_report' in params ? { timeReport: params.time_report as TimeReport } : {}),
    ...('wins' in params ? { wins: params.wins as readonly string[] } : {}),
    ...('errors' in params ? { errors: params.errors as readonly ReviewErrorInput[] } : {}),
    ...('solutions' in params ? { solutions: params.solutions as readonly ReviewSolution[] } : {}),
    ...('threshold_judgements' in params
      ? { thresholdJudgements: params.threshold_judgements as readonly ThresholdJudgement[] }
      : {}),
    ...(nextMainObstacleId === undefined ? {} : { nextMainObstacleId }),
  };
  return run(id, () => ({ review: toApiReview(reviews.update(reviewId, patch)) }));
}

async function close(
  id: JsonRpcId,
  params: unknown,
  reviews: SqliteReviewRepository,
): Promise<JsonRpcResponse> {
  const reviewId = readIdParam(params);
  if (reviewId === null) return invalidParams(id);
  return run(id, () => ({ review: toApiReview(reviews.close(reviewId)) }));
}

async function skip(
  id: JsonRpcId,
  params: unknown,
  reviews: SqliteReviewRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, SKIP_KEYS)) return invalidParams(id);
  const reviewId = readNonEmptyString(params.id);
  const reason = readNonEmptyString(params.reason);
  if (reviewId === null || reason === null) return invalidParams(id);
  return run(id, () => ({ review: toApiReview(reviews.skip(reviewId, reason)) }));
}

async function due(
  id: JsonRpcId,
  params: unknown,
  reviews: SqliteReviewRepository,
): Promise<JsonRpcResponse> {
  if (params !== undefined && !hasOnlyKeys(params, DUE_KEYS)) return invalidParams(id);
  const date = readOptionalString(param(params, 'date'));
  if (date === INVALID) return invalidParams(id);
  return run(id, () => ({
    reviews: reviews.due(date).map((entry) => ({
      review: toApiReview(entry.review),
      overdue: entry.overdue,
    })),
  }));
}

async function stats(
  id: JsonRpcId,
  params: unknown,
  reviews: SqliteReviewRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, STATS_KEYS)) return invalidParams(id);
  const from = readNonEmptyString(params.from);
  const to = readNonEmptyString(params.to);
  if (from === null || to === null) return invalidParams(id);
  return run(id, () => reviews.stats(from, to));
}

async function mistakeAdd(
  id: JsonRpcId,
  params: unknown,
  reviews: SqliteReviewRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, MISTAKE_ADD_KEYS)) return invalidParams(id);
  const type = params.type;
  const description = readNonEmptyString(params.description);
  const cause = readNonEmptyString(params.cause);
  if (!isMistakeType(type) || description === null || cause === null) {
    return invalidParams(id);
  }
  const eliminationAction = readNullableString(params.elimination_action);
  const categoryLabel = readNullableString(params.category_label);
  if (eliminationAction === INVALID || categoryLabel === INVALID) return invalidParams(id);
  return run(id, () => {
    const result = reviews.addMistake({
      type,
      description,
      cause,
      ...(eliminationAction === undefined ? {} : { eliminationAction }),
      ...(categoryLabel === undefined ? {} : { categoryLabel }),
    });
    return {
      mistake: toApiMistake(result.mistake),
      deduplicated: result.deduplicated,
      upgrade_suggested: result.upgradeSuggested,
    };
  });
}

async function mistakeList(
  id: JsonRpcId,
  params: unknown,
  reviews: SqliteReviewRepository,
): Promise<JsonRpcResponse> {
  if (params !== undefined && !hasOnlyKeys(params, MISTAKE_LIST_KEYS)) return invalidParams(id);
  const type = param(params, 'type');
  const status = param(params, 'status');
  const limit = param(params, 'limit');
  if (type !== undefined && !isMistakeType(type)) return invalidParams(id);
  if (status !== undefined && !isMistakeStatus(status)) return invalidParams(id);
  if (
    limit !== undefined &&
    (typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_MISTAKES_LIMIT)
  ) {
    return invalidParams(id);
  }
  const options: MistakeListOptions = {
    ...(type === undefined ? {} : { type }),
    ...(status === undefined ? {} : { status }),
    ...(limit === undefined ? {} : { limit }),
  };
  return run(id, () => ({
    mistakes: reviews.listMistakes(options).map(toApiMistake),
  }));
}

async function mistakeUpdate(
  id: JsonRpcId,
  params: unknown,
  reviews: SqliteReviewRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, MISTAKE_UPDATE_KEYS)) return invalidParams(id);
  const mistakeId = readNonEmptyString(params.id);
  if (mistakeId === null || !isRecord(params)) return invalidParams(id);
  const mistakeType = params.type;
  const mistakeStatus = params.status;
  if (mistakeType !== undefined && !isMistakeType(mistakeType)) return invalidParams(id);
  if (mistakeStatus !== undefined && !isMistakeStatus(mistakeStatus)) return invalidParams(id);
  const description = readOptionalString(params.description);
  const cause = readOptionalString(params.cause);
  const eliminationAction = readNullableString(params.elimination_action);
  const categoryLabel = readNullableString(params.category_label);
  const upgradedRuleRef = readNullableString(params.upgraded_rule_ref);
  if (
    description === INVALID ||
    cause === INVALID ||
    eliminationAction === INVALID ||
    categoryLabel === INVALID ||
    upgradedRuleRef === INVALID
  ) {
    return invalidParams(id);
  }
  return run(id, () => ({
    mistake: toApiMistake(
      reviews.updateMistake(mistakeId, {
        ...(mistakeType === undefined ? {} : { type: mistakeType }),
        ...(description === undefined ? {} : { description }),
        ...(cause === undefined ? {} : { cause }),
        ...(eliminationAction === undefined ? {} : { eliminationAction }),
        ...(categoryLabel === undefined ? {} : { categoryLabel }),
        ...(mistakeStatus === undefined ? {} : { status: mistakeStatus }),
        ...(upgradedRuleRef === undefined ? {} : { upgradedRuleRef }),
      }),
    ),
  }));
}

function toApiReview(review: ReviewRecord) {
  return {
    id: review.id,
    week_start: review.weekStart,
    week_end: review.weekEnd,
    status: review.status,
    goal_snapshot: review.goalSnapshot,
    stats: review.stats,
    time_report: review.timeReport,
    wins: review.wins,
    errors: review.errors,
    solutions: review.solutions,
    threshold_check: review.thresholdCheck,
    next_main_obstacle_id: review.nextMainObstacleId,
    source_refs: review.sourceRefs,
    skip_reason: review.skipReason,
    sent_at: review.sentAt,
    closed_at: review.closedAt,
    created_at: review.createdAt,
    updated_at: review.updatedAt,
  };
}

function toApiMistake(mistake: MistakeRecord) {
  return {
    id: mistake.id,
    type: mistake.type,
    description: mistake.description,
    cause: mistake.cause,
    cause_key: mistake.causeKey,
    elimination_action: mistake.eliminationAction,
    category_label: mistake.categoryLabel,
    first_seen: mistake.firstSeen,
    last_seen: mistake.lastSeen,
    occurrence_count: mistake.occurrenceCount,
    status: mistake.status,
    upgraded_rule_ref: mistake.upgradedRuleRef,
    upgrade_suggested: mistake.occurrenceCount >= 3,
    created_at: mistake.createdAt,
    updated_at: mistake.updatedAt,
  };
}

const INVALID = Symbol('invalid');
type Invalid = typeof INVALID;

function isMistakeType(value: unknown): value is MistakeType {
  return typeof value === 'string' && (MISTAKE_TYPES as readonly string[]).includes(value);
}

function isMistakeStatus(value: unknown): value is MistakeStatus {
  return typeof value === 'string' && (MISTAKE_STATUSES as readonly string[]).includes(value);
}

function readNullableString(value: unknown): string | null | undefined | Invalid {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return typeof value === 'string' && value.length > 0 ? value : INVALID;
}

function readOptionalString(value: unknown): string | undefined | Invalid {
  if (value === undefined) return undefined;
  return typeof value === 'string' && value.length > 0 ? value : INVALID;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function param(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function readIdParam(params: unknown): string | null {
  if (!hasOnlyKeys(params, ID_KEYS)) return null;
  return readNonEmptyString(params.id);
}

function hasOnlyKeys(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).every((key) => allowed.includes(key));
}

function invalidParams(id: JsonRpcId): JsonRpcFailure {
  return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
}

async function run(id: JsonRpcId, fn: () => Promise<unknown> | unknown): Promise<JsonRpcResponse> {
  try {
    return { jsonrpc: '2.0', id, result: await fn() };
  } catch (error) {
    return reviewFailure(id, error);
  }
}

function reviewFailure(id: JsonRpcId, error: unknown): JsonRpcFailure {
  if (error instanceof ReviewNotFoundError) {
    return failure(id, RPC_ERROR_CODES.reviewNotFound, error.message);
  }
  if (error instanceof ReviewValidationError) {
    return failure(id, RPC_ERROR_CODES.invalidParams, error.message);
  }
  if (error instanceof ReviewStateError) {
    return failure(id, RPC_ERROR_CODES.reviewState, error.message);
  }
  console.warn(`review RPC failed: ${error instanceof Error ? error.message : String(error)}`);
  return failure(id, RPC_ERROR_CODES.reviewUnavailable, 'Review unavailable');
}

function failure(id: JsonRpcId, code: number, message: string): JsonRpcFailure {
  return { jsonrpc: '2.0', id, error: { code, message } };
}
