import type { MemoryDetail, MemoryEvidenceSummary, MemorySummary } from '@marvis/shared';
import { isRecord, RPC_ERROR_CODES } from '@marvis/shared';
import { isSafeSessionId } from './ids.js';
import type { ExtractScope } from './memory-extract.js';
import type { ExtractRunRecord } from './memory-extract-runs.js';
import type { MemoryExtractRunner } from './memory-extract-service.js';
import {
  MEMORY_KINDS,
  MEMORY_SCOPE_TYPES,
  MEMORY_SENSITIVITIES,
  MEMORY_STATUSES,
  type MemoryEvidenceRecord,
  type MemoryListOptions,
  MemoryNotFoundError,
  MemoryPermissionError,
  type MemoryRecord,
  MemoryRejectedError,
  type MemorySensitivity,
  MemoryStateError,
  type MemoryUpdatePatch,
  MemoryValidationError,
  type MemoryWithEvidence,
  type SqliteMemoryRepository,
  SUBJECT_TYPES,
  type SubjectType,
} from './memory-store.js';
import type { JsonRpcFailure, JsonRpcId, JsonRpcResponse } from './rpc.js';
import { SessionLogNotFoundError } from './session-history.js';

const MAX_MEMORY_LIST_LIMIT = 500;
const MAX_MEMORY_SEARCH_LIMIT = 100;

const MEMORY_GET_KEYS = ['id', 'include_sensitive'] as const;
const MEMORY_ACTION_KEYS = ['id', 'reason', 'include_sensitive'] as const;
const MEMORY_EXTRACT_KEYS = ['session_id', 'from_seq', 'to_seq', 'scope_type', 'scope_id'] as const;
const MEMORY_UPDATE_KEYS = [
  'id',
  'content',
  'importance',
  'sensitivity',
  'subject_type',
  'subject_id',
  'reason',
  'include_sensitive',
] as const;
const MEMORY_SUPERSEDE_KEYS = ['old_id', 'new_id', 'reason', 'include_sensitive'] as const;
const MEMORY_LIST_KEYS = [
  'status',
  'kind',
  'sensitivity',
  'scope_type',
  'scope_id',
  'subject_type',
  'subject_id',
  'pinned',
  'limit',
  'offset',
  'include_sensitive',
] as const;
const MEMORY_SEARCH_KEYS = [
  'query',
  'status',
  'kind',
  'sensitivity',
  'scope_type',
  'scope_id',
  'subject_type',
  'subject_id',
  'pinned',
  'limit',
  'include_sensitive',
] as const;

/**
 * JSON-RPC `memory.*` methods. The gateway fixes `actor='user'` for mutations:
 * the RPC is already behind single-user auth, and the client must not be able
 * to claim a higher privilege through params.
 */
export async function handleMemoryRpc(
  method: string,
  id: JsonRpcId,
  params: unknown,
  memory: SqliteMemoryRepository | undefined,
  extract?: MemoryExtractRunner,
): Promise<JsonRpcResponse> {
  switch (method) {
    case 'memory.list':
      return memoryList(id, params, memory);
    case 'memory.extract':
      return memoryExtract(id, params, extract);
    case 'memory.get':
      return memoryGet(id, params, memory);
    case 'memory.search':
      return memorySearch(id, params, memory);
    case 'memory.confirm':
      return memoryConfirm(id, params, memory);
    case 'memory.reject':
      return memoryReject(id, params, memory);
    case 'memory.archive':
      return memoryArchive(id, params, memory);
    case 'memory.forget':
      return memoryForget(id, params, memory);
    case 'memory.supersede':
      return memorySupersede(id, params, memory);
    case 'memory.pin':
      return memoryPin(id, params, memory);
    case 'memory.unpin':
      return memoryUnpin(id, params, memory);
    case 'memory.update':
      return memoryUpdate(id, params, memory);
    default:
      return failure(id, RPC_ERROR_CODES.methodNotFound, 'Method not found');
  }
}

async function memoryList(
  id: JsonRpcId,
  params: unknown,
  memory: SqliteMemoryRepository | undefined,
): Promise<JsonRpcResponse> {
  if (memory === undefined) {
    return memoryUnavailable(id);
  }
  if (params !== undefined && !hasOnlyKeys(params, MEMORY_LIST_KEYS)) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }
  const options = readMemoryFilters(params, MAX_MEMORY_LIST_LIMIT);
  if (options === null) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }

  try {
    const memories = await memory.list(options);
    return success(id, { memories: memories.map(toApiMemory) });
  } catch (error) {
    return memoryFailure(id, error);
  }
}

async function memoryExtract(
  id: JsonRpcId,
  params: unknown,
  extract: MemoryExtractRunner | undefined,
): Promise<JsonRpcResponse> {
  if (extract === undefined) {
    return memoryUnavailable(id);
  }
  const input = readExtractParams(params);
  if (input === null) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }

  try {
    const run = await extract.extractSession(input.sessionId, 'manual', {
      ...(input.fromSeq === undefined ? {} : { fromSeq: input.fromSeq }),
      ...(input.toSeq === undefined ? {} : { toSeq: input.toSeq }),
      ...(input.scope === undefined ? {} : { scope: input.scope }),
    });
    return success(id, toApiExtractRun(run));
  } catch (error) {
    if (error instanceof SessionLogNotFoundError) {
      return failure(id, RPC_ERROR_CODES.sessionNotFound, 'Session not found', {
        session_id: error.sessionId,
      });
    }
    console.warn(`memory.extract failed: ${errorMessage(error)}`);
    return memoryUnavailable(id);
  }
}

async function memoryGet(
  id: JsonRpcId,
  params: unknown,
  memory: SqliteMemoryRepository | undefined,
): Promise<JsonRpcResponse> {
  if (memory === undefined) {
    return memoryUnavailable(id);
  }
  const memoryId = readMemoryIdParam(params);
  const includeSensitive = readIncludeSensitive(params);
  if (!hasOnlyKeys(params, MEMORY_GET_KEYS) || memoryId === null || includeSensitive === null) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }

  try {
    const detail = await memory.get(memoryId, { includeSensitive });
    if (detail === null) {
      return failure(id, RPC_ERROR_CODES.memoryNotFound, 'Memory not found', {
        memory_id: memoryId,
      });
    }
    return success(id, toApiDetail(detail));
  } catch (error) {
    return memoryFailure(id, error);
  }
}

async function memorySearch(
  id: JsonRpcId,
  params: unknown,
  memory: SqliteMemoryRepository | undefined,
): Promise<JsonRpcResponse> {
  if (memory === undefined) {
    return memoryUnavailable(id);
  }
  if (!hasOnlyKeys(params, MEMORY_SEARCH_KEYS)) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }
  if (!isRecord(params) || typeof params.query !== 'string') {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }
  const query = params.query.trim();
  if (query.length === 0 || query.length > 500) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }
  const options = readMemoryFilters(params, MAX_MEMORY_SEARCH_LIMIT);
  if (options === null) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }

  try {
    const results = await memory.search(query, options);
    return success(id, {
      results: results.map((result) => ({
        memory: toApiMemory(result.memory),
        score: result.score,
      })),
    });
  } catch (error) {
    return memoryFailure(id, error);
  }
}

async function memoryConfirm(
  id: JsonRpcId,
  params: unknown,
  memory: SqliteMemoryRepository | undefined,
): Promise<JsonRpcResponse> {
  return memoryAction(id, params, memory, async (repository, input) => {
    await repository.confirm(input.memoryId, actionOptions(input.reason));
    return requireMemoryDetail(repository, input.memoryId, input.includeSensitive);
  });
}

async function memoryReject(
  id: JsonRpcId,
  params: unknown,
  memory: SqliteMemoryRepository | undefined,
): Promise<JsonRpcResponse> {
  return memoryAction(id, params, memory, async (repository, input) => {
    await repository.reject(input.memoryId, actionOptions(input.reason));
    return requireMemoryDetail(repository, input.memoryId, input.includeSensitive);
  });
}

async function memoryArchive(
  id: JsonRpcId,
  params: unknown,
  memory: SqliteMemoryRepository | undefined,
): Promise<JsonRpcResponse> {
  return memoryAction(id, params, memory, async (repository, input) => {
    await repository.archive(input.memoryId, actionOptions(input.reason));
    return requireMemoryDetail(repository, input.memoryId, input.includeSensitive);
  });
}

async function memoryForget(
  id: JsonRpcId,
  params: unknown,
  memory: SqliteMemoryRepository | undefined,
): Promise<JsonRpcResponse> {
  return memoryAction(id, params, memory, async (repository, input) => {
    await repository.forget(input.memoryId, actionOptions(input.reason));
    return requireMemoryDetail(repository, input.memoryId, input.includeSensitive);
  });
}

async function memoryPin(
  id: JsonRpcId,
  params: unknown,
  memory: SqliteMemoryRepository | undefined,
): Promise<JsonRpcResponse> {
  return memoryAction(id, params, memory, async (repository, input) => {
    await repository.pin(input.memoryId, actionOptions(input.reason));
    return requireMemoryDetail(repository, input.memoryId, input.includeSensitive);
  });
}

async function memoryUnpin(
  id: JsonRpcId,
  params: unknown,
  memory: SqliteMemoryRepository | undefined,
): Promise<JsonRpcResponse> {
  return memoryAction(id, params, memory, async (repository, input) => {
    await repository.unpin(input.memoryId, actionOptions(input.reason));
    return requireMemoryDetail(repository, input.memoryId, input.includeSensitive);
  });
}

async function memoryUpdate(
  id: JsonRpcId,
  params: unknown,
  memory: SqliteMemoryRepository | undefined,
): Promise<JsonRpcResponse> {
  if (memory === undefined) {
    return memoryUnavailable(id);
  }
  const input = readMemoryUpdateParams(params);
  if (input === null) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }

  try {
    await memory.update(input.memoryId, input.patch, actionOptions(input.reason));
    return success(id, await requireMemoryDetail(memory, input.memoryId, input.includeSensitive));
  } catch (error) {
    return memoryFailure(id, error);
  }
}

async function memorySupersede(
  id: JsonRpcId,
  params: unknown,
  memory: SqliteMemoryRepository | undefined,
): Promise<JsonRpcResponse> {
  if (memory === undefined) {
    return memoryUnavailable(id);
  }
  const input = readMemorySupersedeParams(params);
  if (input === null) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }

  try {
    await memory.supersede(input.oldMemoryId, input.newMemoryId, {
      actor: 'user',
      confirmedByUser: true,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    });
    return success(id, {
      superseded: await requireMemoryDetail(memory, input.oldMemoryId, input.includeSensitive),
      active: await requireMemoryDetail(memory, input.newMemoryId, input.includeSensitive),
    });
  } catch (error) {
    return memoryFailure(id, error);
  }
}

async function memoryAction(
  id: JsonRpcId,
  params: unknown,
  memory: SqliteMemoryRepository | undefined,
  run: (
    repository: SqliteMemoryRepository,
    input: { memoryId: string; reason?: string; includeSensitive: boolean },
  ) => Promise<unknown>,
): Promise<JsonRpcResponse> {
  if (memory === undefined) {
    return memoryUnavailable(id);
  }
  const input = readMemoryActionParams(params);
  if (input === null) {
    return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
  }

  try {
    return success(id, await run(memory, input));
  } catch (error) {
    return memoryFailure(id, error);
  }
}

async function requireMemoryDetail(
  memory: SqliteMemoryRepository,
  memoryId: string,
  includeSensitive = false,
): Promise<MemoryDetail> {
  const detail = await memory.get(memoryId, { includeSensitive });
  if (detail === null) {
    throw new MemoryNotFoundError(memoryId);
  }
  return toApiDetail(detail);
}

function actionOptions(reason: string | undefined): {
  actor: 'user';
  reason?: string;
} {
  return {
    actor: 'user',
    ...(reason === undefined ? {} : { reason }),
  };
}

function readMemoryFilters(value: unknown, maxLimit: number): MemoryListOptions | null {
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    return null;
  }

  const status = readEnumFilter(value.status, MEMORY_STATUSES);
  const kind = readEnumFilter(value.kind, MEMORY_KINDS);
  const sensitivity = readEnumValue(value.sensitivity, MEMORY_SENSITIVITIES);
  const scopeType = readEnumValue(value.scope_type, MEMORY_SCOPE_TYPES);
  const subjectType = readEnumValue(value.subject_type, SUBJECT_TYPES);
  if (
    status === null ||
    kind === null ||
    sensitivity === null ||
    scopeType === null ||
    subjectType === null
  ) {
    return null;
  }

  const scopeId = value.scope_id;
  if (
    scopeId !== undefined &&
    (typeof scopeId !== 'string' || scopeId.length === 0 || scopeId.length > 200)
  ) {
    return null;
  }
  const subjectId = value.subject_id;
  if (
    subjectId !== undefined &&
    (typeof subjectId !== 'string' || subjectId.length === 0 || subjectId.length > 200)
  ) {
    return null;
  }
  if ((scopeType === undefined) !== (scopeId === undefined)) {
    return null;
  }
  if ((subjectType === undefined) !== (subjectId === undefined)) {
    return null;
  }

  const limit = readOptionalInteger(value.limit, 1, maxLimit);
  const offset = readOptionalInteger(value.offset, 0, 100_000);
  const pinned = readOptionalBoolean(value.pinned);
  const includeSensitive = readOptionalBoolean(value.include_sensitive);
  if (limit === null || offset === null || pinned === null || includeSensitive === null) {
    return null;
  }

  return {
    ...(status === undefined ? {} : { status }),
    ...(kind === undefined ? {} : { kind }),
    ...(sensitivity === undefined ? {} : { sensitivity }),
    ...(scopeType === undefined ? {} : { scopeType }),
    ...(scopeId === undefined ? {} : { scopeId }),
    ...(subjectType === undefined ? {} : { subjectType }),
    ...(subjectId === undefined ? {} : { subjectId }),
    ...(limit === undefined ? {} : { limit }),
    ...(offset === undefined ? {} : { offset }),
    ...(pinned === undefined ? {} : { pinned }),
    ...(includeSensitive === undefined ? {} : { includeSensitive }),
  };
}

function readExtractParams(value: unknown): {
  sessionId: string;
  fromSeq?: number;
  toSeq?: number;
  scope?: ExtractScope;
} | null {
  if (!hasOnlyKeys(value, MEMORY_EXTRACT_KEYS)) {
    return null;
  }
  const sessionId = value.session_id;
  if (typeof sessionId !== 'string' || !isSafeSessionId(sessionId)) {
    return null;
  }

  const fromSeq = readOptionalSeq(value.from_seq);
  const toSeq = readOptionalSeq(value.to_seq);
  if (fromSeq === null || toSeq === null) {
    return null;
  }
  if (fromSeq !== undefined && toSeq !== undefined && fromSeq > toSeq) {
    return null;
  }

  const scopeType = readEnumValue(value.scope_type, MEMORY_SCOPE_TYPES);
  const scopeId = value.scope_id;
  if (
    scopeType === null ||
    (scopeId !== undefined &&
      (typeof scopeId !== 'string' || scopeId.length === 0 || scopeId.length > 200)) ||
    (scopeType === undefined) !== (scopeId === undefined)
  ) {
    return null;
  }

  return {
    sessionId,
    ...(fromSeq === undefined ? {} : { fromSeq }),
    ...(toSeq === undefined ? {} : { toSeq }),
    ...(scopeType === undefined ? {} : { scope: { type: scopeType, id: scopeId as string } }),
  };
}

function readOptionalSeq(value: unknown): number | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function readMemoryActionParams(
  value: unknown,
): { memoryId: string; reason?: string; includeSensitive: boolean } | null {
  if (!hasOnlyKeys(value, MEMORY_ACTION_KEYS)) {
    return null;
  }
  const memoryId = readMemoryId(value.id);
  const reason = readOptionalReason(value.reason);
  const includeSensitive = readOptionalBoolean(value.include_sensitive);
  if (memoryId === null || reason === null || includeSensitive === null) {
    return null;
  }
  return {
    memoryId,
    ...(reason === undefined ? {} : { reason }),
    includeSensitive: includeSensitive === true,
  };
}

function readMemoryUpdateParams(value: unknown): {
  memoryId: string;
  patch: MemoryUpdatePatch;
  reason?: string;
  includeSensitive: boolean;
} | null {
  if (!hasOnlyKeys(value, MEMORY_UPDATE_KEYS) || !isRecord(value)) {
    return null;
  }
  const memoryId = readMemoryId(value.id);
  if (memoryId === null) {
    return null;
  }

  const patch: {
    content?: string;
    importance?: number;
    sensitivity?: MemorySensitivity;
    subjectType?: SubjectType | null;
    subjectId?: string | null;
  } = {};
  let hasPatch = false;

  if (value.content !== undefined) {
    if (typeof value.content !== 'string') {
      return null;
    }
    patch.content = value.content;
    hasPatch = true;
  }
  if (value.importance !== undefined) {
    if (
      typeof value.importance !== 'number' ||
      !Number.isInteger(value.importance) ||
      value.importance < 1 ||
      value.importance > 10
    ) {
      return null;
    }
    patch.importance = value.importance;
    hasPatch = true;
  }
  if (value.sensitivity !== undefined) {
    const sensitivity = readEnumValue(value.sensitivity, MEMORY_SENSITIVITIES);
    if (sensitivity === null || sensitivity === undefined) {
      return null;
    }
    patch.sensitivity = sensitivity;
    hasPatch = true;
  }
  if (value.subject_type !== undefined || value.subject_id !== undefined) {
    const subjectType =
      value.subject_type === null ? null : readEnumValue(value.subject_type, SUBJECT_TYPES);
    const subjectId = value.subject_id;
    if (subjectType === null && subjectId === null) {
      patch.subjectType = null;
      patch.subjectId = null;
      hasPatch = true;
    } else {
      if (
        subjectType === undefined ||
        subjectType === null ||
        typeof subjectId !== 'string' ||
        subjectId.length === 0 ||
        subjectId.length > 200
      ) {
        return null;
      }
      patch.subjectType = subjectType;
      patch.subjectId = subjectId;
      hasPatch = true;
    }
  }
  if (!hasPatch) {
    return null;
  }

  const reason = readOptionalReason(value.reason);
  const includeSensitive = readOptionalBoolean(value.include_sensitive);
  if (reason === null || includeSensitive === null) {
    return null;
  }
  return {
    memoryId,
    patch,
    ...(reason === undefined ? {} : { reason }),
    includeSensitive: includeSensitive === true,
  };
}

function readMemorySupersedeParams(value: unknown): {
  oldMemoryId: string;
  newMemoryId: string;
  reason?: string;
  includeSensitive: boolean;
} | null {
  if (!hasOnlyKeys(value, MEMORY_SUPERSEDE_KEYS)) {
    return null;
  }
  const oldMemoryId = readMemoryId(value.old_id);
  const newMemoryId = readMemoryId(value.new_id);
  const reason = readOptionalReason(value.reason);
  const includeSensitive = readOptionalBoolean(value.include_sensitive);
  if (
    oldMemoryId === null ||
    newMemoryId === null ||
    reason === null ||
    includeSensitive === null
  ) {
    return null;
  }
  if (oldMemoryId === newMemoryId) {
    return null;
  }
  return {
    oldMemoryId,
    newMemoryId,
    ...(reason === undefined ? {} : { reason }),
    includeSensitive: includeSensitive === true,
  };
}

function readMemoryIdParam(value: unknown): string | null {
  if (!isRecord(value)) {
    return null;
  }
  return readMemoryId(value.id);
}

function hasOnlyKeys(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).every((key) => allowed.includes(key));
}

function readMemoryId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 100 ? value : null;
}

function readIncludeSensitive(value: unknown): boolean | null {
  if (!isRecord(value)) {
    return null;
  }
  const includeSensitive = readOptionalBoolean(value.include_sensitive);
  return includeSensitive === undefined ? false : includeSensitive;
}

function readOptionalReason(value: unknown): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length > 500) {
    return null;
  }
  const reason = value.trim();
  return reason.length === 0 ? undefined : reason;
}

function readEnumFilter<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | readonly T[] | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === 'string') {
    return allowed.includes(value as T) ? (value as T) : null;
  }
  if (!Array.isArray(value) || value.length === 0) {
    return null;
  }
  const result: T[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !allowed.includes(item as T)) {
      return null;
    }
    result.push(item as T);
  }
  return result;
}

function readEnumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === 'string' && allowed.includes(value as T) ? (value as T) : null;
}

function readOptionalInteger(value: unknown, min: number, max: number): number | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : null;
}

function readOptionalBoolean(value: unknown): boolean | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === 'boolean' ? value : null;
}

function memoryUnavailable(id: JsonRpcId): JsonRpcFailure {
  return failure(id, RPC_ERROR_CODES.memoryUnavailable, 'Memory unavailable');
}

function memoryFailure(id: JsonRpcId, error: unknown): JsonRpcFailure {
  if (error instanceof MemoryNotFoundError) {
    return failure(id, RPC_ERROR_CODES.memoryNotFound, 'Memory not found', {
      memory_id: error.memoryId,
    });
  }
  if (error instanceof MemoryValidationError) {
    return failure(id, RPC_ERROR_CODES.invalidParams, error.message);
  }
  if (error instanceof MemoryStateError) {
    return failure(id, RPC_ERROR_CODES.memoryState, error.message);
  }
  if (error instanceof MemoryPermissionError) {
    return failure(id, RPC_ERROR_CODES.memoryPermission, error.message);
  }
  if (error instanceof MemoryRejectedError) {
    return failure(id, RPC_ERROR_CODES.memoryRejected, error.message, {
      rejection_id: error.rejectionId,
    });
  }
  console.warn(`memory RPC failed: ${errorMessage(error)}`);
  return memoryUnavailable(id);
}

function toApiMemory(memory: MemoryRecord): MemorySummary {
  return {
    id: memory.id,
    kind: memory.kind,
    content: memory.content,
    origin: memory.origin,
    sensitivity: memory.sensitivity,
    scope_type: memory.scopeType,
    scope_id: memory.scopeId,
    authority: memory.authority,
    pinned: memory.pinned,
    subject_type: memory.subjectType,
    subject_id: memory.subjectId,
    importance: memory.importance,
    confidence: memory.confidence,
    status: memory.status,
    supersedes_id: memory.supersedesId,
    superseded_at: memory.supersededAt,
    created_at: memory.createdAt,
    updated_at: memory.updatedAt,
    last_retrieved_at: memory.lastRetrievedAt,
    retrieved_count: memory.retrievedCount,
    last_used_at: memory.lastUsedAt,
    used_count: memory.usedCount,
    feedback_score: memory.feedbackScore,
    evidence_count: memory.evidenceCount,
  };
}

function toApiEvidence(evidence: MemoryEvidenceRecord): MemoryEvidenceSummary {
  return {
    id: evidence.id,
    memory_id: evidence.memoryId,
    source_ref: evidence.sourceRef,
    observed_at: evidence.observedAt,
    session_ref: evidence.sessionRef,
    excerpt: evidence.excerpt,
    created_at: evidence.createdAt,
  };
}

function toApiExtractRun(run: ExtractRunRecord) {
  return {
    id: run.id,
    session_id: run.sessionId,
    from_event_id: run.fromEventId,
    to_event_id: run.toEventId,
    trigger: run.trigger,
    status: run.status,
    counts: {
      candidates_created: run.counts.candidatesCreated,
      candidates_merged: run.counts.candidatesMerged,
      conflicts_proposed: run.counts.conflictsProposed,
      skipped_count: run.counts.skippedCount,
    },
    model: run.model,
    cost_usd: run.costUsd,
    error: run.error,
    skip_reason: run.skipReason,
    started_at: run.startedAt,
    finished_at: run.finishedAt,
  };
}

function toApiDetail(memory: MemoryWithEvidence): MemoryDetail {
  return {
    memory: toApiMemory(memory),
    evidence: memory.evidence.map(toApiEvidence),
  };
}

function success(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function failure(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcFailure {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data === undefined ? {} : { data }),
    },
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
