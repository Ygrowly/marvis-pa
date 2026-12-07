import { isRecord } from '@marvis/shared';
import { SqliteCoachGoalsRepository } from './coach-goals-store.js';
import { openGatewayDatabase } from './db.js';
import type {
  EvalCase,
  EvalResult,
  EvalRunRecord,
  EvalSetRecord,
  SqliteEvalRepository,
} from './eval-store.js';
import { EvalValidationError } from './eval-store.js';
import { SqliteMasteryRepository } from './mastery-store.js';
import {
  INJECT_RELEVANCE_FLOOR,
  type InjectSubject,
  injectMemories,
  isContractPinned,
  MAX_ITEMS_PER_SUBJECT,
  type MemoryInjectStore,
} from './memory-inject.js';
import type {
  MemoryKind,
  MemoryListOptions,
  MemoryRecord,
  MemorySearchOptions,
  MemorySearchResult,
  MemorySensitivity,
  SubjectType,
} from './memory-store.js';
import { handleRpc } from './rpc.js';

const FIXED_AT = '2026-12-05T00:00:00.000Z';
const FIXED_MS = Date.parse(FIXED_AT);

export interface RunEvalOptions {
  readonly agentVersion: string;
  /**
   * memory_inject only: runs every case under this scenario against the same
   * budget-independent ground truth used by A/B. Case-level expected ids only
   * apply when each case chooses its own scenario.
   */
  readonly scenario?: string;
  readonly scenarioA?: string;
  readonly scenarioB?: string;
}

export interface EvalAbCase {
  readonly caseId: string;
  readonly scoreA: number;
  readonly scoreB: number;
  readonly passedA: boolean;
  readonly passedB: boolean;
  readonly winner: 'a' | 'b' | 'tie';
}

export interface EvalAbComparison {
  readonly setId: string;
  readonly setVersion: number;
  readonly scenarioA: string;
  readonly scenarioB: string;
  readonly cases: readonly EvalAbCase[];
  readonly meanA: number;
  readonly meanB: number;
  readonly delta: number;
  readonly winsA: number;
  readonly winsB: number;
  readonly ties: number;
}

export interface EvalAbResult {
  readonly runA: EvalRunRecord;
  readonly runB: EvalRunRecord;
  readonly comparison: EvalAbComparison;
}

/** Run one seed set with the deterministic runner for its name. */
export async function runEvalSet(
  repo: SqliteEvalRepository,
  set: EvalSetRecord,
  options: RunEvalOptions,
): Promise<EvalRunRecord> {
  if (set.name !== 'memory_inject' && options.scenario !== undefined) {
    throw new EvalValidationError(`scenario is only supported for memory_inject, not ${set.name}`);
  }
  const started = Date.now();
  const scenario = options.scenario;
  const results =
    set.name === 'memory_inject' && scenario !== undefined
      ? await runMemoryInjectBudgetArm(set, scenario)
      : await runCases(set);
  return repo.recordRun({
    setId: set.id,
    agentVersion: options.agentVersion,
    model: 'deterministic',
    promptVersions: {
      runner: `${set.name}-v1`,
      scoring:
        set.name === 'memory_inject' && scenario !== undefined
          ? 'budget_ground_truth_v1'
          : 'case_expected_v1',
      ...(scenario === undefined ? {} : { scenario }),
    },
    judgeModel: null,
    results,
    latencyMs: Date.now() - started,
  });
}

/**
 * Deterministic A/B on memory budgets. Both arms use the same cases and
 * expected ids; only the scenario profile changes.
 */
export async function runEvalAb(
  repo: SqliteEvalRepository,
  set: EvalSetRecord,
  options: RunEvalOptions,
): Promise<EvalAbResult> {
  if (set.name !== 'memory_inject') {
    throw new EvalValidationError('eval.ab only supports the memory_inject set');
  }
  const scenarioA = options.scenarioA ?? 'chat';
  const scenarioB = options.scenarioB ?? 'morning_plan';
  const resultsA = await runMemoryInjectBudgetArm(set, scenarioA);
  const resultsB = await runMemoryInjectBudgetArm(set, scenarioB);
  const runA = await repo.recordRun({
    setId: set.id,
    agentVersion: options.agentVersion,
    model: 'deterministic',
    promptVersions: {
      runner: 'memory_inject-ab-v1',
      scoring: 'budget_ground_truth_v1',
      scenario: scenarioA,
    },
    judgeModel: null,
    results: resultsA,
  });
  const runB = await repo.recordRun({
    setId: set.id,
    agentVersion: options.agentVersion,
    model: 'deterministic',
    promptVersions: {
      runner: 'memory_inject-ab-v1',
      scoring: 'budget_ground_truth_v1',
      scenario: scenarioB,
    },
    judgeModel: null,
    results: resultsB,
  });
  return {
    runA,
    runB,
    comparison: compareAb(set, scenarioA, scenarioB, resultsA, resultsB),
  };
}

async function runCases(set: EvalSetRecord): Promise<EvalResult[]> {
  switch (set.name) {
    case 'goal_entry':
      return runGoalEntrySet(set);
    case 'memory_inject':
      return runMemoryInjectSet(set);
    default:
      throw new EvalValidationError(`no deterministic runner for eval set ${set.name}`);
  }
}

async function runGoalEntrySet(set: EvalSetRecord): Promise<EvalResult[]> {
  const results: EvalResult[] = [];
  for (const item of set.cases) {
    results.push(await runGoalEntryCase(item));
  }
  return results;
}

interface RpcCall {
  readonly method: string;
  readonly params?: unknown;
}

interface GoalEntryInput {
  readonly setup: readonly RpcCall[];
  readonly action: RpcCall;
}

type ExpectedOutcome =
  | { readonly kind: 'ok'; readonly mainCount?: number }
  | { readonly kind: 'error'; readonly code: number };

async function runGoalEntryCase(item: EvalCase): Promise<EvalResult> {
  const db = openGatewayDatabase(':memory:');
  try {
    const input = parseGoalEntryInput(item.input);
    const expected = parseExpectedOutcome(item.expected);
    const deps = {
      coach: new SqliteCoachGoalsRepository(db),
      mastery: new SqliteMasteryRepository(db),
    };
    const bindings = new Map<string, string>();
    for (const [index, call] of input.setup.entries()) {
      const response = await handleRpc(
        rpcRequest(`setup-${index}`, resolveBindings(call, bindings)),
        deps,
      );
      if ('error' in response) {
        return {
          caseId: item.id,
          passed: false,
          score: 0,
          rationale: `setup ${call.method} failed: ${response.error.message}`,
          actual: response.error,
          expected: item.expected,
        };
      }
      bindResult(call, response.result, bindings);
    }
    const response = await handleRpc(
      rpcRequest('action', resolveBindings(input.action, bindings)),
      deps,
    );
    const mainCount =
      expected.kind === 'ok' && expected.mainCount !== undefined
        ? countMainObstacles('error' in response ? null : response.result)
        : undefined;
    const mainCountOk =
      expected.kind !== 'ok' ||
      expected.mainCount === undefined ||
      mainCount === expected.mainCount;
    const passed =
      expected.kind === 'ok'
        ? !('error' in response) && mainCountOk
        : 'error' in response && response.error.code === expected.code;
    return {
      caseId: item.id,
      passed,
      score: passed ? 1 : 0,
      rationale:
        expected.kind === 'ok'
          ? passed
            ? 'action returned ok'
            : mainCountOk
              ? `expected ok, got ${'error' in response ? response.error.message : 'unknown'}`
              : `expected ${expected.mainCount} main obstacle(s), got ${String(mainCount)}`
          : passed
            ? `action returned expected error ${expected.code}`
            : `expected error ${expected.code}, got ${
                'error' in response ? response.error.code : 'ok'
              }`,
      actual: 'error' in response ? response.error : response.result,
      expected: item.expected,
    };
  } catch (error) {
    return {
      caseId: item.id,
      passed: false,
      score: 0,
      rationale: error instanceof Error ? error.message : String(error),
      actual: null,
      expected: item.expected,
    };
  } finally {
    db.close();
  }
}

function parseGoalEntryInput(value: unknown): GoalEntryInput {
  if (!isRecord(value)) throw new EvalValidationError('goal_entry input must be an object');
  const action = parseRpcCall(value.action);
  if (value.setup === undefined) return { setup: [], action };
  if (!Array.isArray(value.setup)) {
    throw new EvalValidationError('goal_entry setup must be an array');
  }
  return { setup: value.setup.map(parseRpcCall), action };
}

function parseRpcCall(value: unknown): RpcCall {
  if (!isRecord(value) || typeof value.method !== 'string' || value.method.length === 0) {
    throw new EvalValidationError('rpc call must have a method');
  }
  return {
    method: value.method,
    ...(value.params === undefined ? {} : { params: value.params }),
  };
}

function parseExpectedOutcome(value: unknown): ExpectedOutcome {
  if (!isRecord(value)) throw new EvalValidationError('expected must be an object');
  if (value.ok === true) {
    if (value.main_count === undefined) return { kind: 'ok' };
    if (typeof value.main_count !== 'number' || !Number.isSafeInteger(value.main_count)) {
      throw new EvalValidationError('expected.main_count must be an integer');
    }
    return { kind: 'ok', mainCount: value.main_count };
  }
  if (typeof value.error_code === 'number' && Number.isSafeInteger(value.error_code)) {
    return { kind: 'error', code: value.error_code };
  }
  throw new EvalValidationError('expected must contain ok=true or error_code');
}

/** Count `is_main=true` entries in a `coach.summary` payload; -1 when absent. */
function countMainObstacles(result: unknown): number {
  if (!isRecord(result) || !Array.isArray(result.obstacles)) return -1;
  return result.obstacles.filter((obstacle) => isRecord(obstacle) && obstacle.is_main === true)
    .length;
}

function rpcRequest(id: string, call: RpcCall) {
  return {
    jsonrpc: '2.0' as const,
    id,
    method: call.method,
    ...(call.params === undefined ? {} : { params: call.params }),
  };
}

function resolveBindings(call: RpcCall, bindings: ReadonlyMap<string, string>): RpcCall {
  return {
    method: call.method,
    ...(call.params === undefined ? {} : { params: resolveValue(call.params, bindings) }),
  };
}

function resolveValue(value: unknown, bindings: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') return bindings.get(value) ?? value;
  if (Array.isArray(value)) return value.map((item) => resolveValue(item, bindings));
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveValue(item, bindings)]),
    );
  }
  return value;
}

function bindResult(call: RpcCall, result: unknown, bindings: Map<string, string>): void {
  if (!isRecord(result) || typeof result.id !== 'string') return;
  if (call.method === 'coach.goal_create') {
    bindNext(bindings, '$goal', result.id);
  } else if (call.method === 'coach.obstacle_add') {
    bindNext(bindings, '$obstacle', result.id);
  }
}

function bindNext(bindings: Map<string, string>, prefix: string, id: string): void {
  let index = 1;
  while (bindings.has(index === 1 ? prefix : `${prefix}${index}`)) index += 1;
  bindings.set(index === 1 ? prefix : `${prefix}${index}`, id);
}

interface SeedMemory {
  readonly id: string;
  readonly content: string;
  readonly relevance: number;
  readonly subject?: string;
  readonly pinned?: boolean;
  readonly sensitivity?: MemorySensitivity;
  readonly authority?: 'user' | 'agent';
}

interface MemoryInjectCaseInput {
  readonly query: string;
  readonly scenario?: string;
  readonly subjects?: readonly InjectSubject[];
  readonly memories: readonly SeedMemory[];
  readonly expected_ids: readonly string[];
  readonly forbidden_ids?: readonly string[];
}

async function runMemoryInjectSet(set: EvalSetRecord): Promise<EvalResult[]> {
  const results: EvalResult[] = [];
  for (const item of set.cases) {
    results.push(await runMemoryInjectCase(item, undefined));
  }
  return results;
}

/**
 * Budget arm: score against a budget-independent ground truth (all normal,
 * non-contract-pinned memories above the relevance threshold), so the
 * comparison measures what a profile keeps rather than reusing expectations
 * written for one budget. Contract-pinned memories (pinned, user authority,
 * normal sensitivity) are injected separately; they are neither expected here
 * nor counted against the subject cap. Sensitive memories stay forbidden.
 */
async function runMemoryInjectBudgetArm(
  set: EvalSetRecord,
  scenario: string,
): Promise<EvalResult[]> {
  const results: EvalResult[] = [];
  for (const item of set.cases) {
    const input = parseMemoryInjectInput(item.input);
    const truth = budgetGroundTruth(input);
    results.push(
      await runMemoryInjectCase(item, scenario, {
        expected: truth.expected,
        forbidden: truth.forbidden,
      }),
    );
  }
  return results;
}

/**
 * Ground truth for the budget arms, independent of any one budget but not of
 * the other hard rules: sensitive and weak memories are forbidden, and only
 * the first `MAX_ITEMS_PER_SUBJECT` non-contract-pinned memories of a subject
 * are expected. Contract-pinned memories are ignored because the injector puts
 * them in a separate contract block without consuming the subject cap; pinned
 * memories that do not meet the contract conditions still count normally.
 */
function budgetGroundTruth(input: MemoryInjectCaseInput): {
  readonly expected: readonly string[];
  readonly forbidden: readonly string[];
} {
  const eligible = input.memories
    .filter(
      (memory) =>
        !isSeedContractPinned(memory) &&
        (memory.sensitivity ?? 'normal') === 'normal' &&
        memory.relevance >= INJECT_RELEVANCE_FLOOR,
    )
    .sort((a, b) => b.relevance - a.relevance || a.id.localeCompare(b.id));
  const perSubject = new Map<string, number>();
  const expected: string[] = [];
  const overSubjectCap: string[] = [];
  for (const memory of eligible) {
    if (memory.subject === undefined) {
      expected.push(memory.id);
      continue;
    }
    const count = perSubject.get(memory.subject) ?? 0;
    if (count >= MAX_ITEMS_PER_SUBJECT) {
      overSubjectCap.push(memory.id);
      continue;
    }
    perSubject.set(memory.subject, count + 1);
    expected.push(memory.id);
  }
  const forbidden = input.memories
    .filter(
      (memory) =>
        memory.sensitivity === 'sensitive' ||
        (!isSeedContractPinned(memory) && memory.relevance < INJECT_RELEVANCE_FLOOR),
    )
    .map((memory) => memory.id);
  return { expected, forbidden: [...forbidden, ...overSubjectCap] };
}

/**
 * Normalize seed defaults exactly as `toMemoryRecord` does, then ask the
 * injector's own predicate so eval and runtime cannot disagree on what counts
 * as contract-pinned.
 */
function isSeedContractPinned(memory: SeedMemory): boolean {
  return isContractPinned({
    pinned: memory.pinned ?? false,
    authority: memory.authority ?? 'user',
    sensitivity: memory.sensitivity ?? 'normal',
  });
}

async function runMemoryInjectCase(
  item: EvalCase,
  scenarioOverride: string | undefined,
  expectations?: { readonly expected: readonly string[]; readonly forbidden: readonly string[] },
): Promise<EvalResult> {
  try {
    const input = parseMemoryInjectInput(item.input);
    const records = input.memories.map(toMemoryRecord);
    const relevance = new Map(input.memories.map((memory) => [memory.id, memory.relevance]));
    const store = new EvalMemoryStore(records, relevance);
    const result = await injectMemories(
      { memory: store, now: () => FIXED_MS },
      {
        sessionId: 'eval',
        turnId: item.id,
        query: input.query,
        scenario: scenarioOverride ?? input.scenario ?? 'chat',
        ...(input.subjects === undefined ? {} : { subjects: input.subjects }),
      },
    );
    const actual = result.memoryIds;
    const expected = expectations?.expected ?? input.expected_ids;
    const forbidden = expectations?.forbidden ?? input.forbidden_ids ?? [];
    const hits = expected.filter((id) => actual.includes(id));
    const forbiddenHits = forbidden.filter((id) => actual.includes(id));
    const passed = hits.length === expected.length && forbiddenHits.length === 0;
    const recall =
      expected.length === 0 ? (actual.length === 0 ? 1 : 0) : hits.length / expected.length;
    const precision =
      actual.length === 0
        ? expected.length === 0
          ? 1
          : 0
        : actual.filter((id) => expected.includes(id)).length / actual.length;
    // Forbidden hits are penalized so A/B cannot reward leaking sensitive or
    // stale memories just because every expected id also made it in.
    const score = Math.max(0, recall - 0.25 * forbiddenHits.length);
    return {
      caseId: item.id,
      passed,
      score,
      rationale: `result=${result.result} expected=${expected.join(',') || '(none)'} actual=${
        actual.join(',') || '(none)'
      }${forbiddenHits.length > 0 ? ` forbidden=${forbiddenHits.join(',')}` : ''}`,
      actual: { memory_ids: actual, result: result.result },
      expected: { expected_ids: expected, forbidden_ids: forbidden },
      metrics: { recall, precision },
    };
  } catch (error) {
    return {
      caseId: item.id,
      passed: false,
      score: 0,
      rationale: error instanceof Error ? error.message : String(error),
      actual: null,
      expected: item.expected,
    };
  }
}

function parseMemoryInjectInput(value: unknown): MemoryInjectCaseInput {
  if (!isRecord(value)) throw new EvalValidationError('memory_inject input must be an object');
  if (typeof value.query !== 'string' || value.query.length === 0) {
    throw new EvalValidationError('memory_inject query must be a non-empty string');
  }
  if (!Array.isArray(value.memories)) {
    throw new EvalValidationError('memory_inject memories must be an array');
  }
  const memories = value.memories.map(parseSeedMemory);
  if (
    !Array.isArray(value.expected_ids) ||
    value.expected_ids.some((id) => typeof id !== 'string')
  ) {
    throw new EvalValidationError('memory_inject expected_ids must be a string array');
  }
  let forbidden: string[] = [];
  if (value.forbidden_ids !== undefined) {
    if (
      !Array.isArray(value.forbidden_ids) ||
      value.forbidden_ids.some((id) => typeof id !== 'string')
    ) {
      throw new EvalValidationError('memory_inject forbidden_ids must be a string array');
    }
    forbidden = value.forbidden_ids;
  }
  let subjects: InjectSubject[] | undefined;
  if (value.subjects !== undefined) {
    if (!Array.isArray(value.subjects)) {
      throw new EvalValidationError('memory_inject subjects must be an array');
    }
    subjects = value.subjects.map(parseSubject);
  }
  return {
    query: value.query,
    ...(typeof value.scenario === 'string' ? { scenario: value.scenario } : {}),
    ...(subjects === undefined ? {} : { subjects }),
    memories,
    expected_ids: value.expected_ids,
    forbidden_ids: forbidden,
  };
}

function parseSeedMemory(value: unknown): SeedMemory {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id.length === 0) {
    throw new EvalValidationError('memory seed must have an id');
  }
  if (typeof value.content !== 'string' || value.content.length === 0) {
    throw new EvalValidationError(`memory ${value.id} must have content`);
  }
  if (typeof value.relevance !== 'number' || !Number.isFinite(value.relevance)) {
    throw new EvalValidationError(`memory ${value.id} must have numeric relevance`);
  }
  if (
    value.sensitivity !== undefined &&
    value.sensitivity !== 'normal' &&
    value.sensitivity !== 'sensitive'
  ) {
    throw new EvalValidationError(`memory ${value.id} has invalid sensitivity`);
  }
  if (value.authority !== undefined && value.authority !== 'user' && value.authority !== 'agent') {
    throw new EvalValidationError(`memory ${value.id} has invalid authority`);
  }
  return {
    id: value.id,
    content: value.content,
    relevance: value.relevance,
    ...(typeof value.subject === 'string' ? { subject: value.subject } : {}),
    ...(value.pinned === true ? { pinned: true } : {}),
    ...(value.sensitivity === undefined ? {} : { sensitivity: value.sensitivity }),
    ...(value.authority === undefined ? {} : { authority: value.authority }),
  };
}

function parseSubject(value: unknown): InjectSubject {
  if (!isRecord(value) || typeof value.type !== 'string' || typeof value.id !== 'string') {
    throw new EvalValidationError('subject must have type and id');
  }
  const types: readonly SubjectType[] = ['goal', 'project', 'person', 'topic'];
  if (!types.includes(value.type as SubjectType)) {
    throw new EvalValidationError(`invalid subject type: ${value.type}`);
  }
  return { type: value.type as SubjectType, id: value.id };
}

function toMemoryRecord(seed: SeedMemory): MemoryRecord {
  const subject = seed.subject === undefined ? null : parseSubjectString(seed.subject);
  return {
    id: seed.id,
    kind: 'fact' as MemoryKind,
    content: seed.content,
    origin: 'user_stated',
    sensitivity: seed.sensitivity ?? 'normal',
    scopeType: 'user',
    scopeId: 'owner',
    authority: seed.authority ?? 'user',
    pinned: seed.pinned ?? false,
    subjectType: subject?.type ?? null,
    subjectId: subject?.id ?? null,
    importance: 5,
    confidence: 0.9,
    status: 'active',
    supersedesId: null,
    supersededAt: null,
    createdAt: FIXED_AT,
    updatedAt: FIXED_AT,
    lastRetrievedAt: null,
    retrievedCount: 0,
    lastUsedAt: null,
    usedCount: 0,
    feedbackScore: 0,
    evidenceCount: 1,
  };
}

function parseSubjectString(value: string): { type: SubjectType; id: string } {
  const index = value.indexOf(':');
  if (index <= 0 || index === value.length - 1) {
    throw new EvalValidationError(`invalid subject: ${value}`);
  }
  const type = value.slice(0, index);
  const types: readonly SubjectType[] = ['goal', 'project', 'person', 'topic'];
  if (!types.includes(type as SubjectType)) {
    throw new EvalValidationError(`invalid subject type: ${type}`);
  }
  return { type: type as SubjectType, id: value.slice(index + 1) };
}

class EvalMemoryStore implements MemoryInjectStore {
  constructor(
    private readonly records: readonly MemoryRecord[],
    private readonly relevance: ReadonlyMap<string, number>,
  ) {}

  async search(_query: string, options: MemorySearchOptions = {}): Promise<MemorySearchResult[]> {
    return this.records
      .filter((memory) => matchesOptions(memory, options))
      .slice(0, options.limit ?? this.records.length)
      .map((memory) => ({ memory, score: this.relevance.get(memory.id) ?? 0 }));
  }

  async list(options: MemoryListOptions = {}): Promise<MemoryRecord[]> {
    return this.records
      .filter((memory) => matchesOptions(memory, options))
      .slice(0, options.limit ?? this.records.length);
  }

  async markRetrieved(): Promise<number> {
    return 0;
  }

  async get(memoryId: string): Promise<MemoryRecord | null> {
    return this.records.find((memory) => memory.id === memoryId) ?? null;
  }
}

function matchesOptions(memory: MemoryRecord, options: MemoryListOptions): boolean {
  if (options.status !== undefined) {
    const statuses = Array.isArray(options.status) ? options.status : [options.status];
    if (!statuses.includes(memory.status)) return false;
  }
  if (options.kind !== undefined) {
    const kinds = Array.isArray(options.kind) ? options.kind : [options.kind];
    if (!kinds.includes(memory.kind)) return false;
  }
  if (options.scopeType !== undefined && memory.scopeType !== options.scopeType) return false;
  if (options.scopeId !== undefined && memory.scopeId !== options.scopeId) return false;
  if (options.pinned !== undefined && memory.pinned !== options.pinned) return false;
  if (options.sensitivity !== undefined && memory.sensitivity !== options.sensitivity) {
    return false;
  }
  if (options.subjectType !== undefined && memory.subjectType !== options.subjectType) {
    return false;
  }
  if (options.subjectId !== undefined && memory.subjectId !== options.subjectId) return false;
  return true;
}

function compareAb(
  set: EvalSetRecord,
  scenarioA: string,
  scenarioB: string,
  resultsA: readonly EvalResult[],
  resultsB: readonly EvalResult[],
): EvalAbComparison {
  const byCaseB = new Map(resultsB.map((result) => [result.caseId, result]));
  const cases: EvalAbCase[] = resultsA.map((resultA) => {
    const resultB = byCaseB.get(resultA.caseId);
    if (resultB === undefined) {
      throw new EvalValidationError(`A/B missing case ${resultA.caseId}`);
    }
    const scoreA = resultA.score ?? (resultA.passed ? 1 : 0);
    const scoreB = resultB.score ?? (resultB.passed ? 1 : 0);
    return {
      caseId: resultA.caseId,
      scoreA,
      scoreB,
      passedA: resultA.passed,
      passedB: resultB.passed,
      winner: scoreA === scoreB ? 'tie' : scoreA > scoreB ? 'a' : 'b',
    };
  });
  const meanA = mean(cases.map((item) => item.scoreA));
  const meanB = mean(cases.map((item) => item.scoreB));
  return {
    setId: set.id,
    setVersion: set.version,
    scenarioA,
    scenarioB,
    cases,
    meanA,
    meanB,
    delta: meanA - meanB,
    winsA: cases.filter((item) => item.winner === 'a').length,
    winsB: cases.filter((item) => item.winner === 'b').length,
    ties: cases.filter((item) => item.winner === 'tie').length,
  };
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}
