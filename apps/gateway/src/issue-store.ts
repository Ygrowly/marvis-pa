import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DISPATCH_CATEGORIES,
  type DispatchCategory,
  type DispatchItemRecord,
  type SqliteDispatchRepository,
} from './dispatch-store.js';
import { localDateKey } from './proactive-timing.js';
import { PROCRASTINATION_CAUSES, type ProcrastinationCause } from './review-store.js';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const MAX_TITLE_CHARS = 300;
const MAX_TEXT_CHARS = 500;
const MAX_NOTE_CHARS = 1000;
const MAX_SOURCE_REF_CHARS = 500;
const MAX_DOSE_CHARS = 200;
const MAX_EVIDENCE_REFS = 50;
const MAX_SOLUTIONS = 20;
const MAX_SOLUTIONS_UNSTUCK = 3;
const MIN_SOLUTIONS_STUCK = 5;
const MAX_LIST_LIMIT = 200;
const DEFAULT_LIST_LIMIT = 50;

export const ISSUE_SOURCE_TYPES = ['review', 'dispatch', 'user', 'mastery'] as const;
export type IssueSourceType = (typeof ISSUE_SOURCE_TYPES)[number];

export const ISSUE_STATUSES = [
  'open',
  'diagnosing',
  'experimenting',
  'resolved',
  'escalated',
  'dropped',
] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

export const ISSUE_TRIAGE = ['goal', 'mastery', 'one_off', 'fear', 'leverage', 'other'] as const;
export type IssueTriage = (typeof ISSUE_TRIAGE)[number];

export const ISSUE_ROUTES = [
  'coach_goals',
  'mastery',
  'review',
  'coach_diagnose',
  'professional',
] as const;
export type IssueRoute = (typeof ISSUE_ROUTES)[number];

export const AQAL_QUADRANTS = ['inner', 'behavior', 'culture', 'system'] as const;
export type AqalQuadrant = (typeof AQAL_QUADRANTS)[number];

export const ISSUE_SOLUTION_STATUSES = [
  'proposed',
  'trying',
  'worked',
  'ruled_out',
  'abandoned',
] as const;
export type IssueSolutionStatus = (typeof ISSUE_SOLUTION_STATUSES)[number];

export const FOLLOW_UP_OUTCOMES = [
  'resolved',
  'continue',
  'next_solution',
  'escalate',
  'drop',
] as const;
export type FollowUpOutcome = (typeof FOLLOW_UP_OUTCOMES)[number];

export class IssueNotFoundError extends Error {}
export class IssueValidationError extends Error {}
export class IssueStateError extends Error {}

export interface IssueAttribution {
  readonly specific: boolean;
  readonly temporary: boolean;
  readonly changeable: boolean;
}

export interface IssueFear {
  readonly material?: string;
  readonly mental?: string;
  readonly relational?: string;
  readonly opportunity?: string;
}

export interface IssueDiagnosis {
  readonly triage: IssueTriage;
  readonly route: IssueRoute | null;
  readonly attribution: IssueAttribution | null;
  readonly procrastinationCause: ProcrastinationCause | null;
  readonly fear: IssueFear | null;
  readonly leverage: string | null;
  readonly note: string | null;
}

export interface RootCauseQuadrant {
  readonly quadrant: AqalQuadrant;
  readonly cause: string;
  readonly evidence: string | null;
  readonly actionable: boolean;
}

export interface RootCauses {
  readonly quadrants: readonly RootCauseQuadrant[];
  readonly main: AqalQuadrant;
}

export interface IssueFollowUp {
  readonly at: string;
  readonly outcome: FollowUpOutcome;
  readonly note: string;
  readonly evidenceRefs: readonly string[];
  readonly solutionId: string | null;
}

export interface IssueRecord {
  readonly id: string;
  readonly title: string;
  readonly titleKey: string;
  readonly sourceType: IssueSourceType;
  readonly sourceRef: string;
  readonly evidenceRefs: readonly string[];
  readonly status: IssueStatus;
  readonly occurrenceCount: number;
  readonly isComplex: boolean;
  readonly isStuck: boolean;
  readonly diagnosis: IssueDiagnosis | null;
  readonly rootCauses: RootCauses | null;
  readonly successCondition: string | null;
  readonly currentSolutionId: string | null;
  readonly followUps: readonly IssueFollowUp[];
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly followUpAt: string | null;
  readonly resolvedAt: string | null;
  readonly resolutionNote: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface IssueSolutionRecord {
  readonly id: string;
  readonly issueId: string;
  readonly description: string;
  readonly firstStep: string;
  readonly expectedEffect: string;
  readonly cost: string;
  readonly successSignal: string;
  readonly ruledOutIfFail: string;
  readonly sourceRef: string | null;
  readonly status: IssueSolutionStatus;
  readonly dose: string | null;
  readonly followUpAt: string | null;
  readonly resultNote: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface IssueDueEntry {
  readonly issue: IssueRecord;
  readonly overdue: boolean;
}

export interface CreateIssueInput {
  readonly title: string;
  readonly sourceType: IssueSourceType;
  readonly sourceRef: string;
  readonly evidenceRefs?: readonly string[];
}

export interface CreateIssueResult {
  readonly issue: IssueRecord;
  readonly deduplicated: boolean;
}

export interface IssueDiagnosePatch {
  readonly triage?: IssueTriage;
  readonly route?: IssueRoute | null;
  readonly attribution?: IssueAttribution | null;
  readonly procrastinationCause?: ProcrastinationCause | null;
  readonly fear?: IssueFear | null;
  readonly leverage?: string | null;
  readonly note?: string | null;
  readonly isComplex?: boolean;
  readonly isStuck?: boolean;
  readonly rootCauses?: RootCauses | null;
}

export interface AddIssueSolutionInput {
  readonly description: string;
  readonly firstStep: string;
  readonly expectedEffect: string;
  readonly cost: string;
  readonly successSignal: string;
  readonly ruledOutIfFail: string;
  readonly sourceRef?: string | null;
}

export interface SelectIssueSolutionInput {
  readonly successCondition: string;
  readonly followUpAt: string;
  readonly dose: string;
}

export interface ScheduleIssueInput {
  readonly description?: string;
  readonly estimatedMinutes: number;
  readonly prewrittenObstacle: string;
  readonly category?: DispatchCategory;
  readonly source?: string;
}

export interface FollowUpIssueInput {
  readonly outcome: FollowUpOutcome;
  readonly note: string;
  readonly evidenceRefs?: readonly string[];
  readonly followUpAt?: string;
}

export interface CloseIssueInput {
  readonly outcome: 'resolved' | 'escalated' | 'dropped';
  readonly note: string;
  readonly evidenceRefs?: readonly string[];
}

export interface IssueListOptions {
  readonly status?: IssueStatus;
  readonly sourceType?: IssueSourceType;
  readonly limit?: number;
}

export interface IssueStats {
  readonly issues: {
    readonly total: number;
    readonly open: number;
    readonly diagnosing: number;
    readonly experimenting: number;
    readonly resolved: number;
    readonly escalated: number;
    readonly dropped: number;
    readonly complex: number;
    readonly stuck: number;
    readonly average_survival_days: number | null;
    readonly average_open_age_days: number | null;
  };
  readonly solutions: {
    readonly total: number;
    readonly proposed: number;
    readonly trying: number;
    readonly worked: number;
    readonly ruled_out: number;
    readonly abandoned: number;
  };
  readonly by_source: Record<IssueSourceType, number>;
}

interface IssueRow {
  readonly id: string;
  readonly title: string;
  readonly title_key: string;
  readonly source_type: IssueSourceType;
  readonly source_ref: string;
  readonly evidence_refs_json: string;
  readonly status: IssueStatus;
  readonly occurrence_count: number;
  readonly is_complex: number;
  readonly is_stuck: number;
  readonly diagnosis_json: string | null;
  readonly root_causes_json: string | null;
  readonly success_condition: string | null;
  readonly current_solution_id: string | null;
  readonly follow_ups_json: string;
  readonly first_seen: string;
  readonly last_seen: string;
  readonly follow_up_at: string | null;
  readonly resolved_at: string | null;
  readonly resolution_note: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface SolutionRow {
  readonly id: string;
  readonly issue_id: string;
  readonly description: string;
  readonly first_step: string;
  readonly expected_effect: string;
  readonly cost: string;
  readonly success_signal: string;
  readonly ruled_out_if_fail: string;
  readonly source_ref: string | null;
  readonly status: IssueSolutionStatus;
  readonly dose: string | null;
  readonly follow_up_at: string | null;
  readonly result_note: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface IssueStoreOptions {
  readonly now?: () => number;
}

/**
 * Deterministic issue diagnosis and experiment tracking.
 *
 * The gateway is the only writer. AQAL and solution generation are user/model
 * inputs; this store only enforces the structural rules from the module doc so
 * a later model pass cannot bypass them.
 */
export class SqliteIssueRepository {
  private readonly now: () => number;

  constructor(
    private readonly db: DatabaseSync,
    private readonly dispatch: SqliteDispatchRepository,
    options: IssueStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  create(input: CreateIssueInput): CreateIssueResult {
    if (!isIssueSourceType(input.sourceType)) {
      throw new IssueValidationError('invalid issue source_type');
    }
    const title = normalizeRequiredText(input.title, 'title', MAX_TITLE_CHARS);
    assertObservableTitle(title);
    const titleKey = normalizeKey(title);
    const sourceRef = normalizeRequiredText(input.sourceRef, 'source_ref', MAX_SOURCE_REF_CHARS);
    const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs, 'evidence_refs');
    return this.transaction(() => {
      const existing = this.db
        .prepare(
          `SELECT * FROM issues
           WHERE title_key = ? AND status IN ('open', 'diagnosing', 'experimenting')
           ORDER BY last_seen DESC, id LIMIT 1`,
        )
        .get(titleKey) as IssueRow | undefined;
      const nowIso = this.timestamp();
      if (existing !== undefined) {
        const occurrenceCount = existing.occurrence_count + 1;
        const mergedEvidence = mergeUnique(
          parseJsonArray<string>(existing.evidence_refs_json),
          evidenceRefs,
        );
        this.db
          .prepare(
            `UPDATE issues SET
               occurrence_count = ?,
               last_seen = ?,
               evidence_refs_json = ?,
               is_complex = 1,
               updated_at = ?
             WHERE id = ?`,
          )
          .run(occurrenceCount, nowIso, JSON.stringify(mergedEvidence), nowIso, existing.id);
        return { issue: this.requireIssue(existing.id), deduplicated: true };
      }
      const id = `issue-${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO issues (
             id, title, title_key, source_type, source_ref, evidence_refs_json,
             status, occurrence_count, is_complex, is_stuck, follow_ups_json,
             first_seen, last_seen, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'open', 1, 0, 0, '[]', ?, ?, ?, ?)`,
        )
        .run(
          id,
          title,
          titleKey,
          input.sourceType,
          sourceRef,
          JSON.stringify(evidenceRefs),
          nowIso,
          nowIso,
          nowIso,
          nowIso,
        );
      return { issue: this.requireIssue(id), deduplicated: false };
    });
  }

  get(id: string): IssueRecord {
    const row = this.db.prepare('SELECT * FROM issues WHERE id = ?').get(id) as
      | IssueRow
      | undefined;
    if (row === undefined) {
      throw new IssueNotFoundError(`issue not found: ${id}`);
    }
    return toIssue(row);
  }

  list(options: IssueListOptions = {}): readonly IssueRecord[] {
    const status = options.status;
    if (status !== undefined && !isIssueStatus(status)) {
      throw new IssueValidationError('invalid issue status');
    }
    const sourceType = options.sourceType;
    if (sourceType !== undefined && !isIssueSourceType(sourceType)) {
      throw new IssueValidationError('invalid issue source_type');
    }
    const limit = options.limit ?? DEFAULT_LIST_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
      throw new IssueValidationError(`limit must be 1..${MAX_LIST_LIMIT}`);
    }
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (status !== undefined) {
      conditions.push('status = ?');
      params.push(status);
    }
    if (sourceType !== undefined) {
      conditions.push('source_type = ?');
      params.push(sourceType);
    }
    const where = conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`;
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM issues ${where} ORDER BY last_seen DESC, id LIMIT ?`)
      .all(...params) as unknown as IssueRow[];
    return rows.map(toIssue);
  }

  due(date?: string): readonly IssueDueEntry[] {
    const day = date ?? localDateKey(this.now());
    if (!isValidDateKey(day)) {
      throw new IssueValidationError('date must be YYYY-MM-DD');
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM issues
         WHERE status = 'experimenting' AND follow_up_at IS NOT NULL AND follow_up_at <= ?
         ORDER BY follow_up_at, id`,
      )
      .all(day) as unknown as IssueRow[];
    return rows.map((row) => {
      const issue = toIssue(row);
      return { issue, overdue: issue.followUpAt !== null && issue.followUpAt < day };
    });
  }

  diagnose(id: string, patch: IssueDiagnosePatch): IssueRecord {
    return this.transaction(() => {
      const issue = this.requireIssue(id);
      if (issue.status === 'experimenting') {
        throw new IssueStateError('diagnosis is frozen while experimenting');
      }
      if (isTerminalStatus(issue.status)) {
        throw new IssueStateError(`issue ${id} is ${issue.status}`);
      }
      if (Object.keys(patch).length === 0) {
        throw new IssueValidationError('issue diagnose needs at least one field');
      }
      if (patch.triage !== undefined && !isIssueTriage(patch.triage)) {
        throw new IssueValidationError('invalid issue triage');
      }
      if (patch.route !== undefined && patch.route !== null && !isIssueRoute(patch.route)) {
        throw new IssueValidationError('invalid issue route');
      }
      if (patch.attribution !== undefined && patch.attribution !== null) {
        assertAttribution(patch.attribution);
      }
      if (
        patch.procrastinationCause !== undefined &&
        patch.procrastinationCause !== null &&
        !isProcrastinationCause(patch.procrastinationCause)
      ) {
        throw new IssueValidationError('invalid procrastination_cause');
      }
      const fear = patch.fear === undefined ? undefined : normalizeFear(patch.fear);
      const leverage =
        patch.leverage === undefined
          ? undefined
          : normalizeOptionalText(patch.leverage, 'leverage', MAX_TEXT_CHARS);
      const note =
        patch.note === undefined
          ? undefined
          : normalizeOptionalText(patch.note, 'note', MAX_NOTE_CHARS);
      if (patch.isComplex === false && issue.occurrenceCount >= 2) {
        throw new IssueValidationError('repeated issues cannot clear is_complex');
      }
      const rootCauses =
        patch.rootCauses === undefined
          ? undefined
          : patch.rootCauses === null
            ? null
            : normalizeRootCauses(patch.rootCauses);

      const current = issue.diagnosis;
      const triage = patch.triage ?? current?.triage;
      if (triage === undefined) {
        throw new IssueValidationError('triage is required for the first diagnosis');
      }
      const diagnosis: IssueDiagnosis = {
        triage,
        route: patch.route === undefined ? (current?.route ?? null) : patch.route,
        attribution:
          patch.attribution === undefined ? (current?.attribution ?? null) : patch.attribution,
        procrastinationCause:
          patch.procrastinationCause === undefined
            ? (current?.procrastinationCause ?? null)
            : patch.procrastinationCause,
        fear: fear === undefined ? (current?.fear ?? null) : fear,
        leverage: leverage === undefined ? (current?.leverage ?? null) : leverage,
        note: note === undefined ? (current?.note ?? null) : note,
      };
      const nextRootCauses = rootCauses === undefined ? issue.rootCauses : rootCauses;
      const isComplex = patch.isComplex ?? issue.isComplex;
      const isStuck = patch.isStuck ?? issue.isStuck;
      this.db
        .prepare(
          `UPDATE issues SET
             status = 'diagnosing',
             diagnosis_json = ?,
             root_causes_json = ?,
             is_complex = ?,
             is_stuck = ?,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(
          JSON.stringify(diagnosis),
          nextRootCauses === null ? null : JSON.stringify(nextRootCauses),
          isComplex ? 1 : 0,
          isStuck ? 1 : 0,
          this.timestamp(),
          id,
        );
      return this.requireIssue(id);
    });
  }

  addSolutions(
    id: string,
    inputs: readonly AddIssueSolutionInput[],
  ): readonly IssueSolutionRecord[] {
    return this.transaction(() => {
      const issue = this.requireIssue(id);
      if (issue.status !== 'diagnosing') {
        throw new IssueStateError('diagnose the issue before adding solutions');
      }
      if (inputs.length === 0) {
        throw new IssueValidationError('at least one solution is required');
      }
      const existing = this.listSolutions(id);
      const total = existing.length + inputs.length;
      if (total > MAX_SOLUTIONS) {
        throw new IssueValidationError(`issue solutions are capped at ${MAX_SOLUTIONS}`);
      }
      if (!issue.isStuck && total > MAX_SOLUTIONS_UNSTUCK) {
        throw new IssueValidationError(
          `unstuck issues allow at most ${MAX_SOLUTIONS_UNSTUCK} solutions; mark is_stuck first`,
        );
      }
      const normalized = inputs.map((input) => ({
        description: normalizeRequiredText(input.description, 'description', MAX_TEXT_CHARS),
        firstStep: normalizeRequiredText(input.firstStep, 'first_step', MAX_TEXT_CHARS),
        expectedEffect: normalizeRequiredText(
          input.expectedEffect,
          'expected_effect',
          MAX_TEXT_CHARS,
        ),
        cost: normalizeRequiredText(input.cost, 'cost', MAX_TEXT_CHARS),
        successSignal: normalizeRequiredText(input.successSignal, 'success_signal', MAX_TEXT_CHARS),
        ruledOutIfFail: normalizeRequiredText(
          input.ruledOutIfFail,
          'ruled_out_if_fail',
          MAX_TEXT_CHARS,
        ),
        sourceRef: normalizeOptionalText(input.sourceRef, 'source_ref', MAX_SOURCE_REF_CHARS),
      }));
      const nowIso = this.timestamp();
      const created: IssueSolutionRecord[] = [];
      for (const solution of normalized) {
        const solutionId = `solution-${randomUUID()}`;
        this.db
          .prepare(
            `INSERT INTO issue_solutions (
               id, issue_id, description, first_step, expected_effect, cost,
               success_signal, ruled_out_if_fail, source_ref, status, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`,
          )
          .run(
            solutionId,
            id,
            solution.description,
            solution.firstStep,
            solution.expectedEffect,
            solution.cost,
            solution.successSignal,
            solution.ruledOutIfFail,
            solution.sourceRef,
            nowIso,
            nowIso,
          );
        created.push(this.requireSolution(solutionId));
      }
      return created;
    });
  }

  listSolutions(id: string): readonly IssueSolutionRecord[] {
    this.requireIssue(id);
    const rows = this.db
      .prepare('SELECT * FROM issue_solutions WHERE issue_id = ? ORDER BY created_at, rowid')
      .all(id) as unknown as SolutionRow[];
    return rows.map(toSolution);
  }

  selectSolution(id: string, solutionId: string, input: SelectIssueSolutionInput): IssueRecord {
    return this.transaction(() => {
      const issue = this.requireIssue(id);
      if (issue.status !== 'diagnosing') {
        throw new IssueStateError('diagnose the issue before selecting a solution');
      }
      const solution = this.requireSolution(solutionId);
      if (solution.issueId !== id) {
        throw new IssueValidationError('solution does not belong to this issue');
      }
      if (solution.status !== 'proposed') {
        throw new IssueStateError(`solution ${solutionId} is ${solution.status}`);
      }
      const solutions = this.listSolutions(id);
      if (issue.isStuck && solutions.length < MIN_SOLUTIONS_STUCK) {
        throw new IssueValidationError(
          `stuck issues need at least ${MIN_SOLUTIONS_STUCK} solutions before experimenting`,
        );
      }
      if (!issue.isStuck && solutions.length > MAX_SOLUTIONS_UNSTUCK) {
        throw new IssueValidationError(
          `unstuck issues allow at most ${MAX_SOLUTIONS_UNSTUCK} solutions`,
        );
      }
      if (issue.isComplex && issue.rootCauses === null) {
        throw new IssueValidationError('complex issues need AQAL root causes before experimenting');
      }
      const trying = this.db
        .prepare(
          `SELECT id FROM issue_solutions
           WHERE issue_id = ? AND status = 'trying' AND id <> ? LIMIT 1`,
        )
        .get(id, solutionId) as { id?: string } | undefined;
      if (trying !== undefined) {
        throw new IssueStateError('another solution is already trying');
      }
      const successCondition = normalizeRequiredText(
        input.successCondition,
        'success_condition',
        MAX_TEXT_CHARS,
      );
      const followUpAt = normalizeFutureDateKey(input.followUpAt, 'follow_up_at', this.now());
      const dose = normalizeRequiredText(input.dose, 'dose', MAX_DOSE_CHARS);
      const nowIso = this.timestamp();
      this.db
        .prepare(
          `UPDATE issue_solutions SET
             status = 'trying', dose = ?, follow_up_at = ?, result_note = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(dose, followUpAt, nowIso, solutionId);
      this.db
        .prepare(
          `UPDATE issues SET
             status = 'experimenting',
             success_condition = ?,
             current_solution_id = ?,
             follow_up_at = ?,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(successCondition, solutionId, followUpAt, nowIso, id);
      return this.requireIssue(id);
    });
  }

  schedule(id: string, input: ScheduleIssueInput): DispatchItemRecord {
    const issue = this.requireIssue(id);
    if (issue.status !== 'experimenting') {
      throw new IssueStateError(`issue ${id} is ${issue.status}`);
    }
    const solution =
      issue.currentSolutionId === null ? null : this.requireSolution(issue.currentSolutionId);
    if (solution === null || solution.status !== 'trying') {
      throw new IssueStateError('issue has no trying solution');
    }
    const description = normalizeRequiredText(
      input.description ?? solution.description,
      'description',
      MAX_TEXT_CHARS,
    );
    if (
      !Number.isSafeInteger(input.estimatedMinutes) ||
      input.estimatedMinutes < 1 ||
      input.estimatedMinutes > 1440
    ) {
      throw new IssueValidationError('estimated_minutes must be between 1 and 1440');
    }
    const prewrittenObstacle = normalizeRequiredText(
      input.prewrittenObstacle,
      'prewritten_obstacle',
      MAX_TEXT_CHARS,
    );
    const category = input.category ?? 'project';
    if (!DISPATCH_CATEGORIES.includes(category)) {
      throw new IssueValidationError('invalid dispatch category');
    }
    const source = normalizeOptionalText(input.source, 'source', MAX_TEXT_CHARS) ?? `issue:${id}`;
    return this.dispatch.addItem({
      description,
      category,
      issueId: id,
      estimatedMinutes: input.estimatedMinutes,
      prewrittenObstacle,
      source,
    });
  }

  followUp(id: string, input: FollowUpIssueInput): IssueRecord {
    return this.transaction(() => {
      const issue = this.requireIssue(id);
      if (issue.status !== 'experimenting') {
        throw new IssueStateError(`issue ${id} is ${issue.status}`);
      }
      if (!isFollowUpOutcome(input.outcome)) {
        throw new IssueValidationError('invalid follow-up outcome');
      }
      const note = normalizeRequiredText(input.note, 'note', MAX_NOTE_CHARS);
      const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs, 'evidence_refs');
      const solutionId = issue.currentSolutionId;
      const solution = solutionId === null ? null : this.requireSolution(solutionId);
      if (solution === null || solution.status !== 'trying') {
        throw new IssueStateError('issue has no trying solution');
      }
      const nowIso = this.timestamp();
      const followUps = [...issue.followUps];
      const evidence = mergeUnique(issue.evidenceRefs, evidenceRefs);
      let nextStatus: IssueStatus = issue.status;
      let nextFollowUpAt: string | null = issue.followUpAt;
      let nextCurrentSolutionId: string | null = issue.currentSolutionId;
      let resolvedAt: string | null = issue.resolvedAt;
      let resolutionNote: string | null = issue.resolutionNote;
      let isStuck = issue.isStuck;

      if (input.outcome === 'continue') {
        const continued = followUps.filter((entry) => entry.outcome === 'continue').length;
        if (continued >= 1) {
          throw new IssueValidationError('continue is allowed only once; change solution or close');
        }
        const next = normalizeFutureDateKey(input.followUpAt, 'follow_up_at', this.now());
        if (issue.followUpAt !== null && next <= issue.followUpAt) {
          throw new IssueValidationError('follow_up_at must be later than the current one');
        }
        nextFollowUpAt = next;
        this.db
          .prepare('UPDATE issue_solutions SET follow_up_at = ?, updated_at = ? WHERE id = ?')
          .run(next, nowIso, solution.id);
      } else if (input.outcome === 'resolved') {
        if (evidenceRefs.length === 0) {
          throw new IssueValidationError('resolved issues need at least one new evidence ref');
        }
        nextStatus = 'resolved';
        resolvedAt = nowIso;
        resolutionNote = note;
        nextFollowUpAt = null;
        this.db
          .prepare(
            `UPDATE issue_solutions SET
               status = 'worked', result_note = ?, follow_up_at = NULL, updated_at = ?
             WHERE id = ?`,
          )
          .run(note, nowIso, solution.id);
      } else if (input.outcome === 'next_solution') {
        nextStatus = 'diagnosing';
        nextFollowUpAt = null;
        nextCurrentSolutionId = null;
        this.db
          .prepare(
            `UPDATE issue_solutions SET
               status = 'ruled_out', result_note = ?, follow_up_at = NULL, updated_at = ?
             WHERE id = ?`,
          )
          .run(note, nowIso, solution.id);
        const ruledOut = this.db
          .prepare(
            `SELECT COUNT(*) AS count FROM issue_solutions
             WHERE issue_id = ? AND status = 'ruled_out'`,
          )
          .get(id) as { count: number };
        if (Number(ruledOut.count) >= 2) {
          isStuck = true;
        }
      } else if (input.outcome === 'escalate') {
        nextStatus = 'escalated';
        nextFollowUpAt = null;
        nextCurrentSolutionId = null;
        resolutionNote = note;
        this.db
          .prepare(
            `UPDATE issue_solutions SET
               status = 'abandoned', result_note = ?, follow_up_at = NULL, updated_at = ?
             WHERE id = ?`,
          )
          .run(note, nowIso, solution.id);
      } else {
        nextStatus = 'dropped';
        nextFollowUpAt = null;
        nextCurrentSolutionId = null;
        resolutionNote = note;
        this.db
          .prepare(
            `UPDATE issue_solutions SET
               status = 'abandoned', result_note = ?, follow_up_at = NULL, updated_at = ?
             WHERE id = ?`,
          )
          .run(note, nowIso, solution.id);
      }

      followUps.push({
        at: nowIso,
        outcome: input.outcome,
        note,
        evidenceRefs,
        solutionId: solution.id,
      });
      this.db
        .prepare(
          `UPDATE issues SET
             status = ?,
             current_solution_id = ?,
             follow_up_at = ?,
             resolved_at = ?,
             resolution_note = ?,
             is_stuck = ?,
             evidence_refs_json = ?,
             follow_ups_json = ?,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextStatus,
          nextCurrentSolutionId,
          nextFollowUpAt,
          resolvedAt,
          resolutionNote,
          isStuck ? 1 : 0,
          JSON.stringify(evidence),
          JSON.stringify(followUps),
          nowIso,
          id,
        );
      return this.requireIssue(id);
    });
  }

  close(id: string, input: CloseIssueInput): IssueRecord {
    return this.transaction(() => {
      const issue = this.requireIssue(id);
      if (isTerminalStatus(issue.status)) {
        throw new IssueStateError(`issue ${id} is ${issue.status}`);
      }
      if (
        input.outcome !== 'resolved' &&
        input.outcome !== 'escalated' &&
        input.outcome !== 'dropped'
      ) {
        throw new IssueValidationError('invalid close outcome');
      }
      const note = normalizeRequiredText(input.note, 'note', MAX_NOTE_CHARS);
      const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs, 'evidence_refs');
      const evidence = mergeUnique(issue.evidenceRefs, evidenceRefs);
      const nowIso = this.timestamp();
      const solution =
        issue.currentSolutionId === null ? null : this.requireSolution(issue.currentSolutionId);

      if (input.outcome === 'resolved') {
        if (issue.status !== 'experimenting') {
          throw new IssueStateError('resolved requires an experimenting issue');
        }
        if (issue.successCondition === null) {
          throw new IssueValidationError('resolved issues need a success_condition');
        }
        if (evidenceRefs.length === 0) {
          throw new IssueValidationError('resolved issues need at least one new evidence ref');
        }
        if (solution !== null && solution.status === 'trying') {
          this.db
            .prepare(
              `UPDATE issue_solutions SET
                 status = 'worked', result_note = ?, follow_up_at = NULL, updated_at = ?
               WHERE id = ?`,
            )
            .run(note, nowIso, solution.id);
        }
        this.db
          .prepare(
            `UPDATE issues SET
               status = 'resolved',
               resolved_at = ?,
               resolution_note = ?,
               follow_up_at = NULL,
               evidence_refs_json = ?,
               updated_at = ?
             WHERE id = ?`,
          )
          .run(nowIso, note, JSON.stringify(evidence), nowIso, id);
        return this.requireIssue(id);
      }

      if (solution !== null && solution.status === 'trying') {
        this.db
          .prepare(
            `UPDATE issue_solutions SET
               status = 'abandoned', result_note = ?, follow_up_at = NULL, updated_at = ?
             WHERE id = ?`,
          )
          .run(note, nowIso, solution.id);
      }
      this.db
        .prepare(
          `UPDATE issues SET
             status = ?,
             resolution_note = ?,
             current_solution_id = NULL,
             follow_up_at = NULL,
             evidence_refs_json = ?,
             updated_at = ?
           WHERE id = ?`,
        )
        .run(input.outcome, note, JSON.stringify(evidence), nowIso, id);
      return this.requireIssue(id);
    });
  }

  stats(from: string, to: string): IssueStats {
    if (!isValidDateKey(from) || !isValidDateKey(to)) {
      throw new IssueValidationError('from/to must be YYYY-MM-DD');
    }
    if (from > to) {
      throw new IssueValidationError('from must not be after to');
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM issues
         WHERE date(first_seen, 'localtime') >= ? AND date(first_seen, 'localtime') <= ?`,
      )
      .all(from, to) as unknown as IssueRow[];
    const issues = rows.map(toIssue);
    const counts: Record<IssueStatus, number> = {
      open: 0,
      diagnosing: 0,
      experimenting: 0,
      resolved: 0,
      escalated: 0,
      dropped: 0,
    };
    const bySource: Record<IssueSourceType, number> = {
      review: 0,
      dispatch: 0,
      user: 0,
      mastery: 0,
    };
    let complex = 0;
    let stuck = 0;
    const resolvedAges: number[] = [];
    const openAges: number[] = [];
    const today = localDateKey(this.now());
    for (const issue of issues) {
      counts[issue.status] += 1;
      bySource[issue.sourceType] += 1;
      if (issue.isComplex) complex += 1;
      if (issue.isStuck) stuck += 1;
      if (issue.resolvedAt !== null) {
        resolvedAges.push(daysBetween(localDayOf(issue.firstSeen), localDayOf(issue.resolvedAt)));
      } else if (!isTerminalStatus(issue.status)) {
        openAges.push(daysBetween(localDayOf(issue.firstSeen), today));
      }
    }
    const solutionRows = this.db
      .prepare(
        `SELECT s.status, COUNT(*) AS count
         FROM issue_solutions s
         JOIN issues i ON i.id = s.issue_id
         WHERE date(i.first_seen, 'localtime') >= ? AND date(i.first_seen, 'localtime') <= ?
         GROUP BY s.status`,
      )
      .all(from, to) as unknown as Array<{ status: IssueSolutionStatus; count: number }>;
    const solutionCounts: Record<IssueSolutionStatus, number> = {
      proposed: 0,
      trying: 0,
      worked: 0,
      ruled_out: 0,
      abandoned: 0,
    };
    for (const row of solutionRows) {
      if (row.status in solutionCounts) {
        solutionCounts[row.status] = Number(row.count);
      }
    }
    return {
      issues: {
        total: issues.length,
        ...counts,
        complex,
        stuck,
        average_survival_days: average(resolvedAges),
        average_open_age_days: average(openAges),
      },
      solutions: {
        total: Object.values(solutionCounts).reduce((sum, count) => sum + count, 0),
        ...solutionCounts,
      },
      by_source: bySource,
    };
  }

  private requireIssue(id: string): IssueRecord {
    const row = this.db.prepare('SELECT * FROM issues WHERE id = ?').get(id) as
      | IssueRow
      | undefined;
    if (row === undefined) {
      throw new IssueNotFoundError(`issue not found: ${id}`);
    }
    return toIssue(row);
  }

  private requireSolution(id: string): IssueSolutionRecord {
    const row = this.db.prepare('SELECT * FROM issue_solutions WHERE id = ?').get(id) as
      | SolutionRow
      | undefined;
    if (row === undefined) {
      throw new IssueNotFoundError(`issue solution not found: ${id}`);
    }
    return toSolution(row);
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

function toIssue(row: IssueRow): IssueRecord {
  return {
    id: row.id,
    title: row.title,
    titleKey: row.title_key,
    sourceType: row.source_type,
    sourceRef: row.source_ref,
    evidenceRefs: parseJsonArray<string>(row.evidence_refs_json),
    status: row.status,
    occurrenceCount: Number(row.occurrence_count),
    isComplex: row.is_complex === 1,
    isStuck: row.is_stuck === 1,
    diagnosis: parseJson<IssueDiagnosis | null>(row.diagnosis_json, null),
    rootCauses: parseJson<RootCauses | null>(row.root_causes_json, null),
    successCondition: row.success_condition,
    currentSolutionId: row.current_solution_id,
    followUps: parseJsonArray<IssueFollowUp>(row.follow_ups_json),
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
    followUpAt: row.follow_up_at,
    resolvedAt: row.resolved_at,
    resolutionNote: row.resolution_note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toSolution(row: SolutionRow): IssueSolutionRecord {
  return {
    id: row.id,
    issueId: row.issue_id,
    description: row.description,
    firstStep: row.first_step,
    expectedEffect: row.expected_effect,
    cost: row.cost,
    successSignal: row.success_signal,
    ruledOutIfFail: row.ruled_out_if_fail,
    sourceRef: row.source_ref,
    status: row.status,
    dose: row.dose,
    followUpAt: row.follow_up_at,
    resultNote: row.result_note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const TRAIT_PATTERNS = [
  '我这个人',
  '我的性格',
  '我天生',
  '我不适合',
  '我太笨',
  '学校不好',
  '运气不好',
] as const;

function assertObservableTitle(title: string): void {
  if (TRAIT_PATTERNS.some((pattern) => title.includes(pattern))) {
    throw new IssueValidationError(
      'title must describe an observable situation, not a trait; rewrite with when/where/what happened',
    );
  }
}

function normalizeKey(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function normalizeRequiredText(value: string, field: string, max: number): string {
  if (typeof value !== 'string') {
    throw new IssueValidationError(`${field} must be a string`);
  }
  const text = value.trim();
  if (text.length === 0) {
    throw new IssueValidationError(`${field} must not be empty`);
  }
  if (text.length > max) {
    throw new IssueValidationError(`${field} must be at most ${max} chars`);
  }
  return text;
}

function normalizeOptionalText(
  value: string | null | undefined,
  field: string,
  max: number,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return normalizeRequiredText(value, field, max);
}

function normalizeEvidenceRefs(
  value: readonly string[] | undefined,
  field: string,
): readonly string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new IssueValidationError(`${field} must be an array`);
  }
  if (value.length > MAX_EVIDENCE_REFS) {
    throw new IssueValidationError(`${field} is capped at ${MAX_EVIDENCE_REFS}`);
  }
  const refs: string[] = [];
  for (const ref of value) {
    refs.push(normalizeRequiredText(ref, field, MAX_SOURCE_REF_CHARS));
  }
  return mergeUnique([], refs);
}

function mergeUnique(first: readonly string[], second: readonly string[]): readonly string[] {
  return [...new Set([...first, ...second])];
}

function normalizeFear(value: IssueFear | null): IssueFear | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new IssueValidationError('fear must be an object');
  }
  const allowed = ['material', 'mental', 'relational', 'opportunity'] as const;
  const result: Record<string, string> = {};
  let count = 0;
  for (const key of allowed) {
    const raw = value[key];
    if (raw === undefined || raw === null) {
      continue;
    }
    const text = normalizeRequiredText(raw, `fear.${key}`, MAX_TEXT_CHARS);
    result[key] = text;
    count += 1;
  }
  if (Object.keys(value).some((key) => !allowed.includes(key as (typeof allowed)[number]))) {
    throw new IssueValidationError('fear has an unknown quadrant');
  }
  if (count === 0) {
    throw new IssueValidationError('fear needs at least one quadrant');
  }
  return result;
}

function normalizeRootCauses(value: RootCauses): RootCauses {
  if (typeof value !== 'object' || value === null || !Array.isArray(value.quadrants)) {
    throw new IssueValidationError('root_causes.quadrants must be an array');
  }
  if (!isAqalQuadrant(value.main)) {
    throw new IssueValidationError('root_causes.main must be an AQAL quadrant');
  }
  if (value.quadrants.length !== AQAL_QUADRANTS.length) {
    throw new IssueValidationError('root_causes must cover all four AQAL quadrants');
  }
  const seen = new Set<AqalQuadrant>();
  const quadrants: RootCauseQuadrant[] = [];
  for (const rawEntry of value.quadrants as readonly unknown[]) {
    if (typeof rawEntry !== 'object' || rawEntry === null || Array.isArray(rawEntry)) {
      throw new IssueValidationError('root_causes.quadrant must be an object');
    }
    const quadrant = rawEntry as RootCauseQuadrant;
    if (!isAqalQuadrant(quadrant.quadrant)) {
      throw new IssueValidationError('invalid AQAL quadrant');
    }
    if (seen.has(quadrant.quadrant)) {
      throw new IssueValidationError('AQAL quadrants must be unique');
    }
    if (typeof quadrant.actionable !== 'boolean') {
      throw new IssueValidationError('root_causes.actionable must be a boolean');
    }
    seen.add(quadrant.quadrant);
    quadrants.push({
      quadrant: quadrant.quadrant,
      cause: normalizeRequiredText(quadrant.cause, 'root_causes.cause', MAX_TEXT_CHARS),
      evidence:
        quadrant.evidence === null
          ? null
          : normalizeRequiredText(quadrant.evidence, 'root_causes.evidence', MAX_TEXT_CHARS),
      actionable: quadrant.actionable,
    });
  }
  if (!seen.has(value.main)) {
    throw new IssueValidationError('root_causes.main must match one of the quadrants');
  }
  return { quadrants, main: value.main };
}

function assertAttribution(value: IssueAttribution): void {
  if (
    typeof value !== 'object' ||
    value === null ||
    typeof value.specific !== 'boolean' ||
    typeof value.temporary !== 'boolean' ||
    typeof value.changeable !== 'boolean'
  ) {
    throw new IssueValidationError('attribution needs specific/temporary/changeable booleans');
  }
}

function isValidDateKey(value: string): boolean {
  if (!DATE_PATTERN.test(value)) {
    return false;
  }
  const [year, month, day] = value.split('-').map(Number);
  if (year === undefined || month === undefined || day === undefined) {
    return false;
  }
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

function normalizeFutureDateKey(value: string | undefined, field: string, now: number): string {
  if (typeof value !== 'string' || !isValidDateKey(value)) {
    throw new IssueValidationError(`${field} must be YYYY-MM-DD`);
  }
  if (value < localDateKey(now)) {
    throw new IssueValidationError(`${field} must not be in the past`);
  }
  return value;
}

function localDayOf(iso: string): string {
  return localDateKey(Date.parse(iso));
}

function daysBetween(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  return Math.max(0, Math.floor((end - start) / DAY_MS));
}

function average(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sum = values.reduce((total, value) => total + value, 0);
  return Math.round((sum / values.length) * 10) / 10;
}

function parseJson<T>(text: string | null, fallback: T): T {
  if (text === null) {
    return fallback;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function parseJsonArray<T>(text: string): readonly T[] {
  const parsed = parseJson<unknown>(text, []);
  return Array.isArray(parsed) ? (parsed as T[]) : [];
}

function isIssueSourceType(value: string): value is IssueSourceType {
  return (ISSUE_SOURCE_TYPES as readonly string[]).includes(value);
}

function isIssueStatus(value: string): value is IssueStatus {
  return (ISSUE_STATUSES as readonly string[]).includes(value);
}

function isIssueTriage(value: string): value is IssueTriage {
  return (ISSUE_TRIAGE as readonly string[]).includes(value);
}

function isIssueRoute(value: string): value is IssueRoute {
  return (ISSUE_ROUTES as readonly string[]).includes(value);
}

function isAqalQuadrant(value: string): value is AqalQuadrant {
  return (AQAL_QUADRANTS as readonly string[]).includes(value);
}

function isFollowUpOutcome(value: string): value is FollowUpOutcome {
  return (FOLLOW_UP_OUTCOMES as readonly string[]).includes(value);
}

function isProcrastinationCause(value: string): value is ProcrastinationCause {
  return (PROCRASTINATION_CAUSES as readonly string[]).includes(value);
}

function isTerminalStatus(status: IssueStatus): boolean {
  return status === 'resolved' || status === 'escalated' || status === 'dropped';
}
