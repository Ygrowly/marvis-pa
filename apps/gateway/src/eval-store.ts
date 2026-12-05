import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const MAX_NAME_CHARS = 100;
const MAX_CASE_ID_CHARS = 100;
const MAX_CASES = 200;
const MAX_RESULTS = 200;
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

export const EVAL_SEVERITIES = ['P0', 'P1', 'P2'] as const;
export type EvalSeverity = (typeof EVAL_SEVERITIES)[number];

export const EVAL_GATE_STATUSES = ['pass', 'fail', 'not_applicable'] as const;
export type EvalGateStatus = (typeof EVAL_GATE_STATUSES)[number];

export class EvalNotFoundError extends Error {}
export class EvalValidationError extends Error {}
export class EvalStateError extends Error {}

export interface EvalCase {
  readonly id: string;
  readonly input: unknown;
  readonly expected: unknown;
  readonly tags?: readonly string[];
  readonly severity?: EvalSeverity;
  readonly source_badcase_id?: string | null;
}

export interface CreateEvalSetInput {
  readonly name: string;
  readonly cases: readonly EvalCase[];
  readonly rubric?: unknown;
  readonly judgeConfig?: unknown;
}

export interface EvalSetRecord {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly cases: readonly EvalCase[];
  readonly rubric: unknown | null;
  readonly judgeConfig: unknown | null;
  readonly createdAt: string;
}

export interface EvalResult {
  readonly caseId: string;
  readonly passed: boolean;
  readonly score?: number;
  readonly rationale?: string;
  readonly actual?: unknown;
  readonly expected?: unknown;
  readonly metrics?: Readonly<Record<string, number>>;
}

export interface RecordEvalRunInput {
  readonly setId: string;
  readonly agentVersion: string;
  readonly model: string;
  readonly promptVersions: Readonly<Record<string, string>>;
  readonly judgeModel?: string | null;
  readonly results: readonly EvalResult[];
  readonly latencyMs?: number | null;
  readonly costUsd?: number | null;
  readonly gateStatus?: EvalGateStatus;
  readonly gateNotes?: string | null;
  readonly startedAt?: string;
  readonly finishedAt?: string;
}

export interface EvalRunRecord {
  readonly id: string;
  readonly setId: string;
  readonly setVersion: number;
  readonly agentVersion: string;
  readonly model: string;
  readonly promptVersions: Record<string, string>;
  readonly judgeModel: string | null;
  readonly results: readonly EvalResult[];
  readonly passRate: number;
  readonly score: number | null;
  readonly latencyMs: number | null;
  readonly costUsd: number | null;
  readonly gateStatus: EvalGateStatus;
  readonly gateNotes: string | null;
  readonly status: 'running' | 'completed' | 'failed';
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface EvalStoreOptions {
  readonly now?: () => number;
}

interface EvalSetRow {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly cases_json: string;
  readonly rubric_json: string | null;
  readonly judge_config_json: string | null;
  readonly created_at: string;
}

interface EvalRunRow {
  readonly id: string;
  readonly set_id: string;
  readonly set_version: number;
  readonly agent_version: string;
  readonly model: string;
  readonly prompt_versions_json: string;
  readonly judge_model: string | null;
  readonly results_json: string;
  readonly pass_rate: number;
  readonly score: number | null;
  readonly latency_ms: number | null;
  readonly cost_usd: number | null;
  readonly gate_status: string;
  readonly gate_notes: string | null;
  readonly status: string;
  readonly started_at: string;
  readonly finished_at: string | null;
}

/**
 * SQLite persistence for eval sets and runs. Sets are append-only by version;
 * runs pin the set version and every input needed to compare two scores.
 */
export class SqliteEvalRepository {
  private readonly now: () => number;

  constructor(
    private readonly db: DatabaseSync,
    options: EvalStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  async createSet(input: CreateEvalSetInput): Promise<EvalSetRecord> {
    const name = normalizeName(input.name);
    const cases = normalizeCases(input.cases);
    const rubric = normalizeOptionalJson(input.rubric, 'rubric');
    const judgeConfig = normalizeOptionalJson(input.judgeConfig, 'judge_config');
    const id = `evs-${randomUUID()}`;
    const createdAt = this.timestamp();
    this.transaction(() => {
      const row = this.db
        .prepare('SELECT COALESCE(MAX(version), 0) AS version FROM eval_sets WHERE name = ?')
        .get(name) as unknown as { version: number };
      const version = Number(row.version) + 1;
      this.db
        .prepare(
          `
            INSERT INTO eval_sets
              (id, name, version, cases_json, rubric_json, judge_config_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `,
        )
        .run(id, name, version, JSON.stringify(cases), rubric, judgeConfig, createdAt);
    });
    return this.requireSet(id);
  }

  async getSet(id: string): Promise<EvalSetRecord | null> {
    const row = this.db
      .prepare(
        `
          SELECT id, name, version, cases_json, rubric_json, judge_config_json, created_at
          FROM eval_sets
          WHERE id = ?
        `,
      )
      .get(id) as unknown as EvalSetRow | undefined;
    return row === undefined ? null : mapSetRow(row);
  }

  async getSetByName(name: string, version?: number): Promise<EvalSetRecord | null> {
    const normalized = normalizeName(name);
    const row =
      version === undefined
        ? (this.db
            .prepare(
              `
                SELECT id, name, version, cases_json, rubric_json, judge_config_json, created_at
                FROM eval_sets
                WHERE name = ?
                ORDER BY version DESC
                LIMIT 1
              `,
            )
            .get(normalized) as unknown as EvalSetRow | undefined)
        : (this.db
            .prepare(
              `
                SELECT id, name, version, cases_json, rubric_json, judge_config_json, created_at
                FROM eval_sets
                WHERE name = ? AND version = ?
              `,
            )
            .get(normalized, normalizeVersion(version)) as unknown as EvalSetRow | undefined);
    return row === undefined ? null : mapSetRow(row);
  }

  async listSets(name?: string): Promise<EvalSetRecord[]> {
    const rows =
      name === undefined
        ? (this.db
            .prepare(
              `
                SELECT id, name, version, cases_json, rubric_json, judge_config_json, created_at
                FROM eval_sets
                ORDER BY name ASC, version DESC
              `,
            )
            .all() as unknown as EvalSetRow[])
        : (this.db
            .prepare(
              `
                SELECT id, name, version, cases_json, rubric_json, judge_config_json, created_at
                FROM eval_sets
                WHERE name = ?
                ORDER BY version DESC
              `,
            )
            .all(normalizeName(name)) as unknown as EvalSetRow[]);
    return rows.map(mapSetRow);
  }

  async recordRun(input: RecordEvalRunInput): Promise<EvalRunRecord> {
    const set = this.requireSet(input.setId);
    const agentVersion = requireText(input.agentVersion, 'agent_version', 200);
    const model = requireText(input.model, 'model', 200);
    const promptVersions = normalizePromptVersions(input.promptVersions);
    const judgeModel = normalizeOptionalText(input.judgeModel, 'judge_model', 200);
    const results = normalizeResults(input.results, set.cases);
    const passRate = results.filter((result) => result.passed).length / results.length;
    const scores = results.map((result) => result.score);
    const score = scores.every((value): value is number => typeof value === 'number')
      ? scores.reduce((sum, value) => sum + value, 0) / scores.length
      : null;
    const latencyMs = normalizeOptionalNonNegativeInteger(input.latencyMs, 'latency_ms');
    const costUsd = normalizeOptionalNonNegativeNumber(input.costUsd, 'cost_usd');
    const gateStatus = input.gateStatus ?? 'not_applicable';
    if (!(EVAL_GATE_STATUSES as readonly string[]).includes(gateStatus)) {
      throw new EvalValidationError(`invalid gate_status: ${String(gateStatus)}`);
    }
    const gateNotes = normalizeOptionalText(input.gateNotes, 'gate_notes', 500);
    const startedAt = input.startedAt ?? this.timestamp();
    const finishedAt = input.finishedAt ?? this.timestamp();
    const id = `evr-${randomUUID()}`;
    this.db
      .prepare(
        `
          INSERT INTO eval_runs
            (id, set_id, set_version, agent_version, model, prompt_versions_json,
             judge_model, results_json, pass_rate, score, latency_ms, cost_usd,
             gate_status, gate_notes, status, started_at, finished_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?)
        `,
      )
      .run(
        id,
        set.id,
        set.version,
        agentVersion,
        model,
        JSON.stringify(promptVersions),
        judgeModel,
        JSON.stringify(results),
        passRate,
        score,
        latencyMs,
        costUsd,
        gateStatus,
        gateNotes,
        startedAt,
        finishedAt,
      );
    return this.requireRun(id);
  }

  async getRun(id: string): Promise<EvalRunRecord | null> {
    const row = this.db
      .prepare(
        `
          SELECT id, set_id, set_version, agent_version, model, prompt_versions_json,
                 judge_model, results_json, pass_rate, score, latency_ms, cost_usd,
                 gate_status, gate_notes, status, started_at, finished_at
          FROM eval_runs
          WHERE id = ?
        `,
      )
      .get(id) as unknown as EvalRunRow | undefined;
    return row === undefined ? null : mapRunRow(row);
  }

  async listRuns(setId?: string): Promise<EvalRunRecord[]> {
    const rows =
      setId === undefined
        ? (this.db
            .prepare(
              `
                SELECT id, set_id, set_version, agent_version, model, prompt_versions_json,
                       judge_model, results_json, pass_rate, score, latency_ms, cost_usd,
                       gate_status, gate_notes, status, started_at, finished_at
                FROM eval_runs
                ORDER BY started_at DESC, id ASC
                LIMIT 100
              `,
            )
            .all() as unknown as EvalRunRow[])
        : (this.db
            .prepare(
              `
                SELECT id, set_id, set_version, agent_version, model, prompt_versions_json,
                       judge_model, results_json, pass_rate, score, latency_ms, cost_usd,
                       gate_status, gate_notes, status, started_at, finished_at
                FROM eval_runs
                WHERE set_id = ?
                ORDER BY started_at DESC, id ASC
                LIMIT 100
              `,
            )
            .all(setId) as unknown as EvalRunRow[]);
    return rows.map(mapRunRow);
  }

  private requireSet(id: string): EvalSetRecord {
    const row = this.db
      .prepare(
        `
          SELECT id, name, version, cases_json, rubric_json, judge_config_json, created_at
          FROM eval_sets
          WHERE id = ?
        `,
      )
      .get(id) as unknown as EvalSetRow | undefined;
    if (row === undefined) throw new EvalNotFoundError(`eval set ${id} not found`);
    return mapSetRow(row);
  }

  private requireRun(id: string): EvalRunRecord {
    const row = this.db
      .prepare(
        `
          SELECT id, set_id, set_version, agent_version, model, prompt_versions_json,
                 judge_model, results_json, pass_rate, score, latency_ms, cost_usd,
                 gate_status, gate_notes, status, started_at, finished_at
          FROM eval_runs
          WHERE id = ?
        `,
      )
      .get(id) as unknown as EvalRunRow | undefined;
    if (row === undefined) throw new EvalNotFoundError(`eval run ${id} not found`);
    return mapRunRow(row);
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }
}

function mapSetRow(row: EvalSetRow): EvalSetRecord {
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    cases: parseCases(row.cases_json),
    rubric: parseOptionalJson(row.rubric_json),
    judgeConfig: parseOptionalJson(row.judge_config_json),
    createdAt: row.created_at,
  };
}

function mapRunRow(row: EvalRunRow): EvalRunRecord {
  if (row.status !== 'running' && row.status !== 'completed' && row.status !== 'failed') {
    throw new EvalStateError(`invalid eval run status in database: ${row.status}`);
  }
  return {
    id: row.id,
    setId: row.set_id,
    setVersion: row.set_version,
    agentVersion: row.agent_version,
    model: row.model,
    promptVersions: parsePromptVersions(row.prompt_versions_json),
    judgeModel: row.judge_model,
    results: parseResults(row.results_json),
    passRate: row.pass_rate,
    score: row.score,
    latencyMs: row.latency_ms,
    costUsd: row.cost_usd,
    gateStatus: row.gate_status as EvalGateStatus,
    gateNotes: row.gate_notes,
    status: row.status,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function normalizeName(value: unknown): string {
  if (typeof value !== 'string' || !NAME_PATTERN.test(value) || value.length > MAX_NAME_CHARS) {
    throw new EvalValidationError(
      `name must match ${NAME_PATTERN.source} and be at most ${MAX_NAME_CHARS} characters`,
    );
  }
  return value;
}

function normalizeVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new EvalValidationError('version must be a positive integer');
  }
  return value;
}

function normalizeCases(value: readonly EvalCase[]): EvalCase[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CASES) {
    throw new EvalValidationError(`cases must contain 1..${MAX_CASES} entries`);
  }
  const ids = new Set<string>();
  const cases: EvalCase[] = [];
  for (const item of value) {
    if (!isRecord(item)) throw new EvalValidationError('case must be an object');
    const id = requireText(item.id, 'case.id', MAX_CASE_ID_CHARS);
    if (ids.has(id)) throw new EvalValidationError(`duplicate case id: ${id}`);
    ids.add(id);
    if (!('input' in item)) throw new EvalValidationError(`case ${id} is missing input`);
    if (!('expected' in item)) throw new EvalValidationError(`case ${id} is missing expected`);
    assertJson(item.input, `case ${id} input`);
    assertJson(item.expected, `case ${id} expected`);
    let severity: EvalSeverity | undefined;
    if (item.severity !== undefined) {
      if (!(EVAL_SEVERITIES as readonly string[]).includes(String(item.severity))) {
        throw new EvalValidationError(`case ${id} has invalid severity`);
      }
      severity = item.severity as EvalSeverity;
    }
    if (item.tags !== undefined) {
      if (!Array.isArray(item.tags) || item.tags.some((tag) => typeof tag !== 'string')) {
        throw new EvalValidationError(`case ${id} has invalid tags`);
      }
    }
    if (
      item.source_badcase_id !== undefined &&
      item.source_badcase_id !== null &&
      typeof item.source_badcase_id !== 'string'
    ) {
      throw new EvalValidationError(`case ${id} has invalid source_badcase_id`);
    }
    cases.push({
      id,
      input: item.input,
      expected: item.expected,
      ...(item.tags === undefined ? {} : { tags: [...item.tags] }),
      ...(severity === undefined ? {} : { severity }),
      ...(item.source_badcase_id === undefined
        ? {}
        : { source_badcase_id: item.source_badcase_id }),
    });
  }
  return cases;
}

function normalizeResults(value: readonly EvalResult[], cases: readonly EvalCase[]): EvalResult[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_RESULTS) {
    throw new EvalValidationError(`results must contain 1..${MAX_RESULTS} entries`);
  }
  const caseIds = new Set(cases.map((item) => item.id));
  const seen = new Set<string>();
  const results: EvalResult[] = [];
  for (const item of value) {
    if (!isRecord(item)) throw new EvalValidationError('result must be an object');
    const caseId = requireText(item.caseId, 'result.caseId', MAX_CASE_ID_CHARS);
    if (!caseIds.has(caseId)) {
      throw new EvalValidationError(`result case ${caseId} is not in the set`);
    }
    if (seen.has(caseId)) throw new EvalValidationError(`duplicate result case: ${caseId}`);
    seen.add(caseId);
    if (typeof item.passed !== 'boolean') {
      throw new EvalValidationError(`result ${caseId} passed must be a boolean`);
    }
    const score = normalizeOptionalScore(item.score, `result ${caseId} score`);
    const rationale = normalizeOptionalText(item.rationale, `result ${caseId} rationale`, 500);
    let metrics: Record<string, number> | undefined;
    if (item.metrics !== undefined) {
      if (!isRecord(item.metrics)) {
        throw new EvalValidationError(`result ${caseId} metrics must be an object`);
      }
      metrics = {};
      for (const [key, metric] of Object.entries(item.metrics)) {
        if (typeof metric !== 'number' || !Number.isFinite(metric)) {
          throw new EvalValidationError(`result ${caseId} metrics must be finite numbers`);
        }
        metrics[key] = metric;
      }
    }
    if (item.actual !== undefined) assertJson(item.actual, `result ${caseId} actual`);
    if (item.expected !== undefined) assertJson(item.expected, `result ${caseId} expected`);
    results.push({
      caseId,
      passed: item.passed,
      ...(score === null ? {} : { score }),
      ...(rationale === null ? {} : { rationale }),
      ...(item.actual === undefined ? {} : { actual: item.actual }),
      ...(item.expected === undefined ? {} : { expected: item.expected }),
      ...(metrics === undefined ? {} : { metrics }),
    });
  }
  if (seen.size !== cases.length) {
    throw new EvalValidationError('results must cover every case in the set');
  }
  return results;
}

function normalizePromptVersions(value: Readonly<Record<string, string>>): Record<string, string> {
  if (!isRecord(value)) throw new EvalValidationError('prompt_versions must be an object');
  const versions: Record<string, string> = {};
  for (const [key, version] of Object.entries(value)) {
    if (typeof version !== 'string' || version.length === 0) {
      throw new EvalValidationError('prompt_versions values must be non-empty strings');
    }
    versions[key] = version;
  }
  return versions;
}

function normalizeOptionalJson(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  assertJson(value, field);
  return JSON.stringify(value);
}

function assertJson(value: unknown, field: string): void {
  try {
    if (JSON.stringify(value) === undefined) throw new Error('undefined');
  } catch {
    throw new EvalValidationError(`${field} must be JSON-serializable`);
  }
}

function parseCases(value: string): EvalCase[] {
  const parsed = parseJson(value, 'cases_json');
  if (!Array.isArray(parsed)) throw new EvalStateError('cases_json is not an array');
  return parsed as EvalCase[];
}

function parseResults(value: string): EvalResult[] {
  const parsed = parseJson(value, 'results_json');
  if (!Array.isArray(parsed)) throw new EvalStateError('results_json is not an array');
  return parsed as EvalResult[];
}

function parsePromptVersions(value: string): Record<string, string> {
  const parsed = parseJson(value, 'prompt_versions_json');
  if (!isRecord(parsed)) throw new EvalStateError('prompt_versions_json is not an object');
  return parsed as Record<string, string>;
}

function parseOptionalJson(value: string | null): unknown | null {
  return value === null ? null : parseJson(value, 'json column');
}

function parseJson(value: string, field: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new EvalStateError(`${field} is not valid JSON`);
  }
}

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw new EvalValidationError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) {
    throw new EvalValidationError(`${field} must be 1..${max} characters`);
  }
  return trimmed;
}

function normalizeOptionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new EvalValidationError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > max) {
    throw new EvalValidationError(`${field} must be at most ${max} characters`);
  }
  return trimmed;
}

function normalizeOptionalScore(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new EvalValidationError(`${field} must be between 0 and 1`);
  }
  return value;
}

function normalizeOptionalNonNegativeInteger(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new EvalValidationError(`${field} must be a non-negative integer`);
  }
  return value;
}

function normalizeOptionalNonNegativeNumber(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new EvalValidationError(`${field} must be a non-negative number`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
