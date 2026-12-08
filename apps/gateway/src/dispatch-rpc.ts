import { isRecord, RPC_ERROR_CODES } from '@marvis/shared';
import {
  CAPACITIES,
  DISPATCH_CATEGORIES,
  type DispatchAssessment,
  type DispatchCapacity,
  type DispatchCategory,
  type DispatchItemRecord,
  type DispatchItemStatus,
  DispatchNotFoundError,
  type DispatchPlanRecord,
  DispatchStateError,
  DispatchValidationError,
  ITEM_STATUSES,
  OBSTACLE_HITS,
  type ObstacleHit,
  type SqliteDispatchRepository,
} from './dispatch-store.js';
import { localDateKey } from './proactive-timing.js';
import type { JsonRpcFailure, JsonRpcId, JsonRpcResponse } from './rpc.js';

const ITEM_ADD_KEYS = [
  'description',
  'category',
  'goal_id',
  'strategy_id',
  'breakpoint_id',
  'issue_id',
  'estimated_minutes',
  'prewritten_obstacle',
  'source',
  'note',
] as const;
const ITEM_UPDATE_KEYS = [
  'id',
  'description',
  'category',
  'goal_id',
  'strategy_id',
  'breakpoint_id',
  'issue_id',
  'estimated_minutes',
  'prewritten_obstacle',
  'note',
] as const;
const ITEM_LIST_KEYS = ['status', 'plan_id', 'limit'] as const;
const ID_KEYS = ['id'] as const;
const PLAN_GET_KEYS = ['id', 'date'] as const;
const PLAN_GENERATE_KEYS = ['date', 'capacity', 'capacity_minutes'] as const;
const PLAN_UPDATE_KEYS = ['id', 'capacity', 'capacity_minutes'] as const;
const PLAN_CLOSE_KEYS = ['id', 'items'] as const;
const PLAN_CLOSE_ITEM_KEYS = ['item_id', 'status', 'actual_minutes', 'obstacle_hit'] as const;
const STATS_KEYS = ['from', 'to'] as const;

const MAX_ITEM_LIMIT = 500;

/**
 * JSON-RPC `dispatch.*` methods for the coach task pool and daily plans.
 * Plan generation is deterministic; the AI proposal path lands in M3-1b.
 */
export async function handleDispatchRpc(
  method: string,
  id: JsonRpcId,
  params: unknown,
  dispatch: SqliteDispatchRepository | undefined,
): Promise<JsonRpcResponse> {
  if (dispatch === undefined) {
    return failure(id, RPC_ERROR_CODES.dispatchUnavailable, 'Dispatch unavailable');
  }
  switch (method) {
    case 'dispatch.item_add':
      return itemAdd(id, params, dispatch);
    case 'dispatch.item_list':
      return itemList(id, params, dispatch);
    case 'dispatch.item_update':
      return itemUpdate(id, params, dispatch);
    case 'dispatch.item_drop':
      return itemDrop(id, params, dispatch);
    case 'dispatch.item_carryover':
      return itemCarryover(id, params, dispatch);
    case 'dispatch.plan_generate':
      return planGenerate(id, params, dispatch);
    case 'dispatch.plan_get':
      return planGet(id, params, dispatch);
    case 'dispatch.plan_update':
      return planUpdate(id, params, dispatch);
    case 'dispatch.plan_confirm':
      return planConfirm(id, params, dispatch);
    case 'dispatch.plan_close':
      return planClose(id, params, dispatch);
    case 'dispatch.plan_overdue':
      return planOverdue(id, params, dispatch);
    case 'dispatch.stats':
      return stats(id, params, dispatch);
    default:
      return failure(id, RPC_ERROR_CODES.methodNotFound, 'Method not found');
  }
}

async function itemAdd(
  id: JsonRpcId,
  params: unknown,
  dispatch: SqliteDispatchRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, ITEM_ADD_KEYS)) return invalidParams(id);
  const description = readNonEmptyString(params.description);
  if (description === null) return invalidParams(id);
  const category = readCategory(params.category);
  if (category === INVALID) return invalidParams(id);
  const textFields = readNullableStrings(params, [
    'goal_id',
    'strategy_id',
    'breakpoint_id',
    'issue_id',
    'prewritten_obstacle',
    'source',
    'note',
  ]);
  if (textFields === INVALID) return invalidParams(id);
  const estimatedMinutes = readOptionalEstimate(params.estimated_minutes);
  if (estimatedMinutes === INVALID) return invalidParams(id);

  return run(id, () => ({
    item: toApiItem(
      dispatch.addItem({
        description,
        ...(category === undefined ? {} : { category }),
        ...(textFields.goal_id === undefined ? {} : { goalId: textFields.goal_id }),
        ...(textFields.strategy_id === undefined ? {} : { strategyId: textFields.strategy_id }),
        ...(textFields.breakpoint_id === undefined
          ? {}
          : { breakpointId: textFields.breakpoint_id }),
        ...(textFields.issue_id === undefined ? {} : { issueId: textFields.issue_id }),
        ...(estimatedMinutes === undefined ? {} : { estimatedMinutes }),
        ...(textFields.prewritten_obstacle === undefined
          ? {}
          : { prewrittenObstacle: textFields.prewritten_obstacle }),
        ...(textFields.source === undefined ? {} : { source: textFields.source }),
        ...(textFields.note === undefined ? {} : { note: textFields.note }),
      }),
    ),
  }));
}

async function itemList(
  id: JsonRpcId,
  params: unknown,
  dispatch: SqliteDispatchRepository,
): Promise<JsonRpcResponse> {
  if (params !== undefined && !hasOnlyKeys(params, ITEM_LIST_KEYS)) return invalidParams(id);
  const status = readItemStatus(param(params, 'status'));
  if (status === INVALID) return invalidParams(id);
  const planId = readOptionalString(param(params, 'plan_id'));
  if (planId === INVALID) return invalidParams(id);
  const limit = readLimit(param(params, 'limit'));
  if (limit === INVALID) return invalidParams(id);
  return run(id, () => ({
    items: dispatch
      .listItems({
        ...(status === undefined ? {} : { status }),
        ...(planId === undefined ? {} : { planId }),
        ...(limit === undefined ? {} : { limit }),
      })
      .map(toApiItem),
  }));
}

async function itemUpdate(
  id: JsonRpcId,
  params: unknown,
  dispatch: SqliteDispatchRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, ITEM_UPDATE_KEYS)) return invalidParams(id);
  const itemId = readNonEmptyString(params.id);
  if (itemId === null) return invalidParams(id);
  const description = readOptionalString(params.description);
  const category = readCategory(params.category);
  const textFields = readNullableStrings(params, [
    'goal_id',
    'strategy_id',
    'breakpoint_id',
    'issue_id',
    'prewritten_obstacle',
    'note',
  ]);
  const estimatedMinutes = readOptionalEstimate(params.estimated_minutes);
  if (
    description === INVALID ||
    category === INVALID ||
    textFields === INVALID ||
    estimatedMinutes === INVALID
  ) {
    return invalidParams(id);
  }
  return run(id, () => ({
    item: toApiItem(
      dispatch.updateItem(itemId, {
        ...(description === undefined ? {} : { description }),
        ...(category === undefined ? {} : { category }),
        ...(textFields.goal_id === undefined ? {} : { goalId: textFields.goal_id }),
        ...(textFields.strategy_id === undefined ? {} : { strategyId: textFields.strategy_id }),
        ...(textFields.breakpoint_id === undefined
          ? {}
          : { breakpointId: textFields.breakpoint_id }),
        ...(textFields.issue_id === undefined ? {} : { issueId: textFields.issue_id }),
        ...(estimatedMinutes === undefined ? {} : { estimatedMinutes }),
        ...(textFields.prewritten_obstacle === undefined
          ? {}
          : { prewrittenObstacle: textFields.prewritten_obstacle }),
        ...(textFields.note === undefined ? {} : { note: textFields.note }),
      }),
    ),
  }));
}

async function itemDrop(
  id: JsonRpcId,
  params: unknown,
  dispatch: SqliteDispatchRepository,
): Promise<JsonRpcResponse> {
  const itemId = readIdParam(params);
  if (itemId === null) return invalidParams(id);
  return run(id, () => ({ item: toApiItem(dispatch.dropItem(itemId)) }));
}

async function itemCarryover(
  id: JsonRpcId,
  params: unknown,
  dispatch: SqliteDispatchRepository,
): Promise<JsonRpcResponse> {
  const itemId = readIdParam(params);
  if (itemId === null) return invalidParams(id);
  return run(id, () => {
    const result = dispatch.carryover(itemId);
    return { item: toApiItem(result.item), flagged: result.flagged };
  });
}

async function planGenerate(
  id: JsonRpcId,
  params: unknown,
  dispatch: SqliteDispatchRepository,
): Promise<JsonRpcResponse> {
  if (params !== undefined && !hasOnlyKeys(params, PLAN_GENERATE_KEYS)) return invalidParams(id);
  const date = readOptionalString(param(params, 'date'));
  const capacity = readCapacity(param(params, 'capacity'));
  const capacityMinutes = readOptionalEstimate(param(params, 'capacity_minutes'));
  if (date === INVALID || capacity === INVALID || capacityMinutes === INVALID) {
    return invalidParams(id);
  }
  return run(id, () => {
    const detail = dispatch.generatePlan({
      ...(date === undefined ? {} : { date }),
      ...(capacity === undefined ? {} : { capacity }),
      ...(capacityMinutes === undefined ? {} : { capacityMinutes }),
    });
    return {
      generated: detail !== null,
      plan: detail === null ? null : toApiPlan(detail.plan),
      items: detail === null ? [] : detail.items.map(toApiItem),
    };
  });
}

async function planGet(
  id: JsonRpcId,
  params: unknown,
  dispatch: SqliteDispatchRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, PLAN_GET_KEYS)) return invalidParams(id);
  const planId = readOptionalString(params.id);
  const date = readOptionalString(params.date);
  if (planId === INVALID || date === INVALID) return invalidParams(id);
  if (planId !== undefined && date === undefined) {
    return run(id, () => {
      const detail = dispatch.getPlan(planId);
      return { plan: toApiPlan(detail.plan), items: detail.items.map(toApiItem) };
    });
  }
  if (date !== undefined && planId === undefined) {
    return run(id, () => {
      const detail = dispatch.getPlanByDate(date);
      return {
        plan: detail === null ? null : toApiPlan(detail.plan),
        items: detail === null ? [] : detail.items.map(toApiItem),
      };
    });
  }
  return invalidParams(id);
}

async function planUpdate(
  id: JsonRpcId,
  params: unknown,
  dispatch: SqliteDispatchRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, PLAN_UPDATE_KEYS)) return invalidParams(id);
  const planId = readNonEmptyString(params.id);
  const capacity = readCapacity(params.capacity);
  const capacityMinutes = readOptionalEstimate(params.capacity_minutes);
  if (planId === null || capacity === INVALID || capacityMinutes === INVALID) {
    return invalidParams(id);
  }
  return run(id, () => {
    const detail = dispatch.updatePlan(planId, {
      ...(capacity === undefined ? {} : { capacity }),
      ...(capacityMinutes === undefined ? {} : { capacityMinutes }),
    });
    return { plan: toApiPlan(detail.plan), items: detail.items.map(toApiItem) };
  });
}

async function planConfirm(
  id: JsonRpcId,
  params: unknown,
  dispatch: SqliteDispatchRepository,
): Promise<JsonRpcResponse> {
  const planId = readIdParam(params);
  if (planId === null) return invalidParams(id);
  return run(id, () => {
    const detail = dispatch.confirmPlan(planId);
    return { plan: toApiPlan(detail.plan), items: detail.items.map(toApiItem) };
  });
}

async function planClose(
  id: JsonRpcId,
  params: unknown,
  dispatch: SqliteDispatchRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, PLAN_CLOSE_KEYS)) return invalidParams(id);
  const planId = readNonEmptyString(params.id);
  if (planId === null || !Array.isArray(params.items) || params.items.length === 0) {
    return invalidParams(id);
  }
  const items: DispatchAssessment[] = [];
  for (const raw of params.items) {
    const assessment = readAssessment(raw);
    if (assessment === null) return invalidParams(id);
    items.push(assessment);
  }
  return run(id, () => {
    const detail = dispatch.closePlan({ planId, items });
    return { plan: toApiPlan(detail.plan), items: detail.items.map(toApiItem) };
  });
}

async function planOverdue(
  id: JsonRpcId,
  params: unknown,
  dispatch: SqliteDispatchRepository,
): Promise<JsonRpcResponse> {
  if (params !== undefined && !hasOnlyKeys(params, ['date'])) return invalidParams(id);
  const date = readOptionalString(param(params, 'date'));
  if (date === INVALID) return invalidParams(id);
  const today = date ?? localDateKey(Date.now());
  return run(id, () => ({
    plans: dispatch.listOpenPlans(today).map((detail) => ({
      plan: toApiPlan(detail.plan),
      items: detail.items.map(toApiItem),
    })),
  }));
}

async function stats(
  id: JsonRpcId,
  params: unknown,
  dispatch: SqliteDispatchRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, STATS_KEYS)) return invalidParams(id);
  const from = readNonEmptyString(params.from);
  const to = readNonEmptyString(params.to);
  if (from === null || to === null) return invalidParams(id);
  return run(id, () => {
    const result = dispatch.stats(from, to);
    return {
      plans: result.plans,
      items: result.items,
      estimate_total: result.estimateTotal,
      actual_total: result.actualTotal,
      obstacle_hits: result.obstacleHits,
      obstacle_hit_rate: result.obstacleHitRate,
      most_important: result.mostImportant,
    };
  });
}

function readAssessment(value: unknown): DispatchAssessment | null {
  if (!hasOnlyKeys(value, PLAN_CLOSE_ITEM_KEYS)) return null;
  const itemId = readNonEmptyString(value.item_id);
  const status = value.status;
  const actualMinutes = value.actual_minutes;
  const obstacleHit = value.obstacle_hit;
  if (itemId === null) return null;
  if (status !== 'done' && status !== 'partial' && status !== 'missed') return null;
  if (
    typeof actualMinutes !== 'number' ||
    !Number.isSafeInteger(actualMinutes) ||
    actualMinutes < 0 ||
    actualMinutes > 1_440
  ) {
    return null;
  }
  if (!isObstacleHit(obstacleHit)) return null;
  return { itemId, status, actualMinutes, obstacleHit };
}

function toApiPlan(plan: DispatchPlanRecord) {
  return {
    id: plan.id,
    plan_date: plan.planDate,
    main_obstacle_id: plan.mainObstacleId,
    capacity: plan.capacity,
    capacity_minutes: plan.capacityMinutes,
    status: plan.status,
    created_at: plan.createdAt,
    updated_at: plan.updatedAt,
    closed_at: plan.closedAt,
  };
}

export function toApiItem(item: DispatchItemRecord) {
  return {
    id: item.id,
    plan_id: item.planId,
    description: item.description,
    category: item.category,
    goal_id: item.goalId,
    strategy_id: item.strategyId,
    breakpoint_id: item.breakpointId,
    issue_id: item.issueId,
    is_most_important: item.isMostImportant,
    most_important_reason: item.mostImportantReason,
    estimated_minutes: item.estimatedMinutes,
    prewritten_obstacle: item.prewrittenObstacle,
    status: item.status,
    actual_minutes: item.actualMinutes,
    obstacle_hit: item.obstacleHit,
    carryover_count: item.carryoverCount,
    carryover_of: item.carryoverOf,
    source: item.source,
    note: item.note,
    created_at: item.createdAt,
    updated_at: item.updatedAt,
  };
}

const INVALID = Symbol('invalid');
type Invalid = typeof INVALID;

function isCategory(value: unknown): value is DispatchCategory {
  return typeof value === 'string' && (DISPATCH_CATEGORIES as readonly string[]).includes(value);
}

function isItemStatus(value: unknown): value is DispatchItemStatus {
  return typeof value === 'string' && (ITEM_STATUSES as readonly string[]).includes(value);
}

function isCapacity(value: unknown): value is DispatchCapacity {
  return typeof value === 'string' && (CAPACITIES as readonly string[]).includes(value);
}

function isObstacleHit(value: unknown): value is ObstacleHit {
  return typeof value === 'string' && (OBSTACLE_HITS as readonly string[]).includes(value);
}

function readCategory(value: unknown): DispatchCategory | undefined | Invalid {
  if (value === undefined) return undefined;
  return isCategory(value) ? value : INVALID;
}

function readItemStatus(value: unknown): DispatchItemStatus | undefined | Invalid {
  if (value === undefined) return undefined;
  return isItemStatus(value) ? value : INVALID;
}

function readCapacity(value: unknown): DispatchCapacity | undefined | Invalid {
  if (value === undefined) return undefined;
  return isCapacity(value) ? value : INVALID;
}

function readLimit(value: unknown): number | undefined | Invalid {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return INVALID;
  if (value < 1 || value > MAX_ITEM_LIMIT) return INVALID;
  return value;
}

function readOptionalEstimate(value: unknown): number | null | undefined | Invalid {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return INVALID;
  if (value < 1) return INVALID;
  return value;
}

type TextFields = {
  readonly [K in
    | 'goal_id'
    | 'strategy_id'
    | 'breakpoint_id'
    | 'issue_id'
    | 'prewritten_obstacle'
    | 'source'
    | 'note']: string | null | undefined;
};

function readNullableStrings(params: unknown, keys: readonly string[]): TextFields | Invalid {
  const result: Record<string, string | null | undefined> = {};
  for (const key of keys) {
    const parsed = readNullableString(isRecord(params) ? params[key] : undefined);
    if (parsed === INVALID) return INVALID;
    result[key] = parsed;
  }
  return result as TextFields;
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
    return dispatchFailure(id, error);
  }
}

function dispatchFailure(id: JsonRpcId, error: unknown): JsonRpcFailure {
  if (error instanceof DispatchNotFoundError) {
    return failure(id, RPC_ERROR_CODES.dispatchNotFound, error.message);
  }
  if (error instanceof DispatchValidationError) {
    return failure(id, RPC_ERROR_CODES.invalidParams, error.message);
  }
  if (error instanceof DispatchStateError) {
    return failure(id, RPC_ERROR_CODES.dispatchState, error.message);
  }
  console.warn(`dispatch RPC failed: ${error instanceof Error ? error.message : String(error)}`);
  return failure(id, RPC_ERROR_CODES.dispatchUnavailable, 'Dispatch unavailable');
}

function failure(id: JsonRpcId, code: number, message: string): JsonRpcFailure {
  return { jsonrpc: '2.0', id, error: { code, message } };
}
