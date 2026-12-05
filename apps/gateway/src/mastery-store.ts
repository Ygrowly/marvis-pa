import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  applyContest,
  applyEvidence,
  type EVIDENCE_STAGES,
  isEvidenceMode,
  isEvidenceStage,
  isMasteryEvidenceType,
  isMasteryStage,
  isMasteryStatus,
  isQuestionMode,
  KEY_POINT_IMPORTANCE,
  KEY_POINT_STATUSES,
  type KeyPointImportance,
  type KeyPointStatus,
  MASTERY_STAGES,
  MASTERY_STATUSES,
  type MasteryEvidenceSummary,
  type MasteryEvidenceType,
  MasteryNotFoundError,
  type MasteryProfileDefinition,
  type MasteryStage,
  MasteryStateError,
  type MasteryStateSnapshot,
  type MasteryStatus,
  MasteryValidationError,
  PASS_SCORE_THRESHOLD,
  parseProfileDefinition,
  type QuestionMode,
  type Rubric,
  stageRank,
} from './mastery-state.js';

const MAX_ID_CHARS = 64;
const MAX_GOAL_ID_CHARS = 200;
const MAX_TITLE_CHARS = 200;
const MAX_SOURCE_REF_CHARS = 500;
const MAX_NOTE_CHARS = 2000;
const MAX_REASON_CHARS = 500;
const MAX_KEY_POINTS = 7;
const MIN_KEY_POINTS = 3;
const MAX_QUESTIONS = 10;
const MIN_QUESTIONS = 5;
const MAX_SOURCE_REFS = 20;
const MAX_COVERAGE_ENTRIES = 50;
const MAX_DUE_DAYS = 365;
const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

export interface MasteryProfileRecord {
  readonly id: string;
  readonly name: string;
  readonly definition: MasteryProfileDefinition;
  readonly version: number;
  readonly isTemplate: boolean;
  readonly parentId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MasteryProfilePatch {
  readonly name?: string;
  readonly required?: EvidenceStageInput[];
  readonly e1?: Partial<Omit<MasteryProfileDefinition['e1'], 'rubric'>> & {
    readonly rubric?: Partial<Rubric>;
  };
  readonly e2?: Partial<MasteryProfileDefinition['e2']>;
  readonly e3?: Partial<MasteryProfileDefinition['e3']>;
  readonly recheck?: Partial<MasteryProfileDefinition['recheck']>;
}

type EvidenceStageInput = (typeof EVIDENCE_STAGES)[number];

export interface CreateBreakpointInput {
  readonly goalId: string;
  readonly title: string;
  readonly profileId: string;
}

export interface BreakpointRecord {
  readonly id: string;
  readonly goalId: string;
  readonly title: string;
  readonly profileId: string;
  readonly profileVersion: number;
  readonly profileSnapshot: MasteryProfileDefinition;
  readonly currentStage: MasteryStage;
  readonly status: MasteryStatus;
  readonly nextCheckAt: string | null;
  readonly lastCheckedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BreakpointListOptions {
  readonly goalId?: string;
  readonly status?: MasteryStatus;
}

export interface KeyPointInput {
  readonly title: string;
  readonly expectedPoints: string;
  readonly importance: KeyPointImportance;
  readonly targetStage: 'K1' | 'K2';
  readonly sourceRef: string;
}

export interface KeyPointRecord {
  readonly id: string;
  readonly breakpointId: string;
  readonly title: string;
  readonly expectedPoints: string;
  readonly importance: KeyPointImportance;
  readonly targetStage: 'K1' | 'K2';
  readonly sourceRef: string;
  readonly status: KeyPointStatus;
  readonly createdAt: string;
}

export interface QuestionInput {
  readonly keyPointId: string;
  readonly question: string;
  readonly mode: QuestionMode;
  readonly targetStage: 'K1' | 'K2';
  readonly expectedPoints: string;
}

export interface QuestionRecord {
  readonly id: string;
  readonly breakpointId: string;
  readonly keyPointId: string;
  readonly question: string;
  readonly mode: QuestionMode;
  readonly targetStage: 'K1' | 'K2';
  readonly expectedPoints: string;
  readonly active: boolean;
  readonly createdAt: string;
}

export interface CoverageEntry {
  readonly keyPointId: string;
  readonly questionId: string;
  readonly stage: 'K1' | 'K2';
  readonly score: number;
  readonly passed: boolean;
  readonly rationale?: string;
}

interface EvidenceBaseInput {
  readonly breakpointId: string;
  readonly sourceRefs: string[];
  readonly note?: string;
}

export interface ClosedBookEvidenceInput extends EvidenceBaseInput {
  readonly evidenceType: 'closed_book';
  readonly stage: 'K1' | 'K2';
  readonly passed: boolean;
  readonly score: number;
  readonly coverage?: CoverageEntry[];
  readonly judgeModel: string;
  readonly rubricVersion: string;
  readonly mode?: QuestionMode | 'mixed';
}

export interface ArtifactEvidenceInput extends EvidenceBaseInput {
  readonly evidenceType: 'artifact';
  readonly score?: number;
}

export interface ExternalEvidenceInput extends EvidenceBaseInput {
  readonly evidenceType: 'external';
  readonly note: string;
  readonly score?: number;
}

export type AttachEvidenceInput =
  | ClosedBookEvidenceInput
  | ArtifactEvidenceInput
  | ExternalEvidenceInput;

export interface MasteryEvidenceRecord {
  readonly id: string;
  readonly breakpointId: string;
  readonly stage: EvidenceStageInput;
  readonly evidenceType: MasteryEvidenceType;
  readonly mode: string;
  readonly sourceRefs: string[];
  readonly judgeModel: string | null;
  readonly rubricVersion: string | null;
  readonly profileVersion: number;
  readonly coverage: CoverageEntry[] | null;
  readonly score: number | null;
  readonly passed: boolean;
  readonly contested: boolean;
  readonly contestedAt: string | null;
  readonly contestReason: string | null;
  readonly note: string | null;
  readonly checkedAt: string;
}

export interface AttachEvidenceResult {
  readonly evidence: MasteryEvidenceRecord;
  readonly breakpoint: BreakpointRecord;
}

export interface ContestEvidenceResult {
  readonly evidence: MasteryEvidenceRecord;
  readonly breakpoint: BreakpointRecord;
}

export interface MasterySummary {
  readonly goalId: string;
  readonly total: number;
  readonly byStatus: Record<MasteryStatus, number>;
  readonly byStage: Record<MasteryStage, number>;
  readonly dueNow: number;
  readonly breakpoints: BreakpointRecord[];
}

export interface MasteryStoreOptions {
  readonly now?: () => number;
}

interface ProfileRow {
  readonly id: string;
  readonly name: string;
  readonly definition_json: string;
  readonly version: number;
  readonly is_template: number;
  readonly parent_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface BreakpointRow {
  readonly id: string;
  readonly goal_id: string;
  readonly title: string;
  readonly profile_id: string;
  readonly profile_version: number;
  readonly profile_snapshot_json: string;
  readonly current_stage: string;
  readonly status: string;
  readonly next_check_at: string | null;
  readonly last_checked_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface KeyPointRow {
  readonly id: string;
  readonly breakpoint_id: string;
  readonly title: string;
  readonly expected_points: string;
  readonly importance: string;
  readonly target_stage: string;
  readonly source_ref: string;
  readonly status: string;
  readonly created_at: string;
}

interface QuestionRow {
  readonly id: string;
  readonly breakpoint_id: string;
  readonly key_point_id: string;
  readonly question: string;
  readonly mode: string;
  readonly target_stage: string;
  readonly expected_points: string;
  readonly active: number;
  readonly created_at: string;
}

interface EvidenceRow {
  readonly id: string;
  readonly breakpoint_id: string;
  readonly stage: string;
  readonly evidence_type: string;
  readonly mode: string;
  readonly source_refs: string;
  readonly judge_model: string | null;
  readonly rubric_version: string | null;
  readonly profile_version: number;
  readonly coverage_json: string | null;
  readonly score: number | null;
  readonly passed: number;
  readonly contested: number;
  readonly contested_at: string | null;
  readonly contest_reason: string | null;
  readonly note: string | null;
  readonly checked_at: string;
}

/**
 * SQLite persistence for mastery. The state machine lives in mastery-state.ts;
 * this class only validates inputs, appends evidence, and persists the
 * resulting breakpoint state. Every mutation that touches both tables runs in
 * one transaction so the gateway stays the single writer.
 */
export class SqliteMasteryRepository {
  private readonly now: () => number;

  constructor(
    private readonly db: DatabaseSync,
    options: MasteryStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  async listProfiles(): Promise<MasteryProfileRecord[]> {
    const rows = this.db
      .prepare(
        `
          SELECT id, name, definition_json, version, is_template, parent_id,
                 created_at, updated_at
          FROM mastery_profiles
          ORDER BY is_template DESC, id ASC
        `,
      )
      .all() as unknown as ProfileRow[];
    return rows.map(mapProfileRow);
  }

  async getProfile(id: string): Promise<MasteryProfileRecord | null> {
    return this.getProfileSync(id);
  }

  async cloneProfile(
    sourceId: string,
    newId: string,
    name?: string,
  ): Promise<MasteryProfileRecord> {
    const source = this.requireProfile(sourceId);
    const id = normalizeProfileId(newId);
    if (this.getProfileSync(id) !== null) {
      throw new MasteryStateError(`profile ${id} already exists`);
    }
    const now = this.timestamp();
    const definition = parseProfileDefinition(source.definition);
    this.db
      .prepare(
        `
          INSERT INTO mastery_profiles
            (id, name, definition_json, version, is_template, parent_id, created_at, updated_at)
          VALUES (?, ?, ?, 1, 0, ?, ?, ?)
        `,
      )
      .run(
        id,
        normalizeName(name ?? `${source.name} (copy)`),
        JSON.stringify(definition),
        source.id,
        now,
        now,
      );
    return this.requireProfile(id);
  }

  async updateProfile(id: string, patch: MasteryProfilePatch): Promise<MasteryProfileRecord> {
    const current = this.requireProfile(id);
    if (current.isTemplate) {
      throw new MasteryStateError('template profiles are read-only; clone before editing');
    }
    rejectUnknownKeys(patch as unknown as Record<string, unknown>, [
      'name',
      'required',
      'e1',
      'e2',
      'e3',
      'recheck',
    ]);
    const definition = parseProfileDefinition(mergeProfileDefinition(current.definition, patch));
    const now = this.timestamp();
    this.db
      .prepare(
        `
          UPDATE mastery_profiles
          SET name = ?, definition_json = ?, version = version + 1, updated_at = ?
          WHERE id = ?
        `,
      )
      .run(
        patch.name === undefined ? current.name : normalizeName(patch.name),
        JSON.stringify(definition),
        now,
        id,
      );
    return this.requireProfile(id);
  }

  async createBreakpoint(input: CreateBreakpointInput): Promise<BreakpointRecord> {
    const goalId = normalizeGoalId(input.goalId);
    const title = normalizeTitle(input.title);
    const profile = this.requireProfile(input.profileId);
    const now = this.timestamp();
    const id = `bp-${randomUUID()}`;
    this.db
      .prepare(
        `
          INSERT INTO breakpoints
            (id, goal_id, title, profile_id, profile_version, profile_snapshot_json,
             current_stage, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'K0', 'learning', ?, ?)
        `,
      )
      .run(
        id,
        goalId,
        title,
        profile.id,
        profile.version,
        JSON.stringify(profile.definition),
        now,
        now,
      );
    return this.requireBreakpoint(id);
  }

  async getBreakpoint(id: string): Promise<BreakpointRecord | null> {
    return this.getBreakpointSync(id);
  }

  async listBreakpoints(options: BreakpointListOptions = {}): Promise<BreakpointRecord[]> {
    const conditions: string[] = [];
    const params: string[] = [];
    if (options.goalId !== undefined) {
      conditions.push('goal_id = ?');
      params.push(normalizeGoalId(options.goalId));
    }
    if (options.status !== undefined) {
      if (!isMasteryStatus(options.status)) {
        throw new MasteryValidationError(`invalid breakpoint status: ${String(options.status)}`);
      }
      conditions.push('status = ?');
      params.push(options.status);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT ${BREAKPOINT_COLUMNS} FROM breakpoints ${where} ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...params) as unknown as BreakpointRow[];
    return rows.map(mapBreakpointRow);
  }

  async confirmKeyPoints(
    breakpointId: string,
    inputs: readonly KeyPointInput[],
  ): Promise<KeyPointRecord[]> {
    this.requireBreakpoint(breakpointId);
    if (inputs.length < MIN_KEY_POINTS || inputs.length > MAX_KEY_POINTS) {
      throw new MasteryValidationError(
        `a breakpoint needs ${MIN_KEY_POINTS}-${MAX_KEY_POINTS} key points`,
      );
    }
    const normalized = inputs.map(normalizeKeyPointInput);
    const now = this.timestamp();
    withTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE breakpoint_key_points SET status = 'archived'
           WHERE breakpoint_id = ? AND status = 'active'`,
        )
        .run(breakpointId);
      // Questions reference old key points; retire them with the key points.
      this.db
        .prepare('UPDATE mastery_questions SET active = 0 WHERE breakpoint_id = ? AND active = 1')
        .run(breakpointId);
      const insert = this.db.prepare(
        `
          INSERT INTO breakpoint_key_points
            (id, breakpoint_id, title, expected_points, importance, target_stage,
             source_ref, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
        `,
      );
      for (const item of normalized) {
        insert.run(
          `kp-${randomUUID()}`,
          breakpointId,
          item.title,
          item.expectedPoints,
          item.importance,
          item.targetStage,
          item.sourceRef,
          now,
        );
      }
    });
    return this.listKeyPoints(breakpointId);
  }

  async listKeyPoints(
    breakpointId: string,
    options: { readonly includeArchived?: boolean } = {},
  ): Promise<KeyPointRecord[]> {
    this.requireBreakpoint(breakpointId);
    const where = options.includeArchived === true ? '' : "AND status = 'active'";
    const rows = this.db
      .prepare(
        `
          SELECT id, breakpoint_id, title, expected_points, importance, target_stage,
                 source_ref, status, created_at
          FROM breakpoint_key_points
          WHERE breakpoint_id = ? ${where}
          ORDER BY created_at ASC, rowid ASC
        `,
      )
      .all(breakpointId) as unknown as KeyPointRow[];
    return rows.map(mapKeyPointRow);
  }

  async saveQuestions(
    breakpointId: string,
    inputs: readonly QuestionInput[],
  ): Promise<QuestionRecord[]> {
    this.requireBreakpoint(breakpointId);
    const keyPoints = await this.listKeyPoints(breakpointId);
    if (keyPoints.length < MIN_KEY_POINTS) {
      throw new MasteryStateError('confirm key points before saving a question sheet');
    }
    if (inputs.length < MIN_QUESTIONS || inputs.length > MAX_QUESTIONS) {
      throw new MasteryValidationError(
        `a question sheet needs ${MIN_QUESTIONS}-${MAX_QUESTIONS} questions`,
      );
    }
    const byId = new Map(keyPoints.map((item) => [item.id, item]));
    const normalized = inputs.map((input) => normalizeQuestionInput(input, byId));
    for (const item of normalized) {
      const keyPoint = byId.get(item.keyPointId);
      if (keyPoint !== undefined && stageRank(item.targetStage) > stageRank(keyPoint.targetStage)) {
        throw new MasteryValidationError(
          `question stage for ${item.keyPointId} exceeds its key point stage`,
        );
      }
    }
    const covered = new Set(normalized.map((item) => item.keyPointId));
    for (const keyPoint of keyPoints) {
      if (!covered.has(keyPoint.id)) {
        throw new MasteryValidationError(`key point ${keyPoint.id} has no question`);
      }
      if (
        keyPoint.targetStage === 'K2' &&
        !normalized.some((item) => item.keyPointId === keyPoint.id && item.targetStage === 'K2')
      ) {
        throw new MasteryValidationError(
          `K2 key point ${keyPoint.id} needs at least one K2 question`,
        );
      }
    }
    const now = this.timestamp();
    withTransaction(this.db, () => {
      this.db
        .prepare('UPDATE mastery_questions SET active = 0 WHERE breakpoint_id = ? AND active = 1')
        .run(breakpointId);
      const insert = this.db.prepare(
        `
          INSERT INTO mastery_questions
            (id, breakpoint_id, key_point_id, question, mode, target_stage,
             expected_points, active, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
        `,
      );
      for (const item of normalized) {
        insert.run(
          `mq-${randomUUID()}`,
          breakpointId,
          item.keyPointId,
          item.question,
          item.mode,
          item.targetStage,
          item.expectedPoints,
          now,
        );
      }
    });
    return this.listQuestions(breakpointId);
  }

  async listQuestions(
    breakpointId: string,
    options: { readonly includeInactive?: boolean } = {},
  ): Promise<QuestionRecord[]> {
    this.requireBreakpoint(breakpointId);
    const where = options.includeInactive === true ? '' : 'AND active = 1';
    const rows = this.db
      .prepare(
        `
          SELECT id, breakpoint_id, key_point_id, question, mode, target_stage,
                 expected_points, active, created_at
          FROM mastery_questions
          WHERE breakpoint_id = ? ${where}
          ORDER BY created_at ASC, rowid ASC
        `,
      )
      .all(breakpointId) as unknown as QuestionRow[];
    return rows.map(mapQuestionRow);
  }

  async listEvidence(breakpointId: string): Promise<MasteryEvidenceRecord[]> {
    this.requireBreakpoint(breakpointId);
    const rows = this.db
      .prepare(
        `
          SELECT ${EVIDENCE_COLUMNS}
          FROM mastery_evidence
          WHERE breakpoint_id = ?
          ORDER BY checked_at ASC, rowid ASC
        `,
      )
      .all(breakpointId) as unknown as EvidenceRow[];
    return rows.map(mapEvidenceRow);
  }

  async attachEvidence(input: AttachEvidenceInput): Promise<AttachEvidenceResult> {
    const breakpoint = this.requireBreakpoint(input.breakpointId);
    const keyPoints = await this.listKeyPoints(breakpoint.id);
    const questions = await this.listQuestions(breakpoint.id);
    const prepared = prepareEvidence(input, keyPoints, questions);
    const now = this.timestamp();
    const id = `mev-${randomUUID()}`;

    return withTransaction(this.db, () => {
      this.db
        .prepare(
          `
            INSERT INTO mastery_evidence
              (id, breakpoint_id, stage, evidence_type, mode, source_refs, judge_model,
               rubric_version, profile_version, coverage_json, score, passed,
               contested, note, checked_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
          `,
        )
        .run(
          id,
          breakpoint.id,
          prepared.stage,
          prepared.evidenceType,
          prepared.mode,
          JSON.stringify(prepared.sourceRefs),
          prepared.judgeModel,
          prepared.rubricVersion,
          breakpoint.profileVersion,
          prepared.coverage === null ? null : JSON.stringify(prepared.coverage),
          prepared.score,
          prepared.passed ? 1 : 0,
          prepared.note,
          now,
        );

      const rows = this.db
        .prepare(
          `
            SELECT ${EVIDENCE_COLUMNS}
            FROM mastery_evidence
            WHERE breakpoint_id = ?
            ORDER BY checked_at ASC, rowid ASC
          `,
        )
        .all(breakpoint.id) as unknown as EvidenceRow[];
      const evidence = rows.map(mapEvidenceRow);
      const appended = evidence.find((item) => item.id === id);
      if (appended === undefined) throw new MasteryStateError('appended evidence disappeared');
      // Re-read inside the transaction: a concurrent attach may have advanced
      // the breakpoint after the pre-transaction read.
      const current = this.requireBreakpoint(breakpoint.id);
      const next = applyEvidence({
        state: toStateSnapshot(current),
        profile: current.profileSnapshot,
        allEvidence: evidence.map(toEvidenceSummary),
        appended: toEvidenceSummary(appended),
        now: new Date(now),
      });
      this.persistState(breakpoint.id, next, now);
      return {
        evidence: appended,
        breakpoint: this.requireBreakpoint(breakpoint.id),
      };
    });
  }

  async contestEvidence(evidenceId: string, reason: string): Promise<ContestEvidenceResult> {
    const normalizedReason = requireText(reason, 'reason', MAX_REASON_CHARS);
    const row = this.db
      .prepare(`SELECT ${EVIDENCE_COLUMNS} FROM mastery_evidence WHERE id = ?`)
      .get(evidenceId) as unknown as EvidenceRow | undefined;
    if (row === undefined) {
      throw new MasteryNotFoundError(`evidence ${evidenceId} not found`);
    }
    if (row.contested === 1) {
      throw new MasteryStateError(`evidence ${evidenceId} is already contested`);
    }
    const breakpoint = this.requireBreakpoint(row.breakpoint_id);
    const now = this.timestamp();

    return withTransaction(this.db, () => {
      this.db
        .prepare(
          `
            UPDATE mastery_evidence
            SET contested = 1, contested_at = ?, contest_reason = ?
            WHERE id = ? AND contested = 0
          `,
        )
        .run(now, normalizedReason, evidenceId);

      const rows = this.db
        .prepare(
          `
            SELECT ${EVIDENCE_COLUMNS}
            FROM mastery_evidence
            WHERE breakpoint_id = ?
            ORDER BY checked_at ASC, rowid ASC
          `,
        )
        .all(breakpoint.id) as unknown as EvidenceRow[];
      const evidence = rows.map(mapEvidenceRow);
      const contested = evidence.find((item) => item.id === evidenceId);
      if (contested === undefined) throw new MasteryStateError('contested evidence disappeared');
      const current = this.requireBreakpoint(breakpoint.id);
      const next = applyContest({
        state: toStateSnapshot(current),
        profile: current.profileSnapshot,
        allEvidence: evidence.map(toEvidenceSummary),
        now: new Date(now),
      });
      this.persistState(breakpoint.id, next, now);
      return {
        evidence: contested,
        breakpoint: this.requireBreakpoint(breakpoint.id),
      };
    });
  }

  async due(withinDays: number): Promise<BreakpointRecord[]> {
    if (!Number.isInteger(withinDays) || withinDays < 0 || withinDays > MAX_DUE_DAYS) {
      throw new MasteryValidationError(`within_days must be an integer 0..${MAX_DUE_DAYS}`);
    }
    const now = new Date(this.now());
    const bound = new Date(now.getTime() + withinDays * 24 * 60 * 60 * 1000).toISOString();
    const rows = this.db
      .prepare(
        `
          SELECT ${BREAKPOINT_COLUMNS}
          FROM breakpoints
          WHERE next_check_at IS NOT NULL AND next_check_at <= ?
          ORDER BY next_check_at ASC, id ASC
        `,
      )
      .all(bound) as unknown as BreakpointRow[];
    return rows.map(mapBreakpointRow);
  }

  async summary(goalId: string): Promise<MasterySummary> {
    const id = normalizeGoalId(goalId);
    const breakpoints = await this.listBreakpoints({ goalId: id });
    const byStatus = Object.fromEntries(MASTERY_STATUSES.map((status) => [status, 0])) as Record<
      MasteryStatus,
      number
    >;
    const byStage = Object.fromEntries(MASTERY_STAGES.map((stage) => [stage, 0])) as Record<
      MasteryStage,
      number
    >;
    const nowIso = new Date(this.now()).toISOString();
    let dueNow = 0;
    for (const item of breakpoints) {
      byStatus[item.status] += 1;
      byStage[item.currentStage] += 1;
      if (item.nextCheckAt !== null && item.nextCheckAt <= nowIso) dueNow += 1;
    }
    return { goalId: id, total: breakpoints.length, byStatus, byStage, dueNow, breakpoints };
  }

  async getEvidence(id: string): Promise<MasteryEvidenceRecord | null> {
    const row = this.db
      .prepare(`SELECT ${EVIDENCE_COLUMNS} FROM mastery_evidence WHERE id = ?`)
      .get(id) as unknown as EvidenceRow | undefined;
    return row === undefined ? null : mapEvidenceRow(row);
  }

  private getProfileSync(id: string): MasteryProfileRecord | null {
    const row = this.db
      .prepare(
        `
          SELECT id, name, definition_json, version, is_template, parent_id,
                 created_at, updated_at
          FROM mastery_profiles
          WHERE id = ?
        `,
      )
      .get(normalizeProfileId(id)) as unknown as ProfileRow | undefined;
    return row === undefined ? null : mapProfileRow(row);
  }

  private requireProfile(id: string): MasteryProfileRecord {
    const profile = this.getProfileSync(id);
    if (profile === null) throw new MasteryNotFoundError(`profile ${id} not found`);
    return profile;
  }

  private getBreakpointSync(id: string): BreakpointRecord | null {
    const row = this.db
      .prepare(`SELECT ${BREAKPOINT_COLUMNS} FROM breakpoints WHERE id = ?`)
      .get(normalizeId(id, 'breakpoint_id')) as unknown as BreakpointRow | undefined;
    return row === undefined ? null : mapBreakpointRow(row);
  }

  private requireBreakpoint(id: string): BreakpointRecord {
    const breakpoint = this.getBreakpointSync(id);
    if (breakpoint === null) throw new MasteryNotFoundError(`breakpoint ${id} not found`);
    return breakpoint;
  }

  private persistState(id: string, state: MasteryStateSnapshot, now: string): void {
    this.db
      .prepare(
        `
          UPDATE breakpoints
          SET current_stage = ?, status = ?, next_check_at = ?, last_checked_at = ?,
              updated_at = ?
          WHERE id = ?
        `,
      )
      .run(state.currentStage, state.status, state.nextCheckAt, state.lastCheckedAt, now, id);
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }
}

const BREAKPOINT_COLUMNS = `
  id, goal_id, title, profile_id, profile_version, profile_snapshot_json,
  current_stage, status, next_check_at, last_checked_at, created_at, updated_at
`;

const EVIDENCE_COLUMNS = `
  id, breakpoint_id, stage, evidence_type, mode, source_refs, judge_model,
  rubric_version, profile_version, coverage_json, score, passed, contested,
  contested_at, contest_reason, note, checked_at
`;

interface PreparedEvidence {
  readonly stage: EvidenceStageInput;
  readonly evidenceType: MasteryEvidenceType;
  readonly mode: string;
  readonly sourceRefs: string[];
  readonly judgeModel: string | null;
  readonly rubricVersion: string | null;
  readonly coverage: CoverageEntry[] | null;
  readonly score: number | null;
  readonly passed: boolean;
  readonly note: string | null;
}

function prepareEvidence(
  input: AttachEvidenceInput,
  keyPoints: readonly KeyPointRecord[],
  questions: readonly QuestionRecord[],
): PreparedEvidence {
  if (!isMasteryEvidenceType(input.evidenceType)) {
    throw new MasteryValidationError(`invalid evidence_type: ${String(input.evidenceType)}`);
  }
  const sourceRefs = normalizeSourceRefs(input.sourceRefs);
  const note = input.note === undefined ? null : optionalText(input.note, 'note', MAX_NOTE_CHARS);

  if (input.evidenceType === 'artifact') {
    return {
      stage: 'K3',
      evidenceType: 'artifact',
      mode: 'artifact',
      sourceRefs,
      judgeModel: null,
      rubricVersion: null,
      coverage: null,
      score: optionalScore(input.score),
      passed: true,
      note,
    };
  }

  if (input.evidenceType === 'external') {
    if (note === null) {
      throw new MasteryValidationError('external evidence needs a reflection note');
    }
    return {
      stage: 'K4',
      evidenceType: 'external',
      mode: 'external',
      sourceRefs,
      judgeModel: null,
      rubricVersion: null,
      coverage: null,
      score: optionalScore(input.score),
      passed: true,
      note,
    };
  }

  if (keyPoints.length < MIN_KEY_POINTS) {
    throw new MasteryStateError('confirm key points before a closed-book check');
  }
  if (questions.length < MIN_QUESTIONS) {
    throw new MasteryStateError('save a question sheet before a closed-book check');
  }
  if (!isEvidenceStage(input.stage) || stageRank(input.stage) > 2) {
    throw new MasteryValidationError('closed_book evidence stage must be K1 or K2');
  }
  if (typeof input.passed !== 'boolean') {
    throw new MasteryValidationError('closed_book evidence needs passed=true|false');
  }
  if (typeof input.score !== 'number' || !Number.isFinite(input.score)) {
    throw new MasteryValidationError('closed_book evidence needs a numeric score');
  }
  if (input.score < 0 || input.score > 1) {
    throw new MasteryValidationError('closed_book score must be 0..1');
  }
  const judgeModel = requireText(input.judgeModel, 'judge_model', 200);
  const rubricVersion = requireText(input.rubricVersion, 'rubric_version', 100);
  const mode = input.mode ?? 'mixed';
  if (mode !== 'mixed' && !isQuestionMode(mode)) {
    throw new MasteryValidationError(`invalid closed_book mode: ${String(mode)}`);
  }
  const coverage =
    input.coverage === undefined ? null : normalizeCoverage(input.coverage, keyPoints, questions);
  if (coverage !== null) {
    const highestCoverageStage = coverage.reduce(
      (highest, entry) => Math.max(highest, stageRank(entry.stage)),
      0,
    );
    if (stageRank(input.stage) !== highestCoverageStage) {
      throw new MasteryValidationError('closed_book stage must equal the highest coverage stage');
    }
  }
  if (input.passed && coverage === null) {
    throw new MasteryValidationError('passed closed_book evidence needs coverage');
  }
  if (input.passed) {
    if (input.score < PASS_SCORE_THRESHOLD) {
      throw new MasteryValidationError(
        `passed closed_book evidence needs score >= ${PASS_SCORE_THRESHOLD}`,
      );
    }
    validatePassingCoverage(coverage as CoverageEntry[], keyPoints);
  }
  return {
    stage: input.stage,
    evidenceType: 'closed_book',
    mode,
    sourceRefs,
    judgeModel,
    rubricVersion,
    coverage,
    score: input.score,
    passed: input.passed,
    note,
  };
}

function validatePassingCoverage(
  coverage: readonly CoverageEntry[],
  keyPoints: readonly KeyPointRecord[],
): void {
  const byKeyPoint = new Map<string, CoverageEntry[]>();
  for (const entry of coverage) {
    const list = byKeyPoint.get(entry.keyPointId) ?? [];
    list.push(entry);
    byKeyPoint.set(entry.keyPointId, list);
  }
  for (const keyPoint of keyPoints) {
    const entries = byKeyPoint.get(keyPoint.id);
    if (entries === undefined || entries.length === 0) {
      throw new MasteryValidationError(`coverage is missing key point ${keyPoint.id}`);
    }
    if (keyPoint.importance === 'core' && !entries.every((entry) => entry.passed)) {
      throw new MasteryValidationError(`core key point ${keyPoint.id} did not pass`);
    }
    if (keyPoint.targetStage === 'K2' && !entries.some((entry) => entry.stage === 'K2')) {
      throw new MasteryValidationError(`K2 key point ${keyPoint.id} has no K2 coverage`);
    }
  }
}

function normalizeCoverage(
  coverage: readonly CoverageEntry[],
  keyPoints: readonly KeyPointRecord[],
  questions: readonly QuestionRecord[],
): CoverageEntry[] {
  if (!Array.isArray(coverage) || coverage.length === 0 || coverage.length > MAX_COVERAGE_ENTRIES) {
    throw new MasteryValidationError(
      `coverage must be a non-empty array (max ${MAX_COVERAGE_ENTRIES})`,
    );
  }
  const keyPointsById = new Map(keyPoints.map((item) => [item.id, item]));
  const questionsById = new Map(questions.map((item) => [item.id, item]));
  return coverage.map((entry) => {
    if (!isRecord(entry)) throw new MasteryValidationError('coverage entry must be an object');
    const keyPointId = requireText(entry.keyPointId, 'coverage.key_point_id', 64);
    if (!keyPointsById.has(keyPointId)) {
      throw new MasteryValidationError(`coverage references unknown key point ${keyPointId}`);
    }
    const questionId = requireText(entry.questionId, 'coverage.question_id', 64);
    const question = questionsById.get(questionId);
    if (question === undefined) {
      throw new MasteryValidationError(`coverage references unknown question ${questionId}`);
    }
    if (question.keyPointId !== keyPointId) {
      throw new MasteryValidationError(`question ${questionId} does not belong to ${keyPointId}`);
    }
    if (entry.stage !== 'K1' && entry.stage !== 'K2') {
      throw new MasteryValidationError('coverage.stage must be K1 or K2');
    }
    if (entry.stage !== question.targetStage) {
      throw new MasteryValidationError(`coverage stage does not match question ${questionId}`);
    }
    if (
      typeof entry.score !== 'number' ||
      !Number.isFinite(entry.score) ||
      entry.score < 0 ||
      entry.score > 1
    ) {
      throw new MasteryValidationError('coverage.score must be 0..1');
    }
    if (typeof entry.passed !== 'boolean') {
      throw new MasteryValidationError('coverage.passed must be boolean');
    }
    const rationale =
      entry.rationale === undefined
        ? undefined
        : optionalText(entry.rationale, 'coverage.rationale', 1000);
    return {
      keyPointId,
      questionId,
      stage: entry.stage,
      score: entry.score,
      passed: entry.passed,
      ...(rationale === null ? {} : { rationale }),
    };
  });
}

function normalizeKeyPointInput(input: KeyPointInput): KeyPointInput {
  if (!(KEY_POINT_IMPORTANCE as readonly string[]).includes(input.importance)) {
    throw new MasteryValidationError(`invalid key point importance: ${String(input.importance)}`);
  }
  if (input.targetStage !== 'K1' && input.targetStage !== 'K2') {
    throw new MasteryValidationError('key point target_stage must be K1 or K2');
  }
  return {
    title: requireText(input.title, 'key point title', MAX_TITLE_CHARS),
    expectedPoints: requireText(input.expectedPoints, 'expected_points', 1000),
    importance: input.importance,
    targetStage: input.targetStage,
    sourceRef: requireText(input.sourceRef, 'source_ref', MAX_SOURCE_REF_CHARS),
  };
}

function normalizeQuestionInput(
  input: QuestionInput,
  keyPoints: ReadonlyMap<string, KeyPointRecord>,
): QuestionInput {
  const keyPointId = requireText(input.keyPointId, 'key_point_id', 64);
  const keyPoint = keyPoints.get(keyPointId);
  if (keyPoint === undefined) {
    throw new MasteryValidationError(`question references unknown key point ${keyPointId}`);
  }
  if (!isQuestionMode(input.mode)) {
    throw new MasteryValidationError(`invalid question mode: ${String(input.mode)}`);
  }
  if (input.targetStage !== 'K1' && input.targetStage !== 'K2') {
    throw new MasteryValidationError('question target_stage must be K1 or K2');
  }
  return {
    keyPointId,
    question: requireText(input.question, 'question', 1000),
    mode: input.mode,
    targetStage: input.targetStage,
    expectedPoints: requireText(input.expectedPoints, 'expected_points', 1000),
  };
}

function mapProfileRow(row: ProfileRow): MasteryProfileRecord {
  const isTemplate = row.is_template === 1;
  return {
    id: row.id,
    name: row.name,
    definition: parseStoredProfile(row.definition_json),
    version: row.version,
    isTemplate,
    parentId: row.parent_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseStoredProfile(value: string): MasteryProfileDefinition {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new MasteryStateError('stored mastery profile is not valid JSON');
  }
  return parseProfileDefinition(parsed);
}

function mapBreakpointRow(row: BreakpointRow): BreakpointRecord {
  if (!isMasteryStage(row.current_stage)) {
    throw new MasteryStateError(`stored breakpoint stage is invalid: ${row.current_stage}`);
  }
  if (!isMasteryStatus(row.status)) {
    throw new MasteryStateError(`stored breakpoint status is invalid: ${row.status}`);
  }
  return {
    id: row.id,
    goalId: row.goal_id,
    title: row.title,
    profileId: row.profile_id,
    profileVersion: row.profile_version,
    profileSnapshot: parseStoredProfile(row.profile_snapshot_json),
    currentStage: row.current_stage,
    status: row.status,
    nextCheckAt: row.next_check_at,
    lastCheckedAt: row.last_checked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapKeyPointRow(row: KeyPointRow): KeyPointRecord {
  if (!(KEY_POINT_IMPORTANCE as readonly string[]).includes(row.importance)) {
    throw new MasteryStateError(`stored key point importance is invalid: ${row.importance}`);
  }
  if (row.target_stage !== 'K1' && row.target_stage !== 'K2') {
    throw new MasteryStateError(`stored key point target stage is invalid: ${row.target_stage}`);
  }
  if (!(KEY_POINT_STATUSES as readonly string[]).includes(row.status)) {
    throw new MasteryStateError(`stored key point status is invalid: ${row.status}`);
  }
  return {
    id: row.id,
    breakpointId: row.breakpoint_id,
    title: row.title,
    expectedPoints: row.expected_points,
    importance: row.importance as KeyPointImportance,
    targetStage: row.target_stage,
    sourceRef: row.source_ref,
    status: row.status as KeyPointStatus,
    createdAt: row.created_at,
  };
}

function mapQuestionRow(row: QuestionRow): QuestionRecord {
  if (!isQuestionMode(row.mode)) {
    throw new MasteryStateError(`stored question mode is invalid: ${row.mode}`);
  }
  if (row.target_stage !== 'K1' && row.target_stage !== 'K2') {
    throw new MasteryStateError(`stored question target stage is invalid: ${row.target_stage}`);
  }
  return {
    id: row.id,
    breakpointId: row.breakpoint_id,
    keyPointId: row.key_point_id,
    question: row.question,
    mode: row.mode,
    targetStage: row.target_stage,
    expectedPoints: row.expected_points,
    active: row.active === 1,
    createdAt: row.created_at,
  };
}

function mapEvidenceRow(row: EvidenceRow): MasteryEvidenceRecord {
  if (!isEvidenceStage(row.stage)) {
    throw new MasteryStateError(`stored evidence stage is invalid: ${row.stage}`);
  }
  if (!isMasteryEvidenceType(row.evidence_type)) {
    throw new MasteryStateError(`stored evidence type is invalid: ${row.evidence_type}`);
  }
  if (!isEvidenceMode(row.mode)) {
    throw new MasteryStateError(`stored evidence mode is invalid: ${row.mode}`);
  }
  return {
    id: row.id,
    breakpointId: row.breakpoint_id,
    stage: row.stage,
    evidenceType: row.evidence_type,
    mode: row.mode,
    sourceRefs: parseStringArray(row.source_refs, 'source_refs'),
    judgeModel: row.judge_model,
    rubricVersion: row.rubric_version,
    profileVersion: row.profile_version,
    coverage: row.coverage_json === null ? null : parseCoverage(row.coverage_json),
    score: row.score,
    passed: row.passed === 1,
    contested: row.contested === 1,
    contestedAt: row.contested_at,
    contestReason: row.contest_reason,
    note: row.note,
    checkedAt: row.checked_at,
  };
}

function toEvidenceSummary(row: MasteryEvidenceRecord): MasteryEvidenceSummary {
  return {
    stage: row.stage,
    evidenceType: row.evidenceType,
    passed: row.passed,
    contested: row.contested,
    checkedAt: row.checkedAt,
  };
}

function toStateSnapshot(row: BreakpointRecord): MasteryStateSnapshot {
  return {
    currentStage: row.currentStage,
    status: row.status,
    nextCheckAt: row.nextCheckAt,
    lastCheckedAt: row.lastCheckedAt,
  };
}

function mergeProfileDefinition(
  current: MasteryProfileDefinition,
  patch: MasteryProfilePatch,
): unknown {
  const merged: Record<string, unknown> = { ...current };
  if (patch.required !== undefined) merged.required = patch.required;
  if (patch.e1 !== undefined) {
    merged.e1 = {
      ...current.e1,
      ...patch.e1,
      rubric: { ...current.e1.rubric, ...(patch.e1.rubric ?? {}) },
    };
  }
  if (patch.e2 !== undefined) merged.e2 = { ...current.e2, ...patch.e2 };
  if (patch.e3 !== undefined) merged.e3 = { ...current.e3, ...patch.e3 };
  if (patch.recheck !== undefined) merged.recheck = { ...current.recheck, ...patch.recheck };
  return merged;
}

function normalizeSourceRefs(value: readonly string[]): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SOURCE_REFS) {
    throw new MasteryValidationError(
      `source_refs must be a non-empty array (max ${MAX_SOURCE_REFS})`,
    );
  }
  const refs: string[] = [];
  for (const item of value) {
    const ref = requireText(item, 'source_ref', MAX_SOURCE_REF_CHARS);
    if (!refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

function optionalScore(value: number | undefined): number | null {
  if (value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new MasteryValidationError('score must be 0..1');
  }
  return value;
}

function parseStringArray(value: string, label: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new MasteryStateError(`stored ${label} is not valid JSON`);
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new MasteryStateError(`stored ${label} is not a string array`);
  }
  return parsed as string[];
}

function parseCoverage(value: string): CoverageEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new MasteryStateError('stored coverage_json is not valid JSON');
  }
  if (!Array.isArray(parsed)) {
    throw new MasteryStateError('stored coverage_json is not an array');
  }
  return parsed as CoverageEntry[];
}

function normalizeId(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_ID_CHARS) {
    throw new MasteryValidationError(`${label} must be 1-${MAX_ID_CHARS} characters`);
  }
  return value.trim();
}

function normalizeProfileId(value: string): string {
  const id = normalizeId(value, 'profile_id');
  if (!PROFILE_ID_PATTERN.test(id)) {
    throw new MasteryValidationError('profile_id must match [a-z0-9][a-z0-9._-]*');
  }
  return id;
}

function normalizeGoalId(value: string): string {
  return requireText(value, 'goal_id', MAX_GOAL_ID_CHARS);
}

function normalizeTitle(value: string): string {
  return requireText(value, 'title', MAX_TITLE_CHARS);
}

function normalizeName(value: string): string {
  return requireText(value, 'name', 100);
}

function requireText(value: unknown, label: string, maxChars: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxChars) {
    throw new MasteryValidationError(`${label} must be a non-empty string (max ${maxChars})`);
  }
  return value.trim();
}

function optionalText(value: unknown, label: string, maxChars: number): string | null {
  if (value === undefined || value === null || value === '') return null;
  return requireText(value, label, maxChars);
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new MasteryValidationError(`unknown field: ${key}`);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
