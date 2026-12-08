import { isRecord, RPC_ERROR_CODES } from '@marvis/shared';
import { toApiItem } from './dispatch-rpc.js';
import { DISPATCH_CATEGORIES, type DispatchCategory } from './dispatch-store.js';
import {
  FOLLOW_UP_OUTCOMES,
  type FollowUpOutcome,
  ISSUE_ROUTES,
  ISSUE_SOURCE_TYPES,
  ISSUE_STATUSES,
  ISSUE_TRIAGE,
  type IssueAttribution,
  type IssueDiagnosePatch,
  type IssueFear,
  type IssueListOptions,
  IssueNotFoundError,
  type IssueRecord,
  type IssueRoute,
  type IssueSolutionRecord,
  IssueStateError,
  type IssueStatus,
  type IssueTriage,
  IssueValidationError,
  type RootCauses,
  type SqliteIssueRepository,
} from './issue-store.js';
import { PROCRASTINATION_CAUSES, type ProcrastinationCause } from './review-store.js';
import type { JsonRpcFailure, JsonRpcId, JsonRpcResponse } from './rpc.js';

const CREATE_KEYS = ['title', 'source_type', 'source_ref', 'evidence_refs'] as const;
const GET_KEYS = ['id'] as const;
const LIST_KEYS = ['status', 'source_type', 'limit'] as const;
const DIAGNOSE_KEYS = [
  'id',
  'triage',
  'route',
  'attribution',
  'procrastination_cause',
  'fear',
  'leverage',
  'note',
  'is_complex',
  'is_stuck',
  'root_causes',
] as const;
const ADD_SOLUTIONS_KEYS = ['id', 'solutions'] as const;
const SOLUTION_KEYS = [
  'description',
  'first_step',
  'expected_effect',
  'cost',
  'success_signal',
  'ruled_out_if_fail',
  'source_ref',
] as const;
const SELECT_SOLUTION_KEYS = [
  'id',
  'solution_id',
  'success_condition',
  'follow_up_at',
  'dose',
] as const;
const SCHEDULE_KEYS = [
  'id',
  'description',
  'estimated_minutes',
  'prewritten_obstacle',
  'category',
  'source',
] as const;
const FOLLOW_UP_KEYS = ['id', 'outcome', 'note', 'evidence_refs', 'follow_up_at'] as const;
const CLOSE_KEYS = ['id', 'outcome', 'note', 'evidence_refs'] as const;
const DUE_KEYS = ['date'] as const;
const STATS_KEYS = ['from', 'to'] as const;
const MAX_LIST_LIMIT = 200;

const CLOSE_OUTCOMES = ['resolved', 'escalated', 'dropped'] as const;

/**
 * JSON-RPC `issue.*` methods for the coach-diagnose issue lifecycle.
 *
 * The store owns structural rules (AQAL coverage, stuck pool size, follow-up
 * transitions). This layer only validates JSON shapes and names so malformed
 * calls stay in the -32602 family instead of surfacing as 4080 store failures.
 */
export async function handleIssueRpc(
  method: string,
  id: JsonRpcId,
  params: unknown,
  issues: SqliteIssueRepository | undefined,
): Promise<JsonRpcResponse> {
  if (issues === undefined) {
    return failure(id, RPC_ERROR_CODES.issueUnavailable, 'Issue tracking unavailable');
  }
  switch (method) {
    case 'issue.create':
      return create(id, params, issues);
    case 'issue.get':
      return get(id, params, issues);
    case 'issue.list':
      return list(id, params, issues);
    case 'issue.diagnose':
      return diagnose(id, params, issues);
    case 'issue.add_solutions':
      return addSolutions(id, params, issues);
    case 'issue.select_solution':
      return selectSolution(id, params, issues);
    case 'issue.schedule':
      return schedule(id, params, issues);
    case 'issue.follow_up':
      return followUp(id, params, issues);
    case 'issue.close':
      return close(id, params, issues);
    case 'issue.due':
      return due(id, params, issues);
    case 'issue.stats':
      return stats(id, params, issues);
    default:
      return failure(id, RPC_ERROR_CODES.methodNotFound, 'Method not found');
  }
}

async function create(
  id: JsonRpcId,
  params: unknown,
  issues: SqliteIssueRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, CREATE_KEYS)) return invalidParams(id);
  const title = readNonEmptyString(params.title);
  const sourceType = params.source_type;
  const sourceRef = readNonEmptyString(params.source_ref);
  if (title === null || sourceRef === null || !isIssueSourceType(sourceType)) {
    return invalidParams(id);
  }
  const evidenceRefs = readStringArray(params.evidence_refs);
  if (evidenceRefs === INVALID) return invalidParams(id);
  return run(id, () => {
    const result = issues.create({
      title,
      sourceType,
      sourceRef,
      ...(evidenceRefs === undefined ? {} : { evidenceRefs }),
    });
    return {
      issue: toApiIssue(result.issue),
      deduplicated: result.deduplicated,
    };
  });
}

async function get(
  id: JsonRpcId,
  params: unknown,
  issues: SqliteIssueRepository,
): Promise<JsonRpcResponse> {
  const issueId = readIdParam(params, GET_KEYS);
  if (issueId === null) return invalidParams(id);
  return run(id, () => ({
    issue: toApiIssue(issues.get(issueId)),
    solutions: issues.listSolutions(issueId).map(toApiSolution),
  }));
}

async function list(
  id: JsonRpcId,
  params: unknown,
  issues: SqliteIssueRepository,
): Promise<JsonRpcResponse> {
  if (params !== undefined && !hasOnlyKeys(params, LIST_KEYS)) return invalidParams(id);
  const status = param(params, 'status');
  const sourceType = param(params, 'source_type');
  const limit = param(params, 'limit');
  if (status !== undefined && !isIssueStatus(status)) return invalidParams(id);
  if (sourceType !== undefined && !isIssueSourceType(sourceType)) return invalidParams(id);
  if (
    limit !== undefined &&
    (typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_LIST_LIMIT)
  ) {
    return invalidParams(id);
  }
  const options: IssueListOptions = {
    ...(status === undefined ? {} : { status }),
    ...(sourceType === undefined ? {} : { sourceType }),
    ...(limit === undefined ? {} : { limit }),
  };
  return run(id, () => ({ issues: issues.list(options).map(toApiIssue) }));
}

async function diagnose(
  id: JsonRpcId,
  params: unknown,
  issues: SqliteIssueRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, DIAGNOSE_KEYS)) return invalidParams(id);
  const issueId = readNonEmptyString(params.id);
  if (issueId === null) return invalidParams(id);
  const patch = readDiagnosePatch(params);
  if (patch === INVALID) return invalidParams(id);
  if (Object.keys(patch).length === 0) return invalidParams(id);
  return run(id, () => ({ issue: toApiIssue(issues.diagnose(issueId, patch)) }));
}

async function addSolutions(
  id: JsonRpcId,
  params: unknown,
  issues: SqliteIssueRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, ADD_SOLUTIONS_KEYS)) return invalidParams(id);
  const issueId = readNonEmptyString(params.id);
  const raw = params.solutions;
  if (issueId === null || !Array.isArray(raw) || raw.length === 0) return invalidParams(id);
  const solutions: Array<{
    description: string;
    firstStep: string;
    expectedEffect: string;
    cost: string;
    successSignal: string;
    ruledOutIfFail: string;
    sourceRef?: string | null;
  }> = [];
  for (const entry of raw) {
    if (!hasOnlyKeys(entry, SOLUTION_KEYS)) return invalidParams(id);
    const description = readNonEmptyString(entry.description);
    const firstStep = readNonEmptyString(entry.first_step);
    const expectedEffect = readNonEmptyString(entry.expected_effect);
    const cost = readNonEmptyString(entry.cost);
    const successSignal = readNonEmptyString(entry.success_signal);
    const ruledOutIfFail = readNonEmptyString(entry.ruled_out_if_fail);
    const sourceRef = readNullableString(entry.source_ref);
    if (
      description === null ||
      firstStep === null ||
      expectedEffect === null ||
      cost === null ||
      successSignal === null ||
      ruledOutIfFail === null ||
      sourceRef === INVALID
    ) {
      return invalidParams(id);
    }
    solutions.push({
      description,
      firstStep,
      expectedEffect,
      cost,
      successSignal,
      ruledOutIfFail,
      ...(sourceRef === undefined ? {} : { sourceRef }),
    });
  }
  return run(id, () => ({
    solutions: issues.addSolutions(issueId, solutions).map(toApiSolution),
  }));
}

async function selectSolution(
  id: JsonRpcId,
  params: unknown,
  issues: SqliteIssueRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, SELECT_SOLUTION_KEYS)) return invalidParams(id);
  const issueId = readNonEmptyString(params.id);
  const solutionId = readNonEmptyString(params.solution_id);
  const successCondition = readNonEmptyString(params.success_condition);
  const followUpAt = readNonEmptyString(params.follow_up_at);
  const dose = readNonEmptyString(params.dose);
  if (
    issueId === null ||
    solutionId === null ||
    successCondition === null ||
    followUpAt === null ||
    dose === null
  ) {
    return invalidParams(id);
  }
  return run(id, () => ({
    issue: toApiIssue(
      issues.selectSolution(issueId, solutionId, { successCondition, followUpAt, dose }),
    ),
  }));
}

async function schedule(
  id: JsonRpcId,
  params: unknown,
  issues: SqliteIssueRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, SCHEDULE_KEYS)) return invalidParams(id);
  const issueId = readNonEmptyString(params.id);
  const estimatedMinutes = params.estimated_minutes;
  const prewrittenObstacle = readNonEmptyString(params.prewritten_obstacle);
  const description = readOptionalString(params.description);
  const category = params.category;
  const source = readOptionalString(params.source);
  if (
    issueId === null ||
    typeof estimatedMinutes !== 'number' ||
    !Number.isSafeInteger(estimatedMinutes) ||
    estimatedMinutes < 1 ||
    prewrittenObstacle === null ||
    description === INVALID ||
    source === INVALID
  ) {
    return invalidParams(id);
  }
  if (category !== undefined && !isDispatchCategory(category)) return invalidParams(id);
  return run(id, () => ({
    item: toApiItem(
      issues.schedule(issueId, {
        estimatedMinutes,
        prewrittenObstacle,
        ...(description === undefined ? {} : { description }),
        ...(category === undefined ? {} : { category }),
        ...(source === undefined ? {} : { source }),
      }),
    ),
  }));
}

async function followUp(
  id: JsonRpcId,
  params: unknown,
  issues: SqliteIssueRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, FOLLOW_UP_KEYS)) return invalidParams(id);
  const issueId = readNonEmptyString(params.id);
  const outcome = params.outcome;
  const note = readNonEmptyString(params.note);
  const followUpAt = readOptionalString(params.follow_up_at);
  const evidenceRefs = readStringArray(params.evidence_refs);
  if (
    issueId === null ||
    !isFollowUpOutcome(outcome) ||
    note === null ||
    followUpAt === INVALID ||
    evidenceRefs === INVALID
  ) {
    return invalidParams(id);
  }
  return run(id, () => ({
    issue: toApiIssue(
      issues.followUp(issueId, {
        outcome,
        note,
        ...(followUpAt === undefined ? {} : { followUpAt }),
        ...(evidenceRefs === undefined ? {} : { evidenceRefs }),
      }),
    ),
  }));
}

async function close(
  id: JsonRpcId,
  params: unknown,
  issues: SqliteIssueRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, CLOSE_KEYS)) return invalidParams(id);
  const issueId = readNonEmptyString(params.id);
  const outcome = params.outcome;
  const note = readNonEmptyString(params.note);
  const evidenceRefs = readStringArray(params.evidence_refs);
  if (issueId === null || !isCloseOutcome(outcome) || note === null || evidenceRefs === INVALID) {
    return invalidParams(id);
  }
  return run(id, () => ({
    issue: toApiIssue(
      issues.close(issueId, {
        outcome,
        note,
        ...(evidenceRefs === undefined ? {} : { evidenceRefs }),
      }),
    ),
  }));
}

async function due(
  id: JsonRpcId,
  params: unknown,
  issues: SqliteIssueRepository,
): Promise<JsonRpcResponse> {
  if (params !== undefined && !hasOnlyKeys(params, DUE_KEYS)) return invalidParams(id);
  const date = readOptionalString(param(params, 'date'));
  if (date === INVALID) return invalidParams(id);
  return run(id, () => ({
    issues: issues.due(date).map((entry) => ({
      issue: toApiIssue(entry.issue),
      overdue: entry.overdue,
    })),
  }));
}

async function stats(
  id: JsonRpcId,
  params: unknown,
  issues: SqliteIssueRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, STATS_KEYS)) return invalidParams(id);
  const from = readNonEmptyString(params.from);
  const to = readNonEmptyString(params.to);
  if (from === null || to === null) return invalidParams(id);
  return run(id, () => issues.stats(from, to));
}

function readDiagnosePatch(params: Record<string, unknown>): IssueDiagnosePatch | typeof INVALID {
  const patch: {
    triage?: IssueTriage;
    route?: IssueRoute | null;
    attribution?: IssueAttribution | null;
    procrastinationCause?: ProcrastinationCause | null;
    fear?: IssueFear | null;
    leverage?: string | null;
    note?: string | null;
    isComplex?: boolean;
    isStuck?: boolean;
    rootCauses?: RootCauses | null;
  } = {};

  if ('triage' in params) {
    if (!isIssueTriage(params.triage)) return INVALID;
    patch.triage = params.triage;
  }
  if ('route' in params) {
    const route = params.route;
    if (route !== null && !isIssueRoute(route)) return INVALID;
    patch.route = route as IssueRoute | null;
  }
  if ('attribution' in params) {
    const attribution = params.attribution;
    if (attribution !== null && !isRecord(attribution)) return INVALID;
    patch.attribution = attribution as IssueAttribution | null;
  }
  if ('procrastination_cause' in params) {
    const cause = params.procrastination_cause;
    if (cause !== null && !isProcrastinationCause(cause)) return INVALID;
    patch.procrastinationCause = cause as ProcrastinationCause | null;
  }
  if ('fear' in params) {
    const fear = params.fear;
    if (fear !== null && !isRecord(fear)) return INVALID;
    patch.fear = fear as IssueFear | null;
  }
  if ('leverage' in params) {
    const leverage = readNullableString(params.leverage);
    if (leverage === INVALID) return INVALID;
    if (leverage !== undefined) patch.leverage = leverage;
  }
  if ('note' in params) {
    const note = readNullableString(params.note);
    if (note === INVALID) return INVALID;
    if (note !== undefined) patch.note = note;
  }
  if ('is_complex' in params) {
    if (typeof params.is_complex !== 'boolean') return INVALID;
    patch.isComplex = params.is_complex;
  }
  if ('is_stuck' in params) {
    if (typeof params.is_stuck !== 'boolean') return INVALID;
    patch.isStuck = params.is_stuck;
  }
  if ('root_causes' in params) {
    const rootCauses = params.root_causes;
    if (rootCauses !== null && !isRecord(rootCauses)) return INVALID;
    patch.rootCauses = rootCauses as RootCauses | null;
  }
  return patch;
}

function toApiIssue(issue: IssueRecord) {
  return {
    id: issue.id,
    title: issue.title,
    title_key: issue.titleKey,
    source_type: issue.sourceType,
    source_ref: issue.sourceRef,
    evidence_refs: issue.evidenceRefs,
    status: issue.status,
    occurrence_count: issue.occurrenceCount,
    is_complex: issue.isComplex,
    is_stuck: issue.isStuck,
    diagnosis:
      issue.diagnosis === null
        ? null
        : {
            triage: issue.diagnosis.triage,
            route: issue.diagnosis.route,
            attribution: issue.diagnosis.attribution,
            procrastination_cause: issue.diagnosis.procrastinationCause,
            fear: issue.diagnosis.fear,
            leverage: issue.diagnosis.leverage,
            note: issue.diagnosis.note,
          },
    root_causes: issue.rootCauses,
    success_condition: issue.successCondition,
    current_solution_id: issue.currentSolutionId,
    follow_ups: issue.followUps.map((entry) => ({
      at: entry.at,
      outcome: entry.outcome,
      note: entry.note,
      evidence_refs: entry.evidenceRefs,
      solution_id: entry.solutionId,
    })),
    first_seen: issue.firstSeen,
    last_seen: issue.lastSeen,
    follow_up_at: issue.followUpAt,
    resolved_at: issue.resolvedAt,
    resolution_note: issue.resolutionNote,
    created_at: issue.createdAt,
    updated_at: issue.updatedAt,
  };
}

function toApiSolution(solution: IssueSolutionRecord) {
  return {
    id: solution.id,
    issue_id: solution.issueId,
    description: solution.description,
    first_step: solution.firstStep,
    expected_effect: solution.expectedEffect,
    cost: solution.cost,
    success_signal: solution.successSignal,
    ruled_out_if_fail: solution.ruledOutIfFail,
    source_ref: solution.sourceRef,
    status: solution.status,
    dose: solution.dose,
    follow_up_at: solution.followUpAt,
    result_note: solution.resultNote,
    created_at: solution.createdAt,
    updated_at: solution.updatedAt,
  };
}

const INVALID = Symbol('invalid');
type Invalid = typeof INVALID;

function isIssueSourceType(value: unknown): value is (typeof ISSUE_SOURCE_TYPES)[number] {
  return typeof value === 'string' && (ISSUE_SOURCE_TYPES as readonly string[]).includes(value);
}

function isIssueStatus(value: unknown): value is IssueStatus {
  return typeof value === 'string' && (ISSUE_STATUSES as readonly string[]).includes(value);
}

function isIssueTriage(value: unknown): value is IssueTriage {
  return typeof value === 'string' && (ISSUE_TRIAGE as readonly string[]).includes(value);
}

function isIssueRoute(value: unknown): value is IssueRoute {
  return typeof value === 'string' && (ISSUE_ROUTES as readonly string[]).includes(value);
}

function isProcrastinationCause(value: unknown): value is ProcrastinationCause {
  return typeof value === 'string' && (PROCRASTINATION_CAUSES as readonly string[]).includes(value);
}

function isFollowUpOutcome(value: unknown): value is FollowUpOutcome {
  return typeof value === 'string' && (FOLLOW_UP_OUTCOMES as readonly string[]).includes(value);
}

function isCloseOutcome(value: unknown): value is (typeof CLOSE_OUTCOMES)[number] {
  return typeof value === 'string' && (CLOSE_OUTCOMES as readonly string[]).includes(value);
}

function isDispatchCategory(value: unknown): value is DispatchCategory {
  return typeof value === 'string' && (DISPATCH_CATEGORIES as readonly string[]).includes(value);
}

function readIdParam(params: unknown, allowed: readonly string[]): string | null {
  if (!hasOnlyKeys(params, allowed)) return null;
  return readNonEmptyString(params.id);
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

function readStringArray(value: unknown): readonly string[] | undefined | Invalid {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return INVALID;
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) return INVALID;
  }
  return value as readonly string[];
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function param(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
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
    return issueFailure(id, error);
  }
}

function issueFailure(id: JsonRpcId, error: unknown): JsonRpcFailure {
  if (error instanceof IssueNotFoundError) {
    return failure(id, RPC_ERROR_CODES.issueNotFound, error.message);
  }
  if (error instanceof IssueValidationError) {
    return failure(id, RPC_ERROR_CODES.invalidParams, error.message);
  }
  if (error instanceof IssueStateError) {
    return failure(id, RPC_ERROR_CODES.issueState, error.message);
  }
  console.warn(`issue RPC failed: ${error instanceof Error ? error.message : String(error)}`);
  return failure(id, RPC_ERROR_CODES.issueUnavailable, 'Issue tracking unavailable');
}

function failure(id: JsonRpcId, code: number, message: string): JsonRpcFailure {
  return { jsonrpc: '2.0', id, error: { code, message } };
}
