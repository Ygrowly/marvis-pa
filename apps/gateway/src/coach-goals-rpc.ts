import { isRecord, RPC_ERROR_CODES } from '@marvis/shared';
import {
  CoachNotFoundError,
  CoachStateError,
  CoachValidationError,
  type GoalDetail,
  type GoalRecord,
  isGoalStatus,
  type ObstacleRecord,
  type SqliteCoachGoalsRepository,
  type StrategyRecord,
  type UpdateGoalPatch,
} from './coach-goals-store.js';
import {
  MasteryNotFoundError,
  MasteryStateError,
  MasteryValidationError,
} from './mastery-state.js';
import type { BreakpointRecord, MasterySummary, SqliteMasteryRepository } from './mastery-store.js';
import type { JsonRpcFailure, JsonRpcId, JsonRpcResponse } from './rpc.js';

const GOAL_CREATE_KEYS = [
  'title',
  'deadline',
  'target_metric',
  'verifiable_action',
  'identity',
  'anti_vision',
  'current_state',
  'status',
] as const;
const GOAL_UPDATE_KEYS = ['id', 'patch'] as const;
const GOAL_PATCH_KEYS = [
  'title',
  'deadline',
  'target_metric',
  'verifiable_action',
  'identity',
  'anti_vision',
  'current_state',
  'status',
] as const;
const GOAL_LIST_KEYS = ['status'] as const;
const GOAL_GET_KEYS = ['id'] as const;
const OBSTACLE_ADD_KEYS = ['goal_id', 'description'] as const;
const OBSTACLE_MAIN_KEYS = ['obstacle_id', 'week_start'] as const;
const STRATEGY_ADD_KEYS = [
  'goal_id',
  'obstacle_id',
  'description',
  'dose',
  'start_date',
  'review_date',
] as const;
const BREAKPOINT_PROPOSE_KEYS = ['goal_id', 'title', 'profile_id', 'obstacle_id'] as const;
const SUMMARY_KEYS = ['goal_id'] as const;

const INVALID = Symbol('invalid');

/**
 * JSON-RPC `coach.*` methods for the goal / obstacle / strategy entry path.
 * Breakpoints still belong to mastery; `coach.breakpoint_propose` validates
 * the goal link and delegates the write.
 */
export async function handleCoachRpc(
  method: string,
  id: JsonRpcId,
  params: unknown,
  coach: SqliteCoachGoalsRepository | undefined,
  mastery?: SqliteMasteryRepository,
): Promise<JsonRpcResponse> {
  if (coach === undefined) {
    return failure(id, RPC_ERROR_CODES.coachUnavailable, 'Coach goals unavailable');
  }
  switch (method) {
    case 'coach.goal_create':
      return goalCreate(id, params, coach);
    case 'coach.goal_update':
      return goalUpdate(id, params, coach);
    case 'coach.goal_list':
      return goalList(id, params, coach);
    case 'coach.goal_get':
      return goalGet(id, params, coach);
    case 'coach.obstacle_add':
      return obstacleAdd(id, params, coach);
    case 'coach.obstacle_select_main':
      return obstacleSelectMain(id, params, coach);
    case 'coach.strategy_add':
      return strategyAdd(id, params, coach);
    case 'coach.breakpoint_propose':
      return breakpointPropose(id, params, coach, mastery);
    case 'coach.summary':
      return summary(id, params, coach, mastery);
    default:
      return failure(id, RPC_ERROR_CODES.methodNotFound, 'Method not found');
  }
}

async function goalCreate(
  id: JsonRpcId,
  params: unknown,
  coach: SqliteCoachGoalsRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, GOAL_CREATE_KEYS)) return invalidParams(id);
  const title = readString(params?.title);
  const deadline = readString(params?.deadline);
  const targetMetric = readString(params?.target_metric);
  const verifiableAction = readString(params?.verifiable_action);
  const identity = readNullableString(params?.identity);
  const antiVision = readNullableString(params?.anti_vision);
  const currentState = readNullableRecord(params?.current_state);
  if (
    title === null ||
    deadline === null ||
    targetMetric === null ||
    verifiableAction === null ||
    identity === INVALID ||
    antiVision === INVALID ||
    currentState === INVALID
  ) {
    return invalidParams(id);
  }
  let status: 'draft' | 'active' | undefined;
  if (params?.status !== undefined) {
    if (params.status !== 'draft' && params.status !== 'active') return invalidParams(id);
    status = params.status;
  }
  return run(id, () =>
    coach
      .createGoal({
        title,
        deadline,
        targetMetric,
        verifiableAction,
        ...(identity === undefined ? {} : { identity }),
        ...(antiVision === undefined ? {} : { antiVision }),
        ...(currentState === undefined ? {} : { currentState }),
        ...(status === undefined ? {} : { status }),
      })
      .then(toApiGoal),
  );
}

async function goalUpdate(
  id: JsonRpcId,
  params: unknown,
  coach: SqliteCoachGoalsRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, GOAL_UPDATE_KEYS)) return invalidParams(id);
  const goalId = readString(params?.id);
  if (goalId === null) return invalidParams(id);
  const patch = readGoalPatch(params?.patch);
  if (patch === null) return invalidParams(id);
  return run(id, () => coach.updateGoal(goalId, patch).then(toApiGoal));
}

async function goalList(
  id: JsonRpcId,
  params: unknown,
  coach: SqliteCoachGoalsRepository,
): Promise<JsonRpcResponse> {
  if (params !== undefined && !hasOnlyKeys(params, GOAL_LIST_KEYS)) return invalidParams(id);
  let status: GoalRecord['status'] | undefined;
  if (isRecord(params) && params.status !== undefined) {
    if (!isGoalStatus(params.status)) return invalidParams(id);
    status = params.status;
  }
  return run(id, () =>
    coach.listGoals(status === undefined ? {} : { status }).then((goals) => goals.map(toApiGoal)),
  );
}

async function goalGet(
  id: JsonRpcId,
  params: unknown,
  coach: SqliteCoachGoalsRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, GOAL_GET_KEYS)) return invalidParams(id);
  const goalId = readString(params?.id);
  if (goalId === null) return invalidParams(id);
  return run(id, () => coach.getGoalDetail(goalId).then(toApiGoalDetail));
}

async function obstacleAdd(
  id: JsonRpcId,
  params: unknown,
  coach: SqliteCoachGoalsRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, OBSTACLE_ADD_KEYS)) return invalidParams(id);
  const goalId = readString(params?.goal_id);
  const description = readString(params?.description);
  if (goalId === null || description === null) return invalidParams(id);
  return run(id, () => coach.addObstacle(goalId, description).then(toApiObstacle));
}

async function obstacleSelectMain(
  id: JsonRpcId,
  params: unknown,
  coach: SqliteCoachGoalsRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, OBSTACLE_MAIN_KEYS)) return invalidParams(id);
  const obstacleId = readString(params?.obstacle_id);
  const weekStart = readNullableString(params?.week_start);
  if (obstacleId === null || weekStart === INVALID) return invalidParams(id);
  return run(id, () =>
    coach
      .selectMainObstacle(
        obstacleId,
        weekStart === undefined ? undefined : (weekStart ?? undefined),
      )
      .then(toApiObstacle),
  );
}

async function strategyAdd(
  id: JsonRpcId,
  params: unknown,
  coach: SqliteCoachGoalsRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, STRATEGY_ADD_KEYS)) return invalidParams(id);
  const goalId = readString(params?.goal_id);
  const obstacleId = readString(params?.obstacle_id);
  const description = readString(params?.description);
  const dose = readNullableString(params?.dose);
  const startDate = readNullableString(params?.start_date);
  const reviewDate = readNullableString(params?.review_date);
  if (
    goalId === null ||
    obstacleId === null ||
    description === null ||
    dose === INVALID ||
    startDate === INVALID ||
    reviewDate === INVALID
  ) {
    return invalidParams(id);
  }
  return run(id, () =>
    coach
      .addStrategy({
        goalId,
        obstacleId,
        description,
        ...(dose === undefined ? {} : { dose }),
        ...(startDate === undefined ? {} : { startDate }),
        ...(reviewDate === undefined ? {} : { reviewDate }),
      })
      .then(toApiStrategy),
  );
}

async function breakpointPropose(
  id: JsonRpcId,
  params: unknown,
  coach: SqliteCoachGoalsRepository,
  mastery: SqliteMasteryRepository | undefined,
): Promise<JsonRpcResponse> {
  if (mastery === undefined) {
    return failure(id, RPC_ERROR_CODES.masteryUnavailable, 'Mastery unavailable');
  }
  if (!hasOnlyKeys(params, BREAKPOINT_PROPOSE_KEYS)) return invalidParams(id);
  const goalId = readString(params?.goal_id);
  const title = readString(params?.title);
  const profileId = readString(params?.profile_id);
  const obstacleId = readOptionalString(params?.obstacle_id);
  if (goalId === null || title === null || profileId === null || obstacleId === undefined) {
    return invalidParams(id);
  }
  return run(id, async () => {
    const detail = await coach.getGoalDetail(goalId);
    if (detail.goal.status === 'achieved' || detail.goal.status === 'abandoned') {
      throw new CoachStateError(`goal ${goalId} is ${detail.goal.status}`);
    }
    if (obstacleId !== null) {
      const obstacle = detail.obstacles.find((item) => item.id === obstacleId);
      if (obstacle === undefined) {
        throw new CoachNotFoundError(`obstacle ${obstacleId} not found`);
      }
      if (obstacle.status === 'resolved' || obstacle.status === 'dropped') {
        throw new CoachStateError(`obstacle ${obstacleId} is ${obstacle.status}`);
      }
    }
    const breakpoint = await mastery.createBreakpoint({ goalId, title, profileId });
    return {
      breakpoint: toApiBreakpoint(breakpoint),
      obstacle_id: obstacleId,
    };
  });
}

async function summary(
  id: JsonRpcId,
  params: unknown,
  coach: SqliteCoachGoalsRepository,
  mastery: SqliteMasteryRepository | undefined,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, SUMMARY_KEYS)) return invalidParams(id);
  const goalId = readString(params?.goal_id);
  if (goalId === null) return invalidParams(id);
  return run(id, async () => {
    const detail = await coach.getGoalDetail(goalId);
    const masterySummary = mastery === undefined ? null : await mastery.summary(goalId);
    return {
      ...toApiGoalDetail(detail),
      mastery: masterySummary === null ? null : toApiMasterySummary(masterySummary),
    };
  });
}

function readGoalPatch(value: unknown): UpdateGoalPatch | null {
  if (!isRecord(value) || !hasOnlyKeys(value, GOAL_PATCH_KEYS)) return null;
  const patch: {
    title?: string;
    deadline?: string;
    targetMetric?: string;
    verifiableAction?: string;
    identity?: string | null;
    antiVision?: string | null;
    currentState?: Record<string, unknown> | null;
    status?: GoalRecord['status'];
  } = {};
  if (value.title !== undefined) {
    const title = readString(value.title);
    if (title === null) return null;
    patch.title = title;
  }
  if (value.deadline !== undefined) {
    const deadline = readString(value.deadline);
    if (deadline === null) return null;
    patch.deadline = deadline;
  }
  if (value.target_metric !== undefined) {
    const targetMetric = readString(value.target_metric);
    if (targetMetric === null) return null;
    patch.targetMetric = targetMetric;
  }
  if (value.verifiable_action !== undefined) {
    const verifiableAction = readString(value.verifiable_action);
    if (verifiableAction === null) return null;
    patch.verifiableAction = verifiableAction;
  }
  if (value.identity !== undefined) {
    const identity = readNullableString(value.identity);
    if (identity === INVALID || identity === undefined) return null;
    patch.identity = identity;
  }
  if (value.anti_vision !== undefined) {
    const antiVision = readNullableString(value.anti_vision);
    if (antiVision === INVALID || antiVision === undefined) return null;
    patch.antiVision = antiVision;
  }
  if (value.current_state !== undefined) {
    const currentState = readNullableRecord(value.current_state);
    if (currentState === INVALID || currentState === undefined) return null;
    patch.currentState = currentState;
  }
  if (value.status !== undefined) {
    if (!isGoalStatus(value.status)) return null;
    patch.status = value.status;
  }
  return patch;
}

function toApiGoal(goal: GoalRecord) {
  return {
    id: goal.id,
    title: goal.title,
    deadline: goal.deadline,
    target_metric: goal.targetMetric,
    verifiable_action: goal.verifiableAction,
    identity: goal.identity,
    anti_vision: goal.antiVision,
    current_state: goal.currentState,
    status: goal.status,
    created_at: goal.createdAt,
    updated_at: goal.updatedAt,
  };
}

function toApiObstacle(obstacle: ObstacleRecord) {
  return {
    id: obstacle.id,
    goal_id: obstacle.goalId,
    description: obstacle.description,
    is_main: obstacle.isMain,
    week_start: obstacle.weekStart,
    status: obstacle.status,
    created_at: obstacle.createdAt,
    updated_at: obstacle.updatedAt,
  };
}

function toApiStrategy(strategy: StrategyRecord) {
  return {
    id: strategy.id,
    goal_id: strategy.goalId,
    obstacle_id: strategy.obstacleId,
    description: strategy.description,
    dose: strategy.dose,
    start_date: strategy.startDate,
    review_date: strategy.reviewDate,
    status: strategy.status,
    created_at: strategy.createdAt,
    updated_at: strategy.updatedAt,
  };
}

function toApiGoalDetail(detail: GoalDetail) {
  return {
    goal: toApiGoal(detail.goal),
    obstacles: detail.obstacles.map(toApiObstacle),
    strategies: detail.strategies.map(toApiStrategy),
  };
}

function toApiBreakpoint(breakpoint: BreakpointRecord) {
  return {
    id: breakpoint.id,
    goal_id: breakpoint.goalId,
    title: breakpoint.title,
    profile_id: breakpoint.profileId,
    profile_version: breakpoint.profileVersion,
    current_stage: breakpoint.currentStage,
    status: breakpoint.status,
    next_check_at: breakpoint.nextCheckAt,
    last_checked_at: breakpoint.lastCheckedAt,
    created_at: breakpoint.createdAt,
    updated_at: breakpoint.updatedAt,
  };
}

function toApiMasterySummary(summary: MasterySummary) {
  return {
    goal_id: summary.goalId,
    total: summary.total,
    by_status: summary.byStatus,
    by_stage: summary.byStage,
    due_now: summary.dueNow,
    breakpoints: summary.breakpoints.map(toApiBreakpoint),
  };
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readOptionalString(value: unknown): string | null | undefined {
  if (value === undefined) return null;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readNullableString(value: unknown): string | null | undefined | typeof INVALID {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return typeof value === 'string' && value.length > 0 ? value : INVALID;
}

function readNullableRecord(
  value: unknown,
): Record<string, unknown> | null | undefined | typeof INVALID {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return isRecord(value) ? value : INVALID;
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
    return coachFailure(id, error);
  }
}

function coachFailure(id: JsonRpcId, error: unknown): JsonRpcFailure {
  if (error instanceof CoachNotFoundError) {
    return failure(id, RPC_ERROR_CODES.coachNotFound, error.message);
  }
  if (error instanceof CoachValidationError) {
    return failure(id, RPC_ERROR_CODES.invalidParams, error.message);
  }
  if (error instanceof CoachStateError) {
    return failure(id, RPC_ERROR_CODES.coachState, error.message);
  }
  if (error instanceof MasteryNotFoundError) {
    return failure(id, RPC_ERROR_CODES.masteryNotFound, error.message);
  }
  if (error instanceof MasteryValidationError) {
    return failure(id, RPC_ERROR_CODES.invalidParams, error.message);
  }
  if (error instanceof MasteryStateError) {
    return failure(id, RPC_ERROR_CODES.masteryState, error.message);
  }
  console.warn(`coach RPC failed: ${error instanceof Error ? error.message : String(error)}`);
  return failure(id, RPC_ERROR_CODES.coachUnavailable, 'Coach goals unavailable');
}

function failure(id: JsonRpcId, code: number, message: string): JsonRpcFailure {
  return { jsonrpc: '2.0', id, error: { code, message } };
}
