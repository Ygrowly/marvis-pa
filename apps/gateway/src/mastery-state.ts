import { isRecord } from '@marvis/shared';

/**
 * Mastery domain: profile definitions, K-stage rules, and the state machine.
 * This module is deliberately pure so the owner can review the transitions
 * without SQL noise; persistence lives in mastery-store.ts.
 */

export const MASTERY_STAGES = ['K0', 'K1', 'K2', 'K3', 'K4'] as const;
export type MasteryStage = (typeof MASTERY_STAGES)[number];

export const EVIDENCE_STAGES = ['K1', 'K2', 'K3', 'K4'] as const;
export type EvidenceStage = (typeof EVIDENCE_STAGES)[number];

export const MASTERY_STATUSES = ['learning', 'mastered', 'regressed', 'contested'] as const;
export type MasteryStatus = (typeof MASTERY_STATUSES)[number];

export const MASTERY_EVIDENCE_TYPES = ['closed_book', 'artifact', 'external'] as const;
export type MasteryEvidenceType = (typeof MASTERY_EVIDENCE_TYPES)[number];

export const QUESTION_MODES = [
  'explain',
  'apply',
  'counterfactual',
  'find_error',
  'predict',
] as const;
export type QuestionMode = (typeof QUESTION_MODES)[number];

export const EVIDENCE_MODES = [...QUESTION_MODES, 'artifact', 'external', 'mixed'] as const;
export type EvidenceMode = (typeof EVIDENCE_MODES)[number];

export const KEY_POINT_IMPORTANCE = ['core', 'normal'] as const;
export type KeyPointImportance = (typeof KEY_POINT_IMPORTANCE)[number];

export const KEY_POINT_STATUSES = ['active', 'archived'] as const;
export type KeyPointStatus = (typeof KEY_POINT_STATUSES)[number];

export const RUBRIC_DIMENSIONS = ['准确性', '完整性', '迁移/应用'] as const;
export type RubricDimension = (typeof RUBRIC_DIMENSIONS)[number];
export type Rubric = Record<RubricDimension, number>;

export const PASS_SCORE_THRESHOLD = 0.8;

export class MasteryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MasteryValidationError';
  }
}

export class MasteryNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MasteryNotFoundError';
  }
}

export class MasteryStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MasteryStateError';
  }
}

export interface MasteryProfileDefinition {
  readonly required: EvidenceStage[];
  readonly e1: {
    readonly question_modes: Partial<Record<'K1' | 'K2', QuestionMode[]>>;
    readonly coverage: 'all_key_points';
    readonly pass_rule: 'core_all_pass && score >= 0.8';
    readonly rubric: Rubric;
  };
  readonly e2: {
    readonly artifact_types: string[];
    readonly verify: string;
  };
  readonly e3: {
    readonly evidence_types: string[];
    readonly verify: string;
  };
  readonly recheck: {
    readonly intervals_days: number[];
    readonly on_fail: 'drop_one_stage';
    readonly fail_interval_days: number;
  };
}

export interface MasteryStateSnapshot {
  readonly currentStage: MasteryStage;
  readonly status: MasteryStatus;
  readonly nextCheckAt: string | null;
  readonly lastCheckedAt: string | null;
}

export interface MasteryEvidenceSummary {
  readonly stage: EvidenceStage;
  readonly evidenceType: MasteryEvidenceType;
  readonly passed: boolean;
  readonly contested: boolean;
  readonly checkedAt: string;
}

export interface ApplyEvidenceInput {
  readonly state: MasteryStateSnapshot;
  readonly profile: MasteryProfileDefinition;
  /** All evidence rows for the breakpoint, including the appended one. */
  readonly allEvidence: readonly MasteryEvidenceSummary[];
  readonly appended: MasteryEvidenceSummary;
  readonly now: Date;
}

export function stageRank(stage: MasteryStage): number {
  return MASTERY_STAGES.indexOf(stage);
}

export function isMasteryStage(value: unknown): value is MasteryStage {
  return typeof value === 'string' && (MASTERY_STAGES as readonly string[]).includes(value);
}

export function isEvidenceStage(value: unknown): value is EvidenceStage {
  return typeof value === 'string' && (EVIDENCE_STAGES as readonly string[]).includes(value);
}

export function isMasteryStatus(value: unknown): value is MasteryStatus {
  return typeof value === 'string' && (MASTERY_STATUSES as readonly string[]).includes(value);
}

export function isMasteryEvidenceType(value: unknown): value is MasteryEvidenceType {
  return typeof value === 'string' && (MASTERY_EVIDENCE_TYPES as readonly string[]).includes(value);
}

export function isQuestionMode(value: unknown): value is QuestionMode {
  return typeof value === 'string' && (QUESTION_MODES as readonly string[]).includes(value);
}

export function isEvidenceMode(value: unknown): value is EvidenceMode {
  return typeof value === 'string' && (EVIDENCE_MODES as readonly string[]).includes(value);
}

export function previousStage(stage: MasteryStage): MasteryStage {
  const rank = stageRank(stage);
  return rank <= 0 ? 'K0' : (MASTERY_STAGES[rank - 1] ?? 'K0');
}

export function maxStage(a: MasteryStage, b: MasteryStage): MasteryStage {
  return stageRank(a) >= stageRank(b) ? a : b;
}

/** `required` is a set of stages, not a path: K3 covers K2 for mastery. */
export function isMastered(
  currentStage: MasteryStage,
  required: readonly EvidenceStage[],
): boolean {
  if (required.length === 0) return false;
  const highest = Math.max(...required.map((stage) => stageRank(stage)));
  return stageRank(currentStage) >= highest;
}

/**
 * Recheck cadence: the first mastery schedules +7d, then +14d, +30d, and every
 * 30d. The previous interval is inferred from the last schedule, so learning
 * checks before mastery do not consume recheck steps. A failed recheck
 * (regressed/contested) restarts at 7d.
 */
export function nextRecheckIntervalDays(
  state: MasteryStateSnapshot,
  profile: MasteryProfileDefinition,
): number {
  const intervals = profile.recheck.intervals_days;
  const fallback = intervals[0] ?? 7;
  if (state.status !== 'mastered' || state.nextCheckAt === null || state.lastCheckedAt === null) {
    return fallback;
  }
  const previousDays = Math.round(
    (Date.parse(state.nextCheckAt) - Date.parse(state.lastCheckedAt)) / 86_400_000,
  );
  const index = intervals.indexOf(previousDays);
  if (index === -1) return fallback;
  return intervals[Math.min(index + 1, intervals.length - 1)] ?? fallback;
}

export function applyEvidence(input: ApplyEvidenceInput): MasteryStateSnapshot {
  const { state, profile, allEvidence, appended, now } = input;

  if (appended.evidenceType === 'closed_book') {
    if (appended.passed) {
      // A passed check is also the recheck path: recompute from every valid
      // piece of evidence so a probationary regression can be lifted without
      // re-earning K3/K4 that were never contested.
      const currentStage = highestPassedStage(allEvidence);
      const status: MasteryStatus = isMastered(currentStage, profile.required)
        ? 'mastered'
        : 'learning';
      return {
        currentStage,
        status,
        nextCheckAt:
          status === 'mastered'
            ? addDays(now, nextRecheckIntervalDays(state, profile)).toISOString()
            : null,
        lastCheckedAt: now.toISOString(),
      };
    }

    // A failed first check stays learning; every failed recheck demotes one
    // stage and asks for a short retry. Only a passed recheck restores mastery.
    const demote =
      state.status === 'mastered' || state.status === 'regressed' || state.status === 'contested';
    const currentStage = demote ? previousStage(state.currentStage) : state.currentStage;
    const status: MasteryStatus = demote ? 'regressed' : 'learning';
    return {
      currentStage,
      status,
      nextCheckAt: demote ? addDays(now, profile.recheck.fail_interval_days).toISOString() : null,
      lastCheckedAt: now.toISOString(),
    };
  }

  // Artifact / external evidence is always positive; it can raise the stage,
  // but it cannot clear a pending contest or regression. A new closed-book
  // check is the only path back to mastered.
  const currentStage = maxStage(state.currentStage, appended.stage);
  const pending = state.status === 'contested' || state.status === 'regressed';
  const status: MasteryStatus = pending
    ? state.status
    : isMastered(currentStage, profile.required)
      ? 'mastered'
      : 'learning';
  // Anchor the recheck cadence at the moment mastery is first reached without a
  // closed-book check (e.g. interview profile: artifact + external). A stale
  // learning-check timestamp would make 7 -> 14 inference restart at 7.
  const masteredNow =
    status === 'mastered' && (state.status !== 'mastered' || state.lastCheckedAt === null);
  return {
    currentStage,
    status,
    nextCheckAt:
      status === 'mastered'
        ? (state.nextCheckAt ?? addDays(now, nextRecheckIntervalDays(state, profile)).toISOString())
        : state.nextCheckAt,
    lastCheckedAt: masteredNow ? now.toISOString() : state.lastCheckedAt,
  };
}

export function applyContest(input: {
  readonly state: MasteryStateSnapshot;
  readonly profile: MasteryProfileDefinition;
  readonly allEvidence: readonly MasteryEvidenceSummary[];
  readonly now: Date;
}): MasteryStateSnapshot {
  return {
    currentStage: highestPassedStage(input.allEvidence),
    status: 'contested',
    nextCheckAt: addDays(input.now, input.profile.recheck.fail_interval_days).toISOString(),
    lastCheckedAt: input.state.lastCheckedAt,
  };
}

function highestPassedStage(evidence: readonly MasteryEvidenceSummary[]): MasteryStage {
  return evidence
    .filter((item) => item.passed && !item.contested)
    .reduce<MasteryStage>((highest, item) => maxStage(highest, item.stage), 'K0');
}

export function parseProfileDefinition(value: unknown): MasteryProfileDefinition {
  const root = requireRecord(value, 'profile definition');
  requireOnlyKeys(root, ['required', 'e1', 'e2', 'e3', 'recheck'], 'profile definition');

  const required = parseRequiredStages(root.required);
  const e1 = parseE1(root.e1);
  const e2 = parseE2(root.e2);
  const e3 = parseE3(root.e3);
  const recheck = parseRecheck(root.recheck);

  return { required, e1, e2, e3, recheck };
}

function parseRequiredStages(value: unknown): EvidenceStage[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new MasteryValidationError('required must be a non-empty array of K1..K4');
  }
  const stages: EvidenceStage[] = [];
  for (const item of value) {
    if (!isEvidenceStage(item)) {
      throw new MasteryValidationError(`invalid required stage: ${String(item)}`);
    }
    if (stages.includes(item)) {
      throw new MasteryValidationError(`duplicate required stage: ${item}`);
    }
    stages.push(item);
  }
  return stages;
}

function parseE1(value: unknown): MasteryProfileDefinition['e1'] {
  const e1 = requireRecord(value, 'e1');
  requireOnlyKeys(e1, ['question_modes', 'coverage', 'pass_rule', 'rubric'], 'e1');
  if (e1.coverage !== 'all_key_points') {
    throw new MasteryValidationError('e1.coverage must be "all_key_points"');
  }
  if (e1.pass_rule !== 'core_all_pass && score >= 0.8') {
    throw new MasteryValidationError('e1.pass_rule must be "core_all_pass && score >= 0.8"');
  }
  return {
    question_modes: parseQuestionModes(e1.question_modes),
    coverage: 'all_key_points',
    pass_rule: 'core_all_pass && score >= 0.8',
    rubric: parseRubric(e1.rubric),
  };
}

function parseQuestionModes(value: unknown): Partial<Record<'K1' | 'K2', QuestionMode[]>> {
  const modes = requireRecord(value, 'e1.question_modes');
  requireOnlyKeys(modes, ['K1', 'K2'], 'e1.question_modes');
  const result: Partial<Record<'K1' | 'K2', QuestionMode[]>> = {};
  for (const stage of ['K1', 'K2'] as const) {
    const raw = modes[stage];
    if (raw === undefined) continue;
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new MasteryValidationError(`e1.question_modes.${stage} must be a non-empty array`);
    }
    const parsed: QuestionMode[] = [];
    for (const item of raw) {
      if (!isQuestionMode(item)) {
        throw new MasteryValidationError(`invalid question mode for ${stage}: ${String(item)}`);
      }
      if (!parsed.includes(item)) parsed.push(item);
    }
    result[stage] = parsed;
  }
  return result;
}

function parseRubric(value: unknown): Rubric {
  const rubric = requireRecord(value, 'e1.rubric');
  requireOnlyKeys(rubric, RUBRIC_DIMENSIONS, 'e1.rubric');
  const parsed = {} as Record<RubricDimension, number>;
  let sum = 0;
  for (const dimension of RUBRIC_DIMENSIONS) {
    const weight = rubric[dimension];
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 1) {
      throw new MasteryValidationError(`rubric weight for ${dimension} must be 0..1`);
    }
    parsed[dimension] = weight;
    sum += weight;
  }
  if (Math.abs(sum - 1) > 1e-6) {
    throw new MasteryValidationError('rubric weights must sum to 1');
  }
  return parsed;
}

function parseE2(value: unknown): MasteryProfileDefinition['e2'] {
  const e2 = requireRecord(value, 'e2');
  requireOnlyKeys(e2, ['artifact_types', 'verify'], 'e2');
  return {
    artifact_types: requireStringList(e2.artifact_types, 'e2.artifact_types'),
    verify: requireText(e2.verify, 'e2.verify', 100),
  };
}

function parseE3(value: unknown): MasteryProfileDefinition['e3'] {
  const e3 = requireRecord(value, 'e3');
  requireOnlyKeys(e3, ['evidence_types', 'verify'], 'e3');
  return {
    evidence_types: requireStringList(e3.evidence_types, 'e3.evidence_types'),
    verify: requireText(e3.verify, 'e3.verify', 100),
  };
}

function parseRecheck(value: unknown): MasteryProfileDefinition['recheck'] {
  const recheck = requireRecord(value, 'recheck');
  requireOnlyKeys(recheck, ['intervals_days', 'on_fail', 'fail_interval_days'], 'recheck');
  if (!Array.isArray(recheck.intervals_days) || recheck.intervals_days.length === 0) {
    throw new MasteryValidationError('recheck.intervals_days must be a non-empty array');
  }
  const intervals: number[] = [];
  for (const item of recheck.intervals_days) {
    if (!Number.isInteger(item) || item <= 0 || item > 365) {
      throw new MasteryValidationError('recheck intervals must be integers 1..365');
    }
    if (intervals.length > 0 && item <= (intervals[intervals.length - 1] ?? 0)) {
      throw new MasteryValidationError('recheck intervals must be strictly increasing');
    }
    intervals.push(item);
  }
  if (recheck.on_fail !== 'drop_one_stage') {
    throw new MasteryValidationError('recheck.on_fail must be "drop_one_stage"');
  }
  const rawFailInterval = recheck.fail_interval_days;
  if (
    typeof rawFailInterval !== 'number' ||
    !Number.isInteger(rawFailInterval) ||
    rawFailInterval <= 0 ||
    rawFailInterval > 365
  ) {
    throw new MasteryValidationError('recheck.fail_interval_days must be an integer 1..365');
  }
  return {
    intervals_days: intervals,
    on_fail: 'drop_one_stage',
    fail_interval_days: rawFailInterval,
  };
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new MasteryValidationError(`${label} must be an object`);
  return value;
}

function requireOnlyKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new MasteryValidationError(`unknown ${label} field: ${key}`);
    }
  }
}

function requireStringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) {
    throw new MasteryValidationError(`${label} must be a non-empty array (max 20)`);
  }
  return value.map((item) => requireText(item, label, 100));
}

function requireText(value: unknown, label: string, maxChars: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxChars) {
    throw new MasteryValidationError(`${label} must be a non-empty string (max ${maxChars})`);
  }
  return value.trim();
}

function addDays(now: Date, days: number): Date {
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
}
