import { isRecord, RPC_ERROR_CODES } from '@marvis/shared';
import { runEvalAb, runEvalSet } from './eval-runner.js';
import { ensureEvalSeedSets } from './eval-seed.js';
import {
  EvalNotFoundError,
  type EvalRunRecord,
  type EvalSetRecord,
  EvalStateError,
  EvalValidationError,
  type SqliteEvalRepository,
} from './eval-store.js';
import type { JsonRpcFailure, JsonRpcId, JsonRpcResponse } from './rpc.js';

const SET_LIST_KEYS = ['name'] as const;
const SET_GET_KEYS = ['name', 'version'] as const;
const RUN_KEYS = ['name', 'version', 'agent_version', 'scenario'] as const;
const RUN_LIST_KEYS = ['set_id'] as const;
const AB_KEYS = ['name', 'version', 'agent_version', 'scenario_a', 'scenario_b'] as const;

/**
 * JSON-RPC `eval.*` methods. Runs are deterministic in v1: the goal_entry
 * runner drives real coach RPCs on a fresh in-memory DB, and memory_inject
 * drives the real injection core against a fake store.
 */
export async function handleEvalRpc(
  method: string,
  id: JsonRpcId,
  params: unknown,
  evalRepo: SqliteEvalRepository | undefined,
): Promise<JsonRpcResponse> {
  if (evalRepo === undefined) {
    return failure(id, RPC_ERROR_CODES.evalUnavailable, 'Eval unavailable');
  }
  switch (method) {
    case 'eval.set_list':
      return setList(id, params, evalRepo);
    case 'eval.set_get':
      return setGet(id, params, evalRepo);
    case 'eval.run':
      return run(id, params, evalRepo);
    case 'eval.run_list':
      return runList(id, params, evalRepo);
    case 'eval.ab':
      return ab(id, params, evalRepo);
    case 'eval.seed':
      return seed(id, params, evalRepo);
    default:
      return failure(id, RPC_ERROR_CODES.methodNotFound, 'Method not found');
  }
}

async function setList(
  id: JsonRpcId,
  params: unknown,
  repo: SqliteEvalRepository,
): Promise<JsonRpcResponse> {
  if (params !== undefined && !hasOnlyKeys(params, SET_LIST_KEYS)) return invalidParams(id);
  let name: string | null | undefined;
  if (isRecord(params) && params.name !== undefined) {
    name = readString(params.name);
    if (name === null) return invalidParams(id);
  }
  return wrap(id, async () => {
    const sets = await repo.listSets(name ?? undefined);
    return sets.map(toApiSetSummary);
  });
}

async function setGet(
  id: JsonRpcId,
  params: unknown,
  repo: SqliteEvalRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, SET_GET_KEYS)) return invalidParams(id);
  const name = readString(params.name);
  if (name === null) return invalidParams(id);
  const version = readOptionalVersion(params.version);
  if (version === undefined) return invalidParams(id);
  return wrap(id, async () => {
    const set = await repo.getSetByName(name, version ?? undefined);
    if (set === null) throw new EvalNotFoundError(`eval set ${name} not found`);
    return toApiSetDetail(set);
  });
}

async function run(
  id: JsonRpcId,
  params: unknown,
  repo: SqliteEvalRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, RUN_KEYS)) return invalidParams(id);
  const name = readString(params.name);
  const agentVersion = readString(params.agent_version);
  if (name === null || agentVersion === null) return invalidParams(id);
  const version = readOptionalVersion(params.version);
  const scenario = readOptionalString(params.scenario);
  if (version === undefined || scenario === undefined) {
    return invalidParams(id);
  }
  return wrap(id, async () => {
    const set = await requireSet(repo, name, version);
    const record = await runEvalSet(repo, set, {
      agentVersion,
      ...(scenario === null ? {} : { scenario }),
    });
    return toApiRun(record);
  });
}

async function runList(
  id: JsonRpcId,
  params: unknown,
  repo: SqliteEvalRepository,
): Promise<JsonRpcResponse> {
  if (params !== undefined && !hasOnlyKeys(params, RUN_LIST_KEYS)) return invalidParams(id);
  let setId: string | null | undefined;
  if (isRecord(params) && params.set_id !== undefined) {
    setId = readString(params.set_id);
    if (setId === null) return invalidParams(id);
  }
  return wrap(id, async () => {
    const runs = await repo.listRuns(setId ?? undefined);
    return runs.map(toApiRun);
  });
}

async function ab(
  id: JsonRpcId,
  params: unknown,
  repo: SqliteEvalRepository,
): Promise<JsonRpcResponse> {
  if (!hasOnlyKeys(params, AB_KEYS)) return invalidParams(id);
  const agentVersion = readString(params.agent_version);
  if (agentVersion === null) return invalidParams(id);
  let name = 'memory_inject';
  if (params.name !== undefined) {
    const parsed = readString(params.name);
    if (parsed === null) return invalidParams(id);
    name = parsed;
  }
  const version = readOptionalVersion(params.version);
  const scenarioA = readOptionalString(params.scenario_a);
  const scenarioB = readOptionalString(params.scenario_b);
  if (version === undefined || scenarioA === undefined || scenarioB === undefined) {
    return invalidParams(id);
  }
  return wrap(id, async () => {
    const set = await requireSet(repo, name, version);
    const result = await runEvalAb(repo, set, {
      agentVersion,
      ...(scenarioA === null ? {} : { scenarioA }),
      ...(scenarioB === null ? {} : { scenarioB }),
    });
    return {
      run_a: toApiRun(result.runA),
      run_b: toApiRun(result.runB),
      comparison: result.comparison,
    };
  });
}

async function seed(
  id: JsonRpcId,
  params: unknown,
  repo: SqliteEvalRepository,
): Promise<JsonRpcResponse> {
  if (params !== undefined && !hasOnlyKeys(params, [])) return invalidParams(id);
  return wrap(id, () => ensureEvalSeedSets(repo));
}

async function requireSet(
  repo: SqliteEvalRepository,
  name: string,
  version: number | null,
): Promise<EvalSetRecord> {
  const set = await repo.getSetByName(name, version ?? undefined);
  if (set === null) {
    throw new EvalNotFoundError(
      version === null ? `eval set ${name} not found` : `eval set ${name} v${version} not found`,
    );
  }
  return set;
}

function toApiSetSummary(set: EvalSetRecord) {
  return {
    id: set.id,
    name: set.name,
    version: set.version,
    case_count: set.cases.length,
    created_at: set.createdAt,
  };
}

function toApiSetDetail(set: EvalSetRecord) {
  return {
    ...toApiSetSummary(set),
    cases: set.cases,
    rubric: set.rubric,
    judge_config: set.judgeConfig,
  };
}

function toApiRun(record: EvalRunRecord) {
  return {
    id: record.id,
    set_id: record.setId,
    set_version: record.setVersion,
    agent_version: record.agentVersion,
    model: record.model,
    prompt_versions: record.promptVersions,
    judge_model: record.judgeModel,
    results: record.results,
    pass_rate: record.passRate,
    score: record.score,
    latency_ms: record.latencyMs,
    cost_usd: record.costUsd,
    gate_status: record.gateStatus,
    gate_notes: record.gateNotes,
    status: record.status,
    started_at: record.startedAt,
    finished_at: record.finishedAt,
  };
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** `null` means "latest"; `undefined` means the field was present but invalid. */
function readOptionalString(value: unknown): string | null | undefined {
  if (value === undefined) return null;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readOptionalVersion(value: unknown): number | null | undefined {
  if (value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    return undefined;
  }
  return value;
}

function hasOnlyKeys(value: unknown, allowed: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).every((key) => allowed.includes(key));
}

function invalidParams(id: JsonRpcId): JsonRpcFailure {
  return failure(id, RPC_ERROR_CODES.invalidParams, 'Invalid params');
}

async function wrap(id: JsonRpcId, fn: () => Promise<unknown> | unknown): Promise<JsonRpcResponse> {
  try {
    return { jsonrpc: '2.0', id, result: await fn() };
  } catch (error) {
    return evalFailure(id, error);
  }
}

function evalFailure(id: JsonRpcId, error: unknown): JsonRpcFailure {
  if (error instanceof EvalNotFoundError) {
    return failure(id, RPC_ERROR_CODES.evalNotFound, error.message);
  }
  if (error instanceof EvalValidationError) {
    return failure(id, RPC_ERROR_CODES.invalidParams, error.message);
  }
  if (error instanceof EvalStateError) {
    return failure(id, RPC_ERROR_CODES.evalState, error.message);
  }
  console.warn(`eval RPC failed: ${error instanceof Error ? error.message : String(error)}`);
  return failure(id, RPC_ERROR_CODES.evalUnavailable, 'Eval unavailable');
}

function failure(id: JsonRpcId, code: number, message: string): JsonRpcFailure {
  return { jsonrpc: '2.0', id, error: { code, message } };
}
