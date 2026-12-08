import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { DispatchStats, SqliteDispatchRepository } from './dispatch-store.js';
import { localDateKey, weekdayOf } from './proactive-timing.js';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const MAX_ERRORS = 3;
const MAX_WINS = 10;
const MAX_SOLUTIONS = 20;
const MAX_TEXT_CHARS = 500;
const MAX_LABEL_CHARS = 100;
const MAX_WEEKLY_HOURS = 168;
const MAX_MISTAKES_LIMIT = 200;
const DEFAULT_MISTAKES_LIMIT = 50;

export const REVIEW_STATUSES = ['draft', 'sent', 'in_progress', 'closed', 'skipped'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const MISTAKE_TYPES = ['careless', 'others_wrong', 'unknown', 'others_right'] as const;
export type MistakeType = (typeof MISTAKE_TYPES)[number];

export const MISTAKE_STATUSES = ['open', 'eliminated', 'upgraded'] as const;
export type MistakeStatus = (typeof MISTAKE_STATUSES)[number];

/** jy-15 five causes plus the escape hatch that routes to coach-diagnose. */
export const PROCRASTINATION_CAUSES = [
  'pain',
  'perfectionism',
  'future_confidence',
  'future_reward',
  'self_deception',
  'other',
] as const;
export type ProcrastinationCause = (typeof PROCRASTINATION_CAUSES)[number];

export const SOLUTION_KINDS = ['strategy_change', 'obstacle_change', 'other'] as const;
export type SolutionKind = (typeof SOLUTION_KINDS)[number];

export const SOLUTION_STATUSES = ['proposed', 'confirmed', 'rejected', 'backlog'] as const;
export type SolutionStatus = (typeof SOLUTION_STATUSES)[number];

/**
 * `due` is an implementation state between the calendar threshold and the
 * user's jy-18 judgement; the module doc only names the terminal states.
 */
export const THRESHOLD_STATUSES = ['not_due', 'due', 'valid', 'invalid'] as const;
export type ThresholdStatus = (typeof THRESHOLD_STATUSES)[number];

export class ReviewNotFoundError extends Error {}
export class ReviewValidationError extends Error {}
export class ReviewStateError extends Error {}

export interface GoalStrategySnapshot {
  readonly id: string;
  readonly description: string;
  readonly dose: string | null;
  readonly start_date: string | null;
  readonly review_date: string | null;
  readonly status: string;
}

export interface GoalSnapshotEntry {
  readonly id: string;
  readonly title: string;
  readonly deadline: string;
  readonly target_metric: string;
  readonly verifiable_action: string;
  readonly main_obstacle: {
    readonly id: string;
    readonly description: string;
    readonly status: string;
  } | null;
  readonly strategies: readonly GoalStrategySnapshot[];
}

export interface GoalSnapshot {
  readonly goals: readonly GoalSnapshotEntry[];
}

export type MistakeTypeCounts = Record<MistakeType, number>;

export interface ReviewStatsSnapshot {
  readonly dispatch: {
    readonly plans: number;
    readonly items: { readonly done: number; readonly partial: number; readonly missed: number };
    readonly estimate_total: number;
    readonly actual_total: number;
    readonly obstacle_hits: { readonly yes: number; readonly partial: number; readonly no: number };
    readonly obstacle_hit_rate: number | null;
    readonly most_important: { readonly total: number; readonly done: number };
  };
  readonly mastery: {
    readonly breakpoints: {
      readonly learning: number;
      readonly mastered: number;
      readonly regressed: number;
      readonly contested: number;
    };
    readonly due_count: number;
    readonly evidence_count: number;
  };
  readonly mistakes: {
    readonly open: number;
    readonly high_occurrence: number;
    readonly by_type: MistakeTypeCounts;
  };
}

export interface TimeReportSelfReport {
  readonly source: 'self_report';
  readonly investment_hours: number;
  readonly necessary_hours: number;
  readonly unnecessary_hours: number;
  readonly waste_hours: number;
  readonly investment_days_90plus?: number;
}

export interface TimeReportUnavailable {
  readonly source: 'unavailable';
}

export type TimeReport = TimeReportSelfReport | TimeReportUnavailable;

export interface ErrorAttribution {
  readonly specific: boolean;
  readonly temporary: boolean;
  readonly changeable: boolean;
}

export interface ReviewErrorInput {
  readonly description: string;
  readonly attribution: ErrorAttribution;
  readonly procrastination_cause?: ProcrastinationCause | null;
  readonly next_action?: string | null;
  readonly route_to_diagnose?: boolean;
}

export interface ReviewError {
  readonly description: string;
  readonly attribution: ErrorAttribution;
  readonly procrastination_cause: ProcrastinationCause | null;
  readonly next_action: string | null;
  readonly route_to_diagnose: boolean;
}

export interface ReviewSolution {
  readonly description: string;
  readonly kind: SolutionKind;
  readonly status: SolutionStatus;
}

export interface ThresholdCheckEntry {
  readonly strategy_id: string;
  readonly goal_id: string;
  readonly description: string;
  readonly start_date: string | null;
  readonly days_since_start: number | null;
  readonly status: ThresholdStatus;
  readonly reason?: string;
  readonly note?: string;
}

export interface ThresholdCheck {
  readonly checks: readonly ThresholdCheckEntry[];
}

export interface ReviewSourceRefs {
  readonly plan_ids: readonly string[];
  readonly breakpoint_ids: readonly string[];
}

export interface ReviewRecord {
  readonly id: string;
  readonly weekStart: string;
  readonly weekEnd: string;
  readonly status: ReviewStatus;
  readonly goalSnapshot: GoalSnapshot;
  readonly stats: ReviewStatsSnapshot;
  readonly timeReport: TimeReport;
  readonly wins: readonly string[];
  readonly errors: readonly ReviewError[];
  readonly solutions: readonly ReviewSolution[];
  readonly thresholdCheck: ThresholdCheck;
  readonly nextMainObstacleId: string | null;
  readonly sourceRefs: ReviewSourceRefs;
  readonly skipReason: string | null;
  readonly sentAt: string | null;
  readonly closedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ReviewPrepareInput {
  readonly weekStart?: string;
}

export interface ReviewUpdatePatch {
  readonly timeReport?: TimeReport;
  readonly wins?: readonly string[];
  readonly errors?: readonly ReviewErrorInput[];
  readonly solutions?: readonly ReviewSolution[];
  readonly thresholdJudgements?: readonly ThresholdJudgement[];
  readonly nextMainObstacleId?: string | null;
}

export interface ThresholdJudgement {
  readonly strategy_id: string;
  readonly status: 'valid' | 'invalid' | 'not_due';
  readonly note?: string;
}

export interface DueReview {
  readonly review: ReviewRecord;
  readonly overdue: boolean;
}

export interface ReviewStats {
  readonly reviews: {
    readonly total: number;
    readonly draft: number;
    readonly sent: number;
    readonly in_progress: number;
    readonly closed: number;
    readonly skipped: number;
    readonly closed_rate: number | null;
  };
  readonly mistakes: {
    readonly total: number;
    readonly open: number;
    readonly eliminated: number;
    readonly upgraded: number;
    readonly high_occurrence: number;
    readonly by_type: MistakeTypeCounts;
  };
}

export interface MistakeRecord {
  readonly id: string;
  readonly type: MistakeType;
  readonly description: string;
  readonly cause: string;
  readonly causeKey: string;
  readonly eliminationAction: string | null;
  readonly categoryLabel: string | null;
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly occurrenceCount: number;
  readonly status: MistakeStatus;
  readonly upgradedRuleRef: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AddMistakeInput {
  readonly type: MistakeType;
  readonly description: string;
  readonly cause: string;
  readonly eliminationAction?: string | null;
  readonly categoryLabel?: string | null;
}

export interface UpdateMistakePatch {
  readonly type?: MistakeType;
  readonly description?: string;
  readonly cause?: string;
  readonly eliminationAction?: string | null;
  readonly categoryLabel?: string | null;
  readonly status?: MistakeStatus;
  readonly upgradedRuleRef?: string | null;
}

export interface MistakeListOptions {
  readonly type?: MistakeType;
  readonly status?: MistakeStatus;
  readonly limit?: number;
}

export interface AddMistakeResult {
  readonly mistake: MistakeRecord;
  readonly deduplicated: boolean;
  readonly upgradeSuggested: boolean;
}

interface ReviewRow {
  readonly id: string;
  readonly week_start: string;
  readonly week_end: string;
  readonly status: ReviewStatus;
  readonly goal_snapshot_json: string | null;
  readonly stats_json: string | null;
  readonly time_report_json: string | null;
  readonly wins_json: string | null;
  readonly errors_json: string | null;
  readonly solutions_json: string | null;
  readonly threshold_check_json: string | null;
  readonly next_main_obstacle_id: string | null;
  readonly source_refs_json: string | null;
  readonly skip_reason: string | null;
  readonly sent_at: string | null;
  readonly closed_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface MistakeRow {
  readonly id: string;
  readonly type: MistakeType;
  readonly description: string;
  readonly cause: string;
  readonly cause_key: string;
  readonly elimination_action: string | null;
  readonly category_label: string | null;
  readonly first_seen: string;
  readonly last_seen: string;
  readonly occurrence_count: number;
  readonly status: MistakeStatus;
  readonly upgraded_rule_ref: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ReviewStoreOptions {
  readonly now?: () => number;
}

const EMPTY_TYPE_COUNTS = (): MistakeTypeCounts => ({
  careless: 0,
  others_wrong: 0,
  unknown: 0,
  others_right: 0,
});

/**
 * SQLite persistence for coach-review. The gateway is the only writer.
 * Prepare freezes cross-module snapshots; all six-step judgements are stored
 * as structured JSON so the close rules stay deterministic.
 */
export class SqliteReviewRepository {
  private readonly now: () => number;

  constructor(
    private readonly db: DatabaseSync,
    private readonly dispatch: SqliteDispatchRepository,
    options: ReviewStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  prepare(input: ReviewPrepareInput = {}): ReviewRecord {
    const weekStart = input.weekStart ?? defaultReviewWeekStart(this.now());
    if (!isValidDateKey(weekStart) || weekdayOf(parseDateKey(weekStart)) !== 6) {
      throw new ReviewValidationError('week_start must be a valid Saturday (YYYY-MM-DD)');
    }
    const weekEnd = reviewWeekEnd(weekStart);
    if (weekEnd >= localDateKey(this.now())) {
      throw new ReviewValidationError('week_start must refer to a completed week');
    }
    return this.transaction(() => {
      const existing = this.getByWeek(weekStart);
      if (existing !== null) {
        return existing;
      }
      const goalSnapshot = this.buildGoalSnapshot();
      const stats = this.buildStats(weekStart, weekEnd);
      const thresholdCheck = this.buildThresholdCheck(weekEnd);
      const sourceRefs = this.buildSourceRefs(weekStart, weekEnd);
      const nowIso = this.timestamp();
      const id = `review-${randomUUID()}`;
      this.db
        .prepare(
          `
            INSERT INTO reviews (
              id, week_start, week_end, status, goal_snapshot_json, stats_json,
              time_report_json, wins_json, errors_json, solutions_json,
              threshold_check_json, source_refs_json, created_at, updated_at
            ) VALUES (?, ?, ?, 'draft', ?, ?, ?, '[]', '[]', '[]', ?, ?, ?, ?)
          `,
        )
        .run(
          id,
          weekStart,
          weekEnd,
          JSON.stringify(goalSnapshot),
          JSON.stringify(stats),
          JSON.stringify({ source: 'unavailable' }),
          JSON.stringify(thresholdCheck),
          JSON.stringify(sourceRefs),
          nowIso,
          nowIso,
        );
      return this.requireReview(id);
    });
  }

  get(id: string): ReviewRecord | null {
    const row = this.db.prepare('SELECT * FROM reviews WHERE id = ?').get(id) as
      | ReviewRow
      | undefined;
    return row === undefined ? null : toReview(row);
  }

  getByWeek(weekStart: string): ReviewRecord | null {
    if (!isValidDateKey(weekStart) || weekdayOf(parseDateKey(weekStart)) !== 6) {
      throw new ReviewValidationError('week_start must be a valid Saturday (YYYY-MM-DD)');
    }
    const row = this.db.prepare('SELECT * FROM reviews WHERE week_start = ?').get(weekStart) as
      | ReviewRow
      | undefined;
    return row === undefined ? null : toReview(row);
  }

  send(id: string): ReviewRecord {
    return this.transaction(() => {
      const review = this.requireReview(id);
      if (review.status === 'closed' || review.status === 'skipped') {
        throw new ReviewStateError(`review ${id} is ${review.status}`);
      }
      if (review.sentAt !== null) {
        return review;
      }
      const nowIso = this.timestamp();
      if (review.status === 'draft') {
        this.db
          .prepare(`UPDATE reviews SET status = 'sent', sent_at = ?, updated_at = ? WHERE id = ?`)
          .run(nowIso, nowIso, id);
      } else {
        // A user can answer before the Saturday send; keep in_progress but
        // record that the review has now reached the user.
        this.db
          .prepare('UPDATE reviews SET sent_at = ?, updated_at = ? WHERE id = ?')
          .run(nowIso, nowIso, id);
      }
      return this.requireReview(id);
    });
  }

  update(id: string, patch: ReviewUpdatePatch): ReviewRecord {
    return this.transaction(() => {
      const review = this.requireReview(id);
      if (review.status === 'closed' || review.status === 'skipped') {
        throw new ReviewStateError(`review ${id} is ${review.status}`);
      }
      if (Object.keys(patch).length === 0) {
        throw new ReviewValidationError('review update needs at least one field');
      }

      const assignments: string[] = [];
      const params: Array<string | number | null> = [];
      if (patch.timeReport !== undefined) {
        const timeReport = normalizeTimeReport(patch.timeReport);
        assignments.push('time_report_json = ?');
        params.push(JSON.stringify(timeReport));
      }
      if (patch.wins !== undefined) {
        assignments.push('wins_json = ?');
        params.push(JSON.stringify(normalizeWins(patch.wins)));
      }
      if (patch.errors !== undefined) {
        assignments.push('errors_json = ?');
        params.push(JSON.stringify(normalizeErrors(patch.errors)));
      }
      if (patch.solutions !== undefined) {
        assignments.push('solutions_json = ?');
        params.push(JSON.stringify(normalizeSolutions(patch.solutions)));
      }
      if (patch.thresholdJudgements !== undefined) {
        const thresholdCheck = applyThresholdJudgements(
          review.thresholdCheck,
          patch.thresholdJudgements,
        );
        assignments.push('threshold_check_json = ?');
        params.push(JSON.stringify(thresholdCheck));
      }
      if (patch.nextMainObstacleId !== undefined) {
        if (patch.nextMainObstacleId !== null) {
          this.requireObstacle(patch.nextMainObstacleId);
        }
        assignments.push('next_main_obstacle_id = ?');
        params.push(patch.nextMainObstacleId);
      }

      const nextStatus =
        review.status === 'draft' || review.status === 'sent' ? 'in_progress' : review.status;
      assignments.push('status = ?');
      params.push(nextStatus);
      assignments.push('updated_at = ?');
      params.push(this.timestamp());
      params.push(id);
      this.db.prepare(`UPDATE reviews SET ${assignments.join(', ')} WHERE id = ?`).run(...params);
      return this.requireReview(id);
    });
  }

  close(id: string): ReviewRecord {
    return this.transaction(() => {
      const review = this.requireReview(id);
      if (review.status === 'closed' || review.status === 'skipped') {
        throw new ReviewStateError(`review ${id} is ${review.status}`);
      }
      if (review.nextMainObstacleId !== null) {
        this.requireObstacle(review.nextMainObstacleId);
      }
      assertCloseable(review);
      const nowIso = this.timestamp();
      this.db
        .prepare(`UPDATE reviews SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ?`)
        .run(nowIso, nowIso, id);
      return this.requireReview(id);
    });
  }

  skip(id: string, reason: string): ReviewRecord {
    const normalized = normalizeRequiredText(reason, 'reason', MAX_TEXT_CHARS);
    return this.transaction(() => {
      const review = this.requireReview(id);
      if (review.status === 'closed' || review.status === 'skipped') {
        throw new ReviewStateError(`review ${id} is ${review.status}`);
      }
      this.db
        .prepare(
          `UPDATE reviews SET status = 'skipped', skip_reason = ?, updated_at = ? WHERE id = ?`,
        )
        .run(normalized, this.timestamp(), id);
      return this.requireReview(id);
    });
  }

  due(date?: string): readonly DueReview[] {
    const day = date ?? localDateKey(this.now());
    if (!isValidDateKey(day)) {
      throw new ReviewValidationError('date must be YYYY-MM-DD');
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM reviews
         WHERE status IN ('draft', 'sent', 'in_progress')
         ORDER BY week_start DESC, id`,
      )
      .all() as unknown as ReviewRow[];
    return rows.map((row) => {
      const review = toReview(row);
      // Saturday and Sunday are still on time; the review becomes overdue on Monday.
      return { review, overdue: addDays(review.weekEnd, 2) < day };
    });
  }

  stats(from: string, to: string): ReviewStats {
    if (!isValidDateKey(from) || !isValidDateKey(to)) {
      throw new ReviewValidationError('from/to must be YYYY-MM-DD');
    }
    if (from > to) {
      throw new ReviewValidationError('from must not be after to');
    }
    const rows = this.db
      .prepare('SELECT status FROM reviews WHERE week_start >= ? AND week_start <= ?')
      .all(from, to) as unknown as Array<{ status: ReviewStatus }>;
    const counts: Record<ReviewStatus, number> = {
      draft: 0,
      sent: 0,
      in_progress: 0,
      closed: 0,
      skipped: 0,
    };
    for (const row of rows) {
      if (row.status in counts) {
        counts[row.status] += 1;
      }
    }
    const total = rows.length;
    return {
      reviews: {
        total,
        draft: counts.draft,
        sent: counts.sent,
        in_progress: counts.in_progress,
        closed: counts.closed,
        skipped: counts.skipped,
        closed_rate: total === 0 ? null : round3(counts.closed / total),
      },
      mistakes: this.mistakeStats(),
    };
  }

  addMistake(input: AddMistakeInput): AddMistakeResult {
    if (!isMistakeType(input.type)) {
      throw new ReviewValidationError('invalid mistake type');
    }
    const description = normalizeRequiredText(input.description, 'description', MAX_TEXT_CHARS);
    const cause = normalizeCause(input.cause);
    const causeKey = cause.toLowerCase();
    const eliminationAction = normalizeOptionalText(
      input.eliminationAction,
      'elimination_action',
      MAX_TEXT_CHARS,
    );
    const categoryLabel = normalizeOptionalText(
      input.categoryLabel,
      'category_label',
      MAX_LABEL_CHARS,
    );
    return this.transaction(() => {
      const nowIso = this.timestamp();
      const existing = this.db
        .prepare(
          `SELECT * FROM mistakes
           WHERE cause_key = ? AND status = 'open'
           ORDER BY last_seen DESC, id LIMIT 1`,
        )
        .get(causeKey) as MistakeRow | undefined;
      if (existing !== undefined) {
        this.db
          .prepare(
            `UPDATE mistakes SET
               occurrence_count = occurrence_count + 1,
               last_seen = ?,
               updated_at = ?,
               elimination_action = COALESCE(elimination_action, ?),
               category_label = COALESCE(category_label, ?)
             WHERE id = ?`,
          )
          .run(nowIso, nowIso, eliminationAction, categoryLabel, existing.id);
        const mistake = this.requireMistake(existing.id);
        return {
          mistake,
          deduplicated: true,
          upgradeSuggested: mistake.occurrenceCount >= 3,
        };
      }
      const id = `mistake-${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO mistakes (
             id, type, description, cause, cause_key, elimination_action, category_label,
             first_seen, last_seen, occurrence_count, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'open', ?, ?)`,
        )
        .run(
          id,
          input.type,
          description,
          cause,
          causeKey,
          eliminationAction,
          categoryLabel,
          nowIso,
          nowIso,
          nowIso,
          nowIso,
        );
      return {
        mistake: this.requireMistake(id),
        deduplicated: false,
        upgradeSuggested: false,
      };
    });
  }

  updateMistake(id: string, patch: UpdateMistakePatch): MistakeRecord {
    return this.transaction(() => {
      const mistake = this.requireMistake(id);
      if (Object.keys(patch).length === 0) {
        throw new ReviewValidationError('mistake update needs at least one field');
      }
      if (patch.type !== undefined && !isMistakeType(patch.type)) {
        throw new ReviewValidationError('invalid mistake type');
      }
      if (patch.status !== undefined && !isMistakeStatus(patch.status)) {
        throw new ReviewValidationError('invalid mistake status');
      }
      const nextCause = patch.cause === undefined ? undefined : normalizeCause(patch.cause);
      const nextCauseKey = nextCause?.toLowerCase();
      const nextEliminationAction =
        patch.eliminationAction === undefined
          ? undefined
          : normalizeOptionalText(patch.eliminationAction, 'elimination_action', MAX_TEXT_CHARS);
      const nextRuleRef =
        patch.upgradedRuleRef === undefined
          ? undefined
          : normalizeOptionalText(patch.upgradedRuleRef, 'upgraded_rule_ref', MAX_TEXT_CHARS);

      // Validate the record as it will exist after the patch. Clearing an
      // action/ref or reopening an eliminated row must not leave a state that
      // a fresh insert would reject.
      const effectiveStatus = patch.status ?? mistake.status;
      const effectiveEliminationAction =
        nextEliminationAction === undefined ? mistake.eliminationAction : nextEliminationAction;
      const effectiveRuleRef = nextRuleRef === undefined ? mistake.upgradedRuleRef : nextRuleRef;
      if (
        effectiveStatus === 'eliminated' &&
        (effectiveEliminationAction === null || effectiveEliminationAction.length === 0)
      ) {
        throw new ReviewValidationError('eliminated mistakes need an elimination_action');
      }
      if (
        effectiveStatus === 'upgraded' &&
        (effectiveRuleRef === null || effectiveRuleRef.length === 0)
      ) {
        throw new ReviewValidationError('upgraded mistakes need an upgraded_rule_ref');
      }
      if (
        effectiveStatus === 'open' &&
        (patch.status !== undefined || nextCauseKey !== undefined)
      ) {
        const effectiveCauseKey = nextCauseKey ?? mistake.causeKey;
        const clash = this.db
          .prepare(
            `SELECT id FROM mistakes
             WHERE cause_key = ? AND status = 'open' AND id <> ? LIMIT 1`,
          )
          .get(effectiveCauseKey, id) as { id?: string } | undefined;
        if (clash !== undefined) {
          throw new ReviewValidationError('another open mistake already uses this cause');
        }
      }

      const assignments: string[] = [];
      const params: Array<string | number | null> = [];
      if (patch.type !== undefined) {
        assignments.push('type = ?');
        params.push(patch.type);
      }
      if (patch.description !== undefined) {
        assignments.push('description = ?');
        params.push(normalizeRequiredText(patch.description, 'description', MAX_TEXT_CHARS));
      }
      if (nextCause !== undefined && nextCauseKey !== undefined) {
        assignments.push('cause = ?', 'cause_key = ?');
        params.push(nextCause, nextCauseKey);
      }
      if (nextEliminationAction !== undefined) {
        assignments.push('elimination_action = ?');
        params.push(nextEliminationAction);
      }
      if (patch.categoryLabel !== undefined) {
        assignments.push('category_label = ?');
        params.push(normalizeOptionalText(patch.categoryLabel, 'category_label', MAX_LABEL_CHARS));
      }
      if (patch.status !== undefined) {
        assignments.push('status = ?');
        params.push(patch.status);
      }
      if (nextRuleRef !== undefined) {
        assignments.push('upgraded_rule_ref = ?');
        params.push(nextRuleRef);
      }
      assignments.push('updated_at = ?');
      params.push(this.timestamp());
      params.push(id);
      this.db.prepare(`UPDATE mistakes SET ${assignments.join(', ')} WHERE id = ?`).run(...params);
      return this.requireMistake(id);
    });
  }

  listMistakes(options: MistakeListOptions = {}): readonly MistakeRecord[] {
    const type = options.type;
    if (type !== undefined && !isMistakeType(type)) {
      throw new ReviewValidationError('invalid mistake type');
    }
    const status = options.status;
    if (status !== undefined && !isMistakeStatus(status)) {
      throw new ReviewValidationError('invalid mistake status');
    }
    const limit = options.limit ?? DEFAULT_MISTAKES_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MISTAKES_LIMIT) {
      throw new ReviewValidationError(`limit must be 1..${MAX_MISTAKES_LIMIT}`);
    }
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (type !== undefined) {
      conditions.push('type = ?');
      params.push(type);
    }
    if (status !== undefined) {
      conditions.push('status = ?');
      params.push(status);
    }
    const where = conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`;
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM mistakes ${where}
         ORDER BY last_seen DESC, id LIMIT ?`,
      )
      .all(...params) as unknown as MistakeRow[];
    return rows.map(toMistake);
  }

  private requireReview(id: string): ReviewRecord {
    const review = this.get(id);
    if (review === null) {
      throw new ReviewNotFoundError(`review not found: ${id}`);
    }
    return review;
  }

  private requireMistake(id: string): MistakeRecord {
    const row = this.db.prepare('SELECT * FROM mistakes WHERE id = ?').get(id) as
      | MistakeRow
      | undefined;
    if (row === undefined) {
      throw new ReviewNotFoundError(`mistake not found: ${id}`);
    }
    return toMistake(row);
  }

  private requireObstacle(id: string): void {
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new ReviewValidationError('next_main_obstacle_id must be a non-empty string or null');
    }
    const row = this.db.prepare('SELECT id FROM obstacles WHERE id = ?').get(id) as
      | { id?: string }
      | undefined;
    if (row === undefined) {
      throw new ReviewValidationError(`unknown obstacle: ${id}`);
    }
  }

  private buildGoalSnapshot(): GoalSnapshot {
    const goals = this.db
      .prepare(
        `SELECT id, title, deadline, target_metric, verifiable_action
         FROM goals WHERE status = 'active'
         ORDER BY deadline, id`,
      )
      .all() as unknown as Array<{
      id: string;
      title: string;
      deadline: string;
      target_metric: string;
      verifiable_action: string;
    }>;
    const entries = goals.map((goal): GoalSnapshotEntry => {
      const main = this.db
        .prepare(
          `SELECT id, description, status FROM obstacles
           WHERE goal_id = ? AND is_main = 1
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(goal.id) as { id: string; description: string; status: string } | undefined;
      const strategies = this.db
        .prepare(
          `SELECT id, description, dose, start_date, review_date, status
           FROM strategies WHERE goal_id = ? AND status = 'active'
           ORDER BY (start_date IS NULL), start_date, id`,
        )
        .all(goal.id) as unknown as GoalStrategySnapshot[];
      return {
        id: goal.id,
        title: goal.title,
        deadline: goal.deadline,
        target_metric: goal.target_metric,
        verifiable_action: goal.verifiable_action,
        main_obstacle: main ?? null,
        strategies: strategies.map((strategy) => ({
          id: strategy.id,
          description: strategy.description,
          dose: strategy.dose,
          start_date: strategy.start_date,
          review_date: strategy.review_date,
          status: strategy.status,
        })),
      };
    });
    return { goals: entries };
  }

  private buildStats(weekStart: string, weekEnd: string): ReviewStatsSnapshot {
    const dispatch = this.dispatch.stats(weekStart, weekEnd);
    return {
      dispatch: mapDispatchStats(dispatch),
      mastery: this.masteryStats(weekStart, weekEnd),
      mistakes: this.mistakeSnapshotStats(),
    };
  }

  private masteryStats(weekStart: string, weekEnd: string): ReviewStatsSnapshot['mastery'] {
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS count FROM breakpoints GROUP BY status')
      .all() as unknown as Array<{ status: string; count: number }>;
    const breakpoints = { learning: 0, mastered: 0, regressed: 0, contested: 0 };
    for (const row of rows) {
      if (row.status in breakpoints) {
        breakpoints[row.status as keyof typeof breakpoints] = row.count;
      }
    }
    const due = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM breakpoints
         WHERE next_check_at IS NOT NULL AND substr(next_check_at, 1, 10) <= ?`,
      )
      .get(weekEnd) as { count: number };
    const evidence = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM mastery_evidence
         WHERE substr(checked_at, 1, 10) >= ? AND substr(checked_at, 1, 10) <= ?`,
      )
      .get(weekStart, weekEnd) as { count: number };
    return {
      breakpoints,
      due_count: Number(due.count),
      evidence_count: Number(evidence.count),
    };
  }

  private mistakeSnapshotStats(): ReviewStatsSnapshot['mistakes'] {
    const rows = this.db
      .prepare('SELECT type, status, occurrence_count FROM mistakes')
      .all() as unknown as Array<{
      type: MistakeType;
      status: MistakeStatus;
      occurrence_count: number;
    }>;
    const byType = EMPTY_TYPE_COUNTS();
    let open = 0;
    let highOccurrence = 0;
    for (const row of rows) {
      if (row.status !== 'open') {
        continue;
      }
      open += 1;
      if (isMistakeType(row.type)) {
        byType[row.type] += 1;
      }
      if (row.occurrence_count >= 3) {
        highOccurrence += 1;
      }
    }
    return { open, high_occurrence: highOccurrence, by_type: byType };
  }

  private mistakeStats(): ReviewStats['mistakes'] {
    const rows = this.db
      .prepare('SELECT type, status, occurrence_count FROM mistakes')
      .all() as unknown as Array<{
      type: MistakeType;
      status: MistakeStatus;
      occurrence_count: number;
    }>;
    const byType = EMPTY_TYPE_COUNTS();
    const counts = { open: 0, eliminated: 0, upgraded: 0 };
    let highOccurrence = 0;
    for (const row of rows) {
      if (row.status in counts) {
        counts[row.status as keyof typeof counts] += 1;
      }
      if (row.status === 'open') {
        if (isMistakeType(row.type)) {
          byType[row.type] += 1;
        }
        if (row.occurrence_count >= 3) {
          highOccurrence += 1;
        }
      }
    }
    return {
      total: rows.length,
      open: counts.open,
      eliminated: counts.eliminated,
      upgraded: counts.upgraded,
      high_occurrence: highOccurrence,
      by_type: byType,
    };
  }

  private buildThresholdCheck(weekEnd: string): ThresholdCheck {
    const rows = this.db
      .prepare(
        `SELECT id, goal_id, description, start_date
         FROM strategies WHERE status = 'active'
         ORDER BY (start_date IS NULL), start_date, id`,
      )
      .all() as unknown as Array<{
      id: string;
      goal_id: string;
      description: string;
      start_date: string | null;
    }>;
    const checks = rows.map((row): ThresholdCheckEntry => {
      const days = row.start_date === null ? null : daysBetween(row.start_date, weekEnd);
      if (days === null) {
        return {
          strategy_id: row.id,
          goal_id: row.goal_id,
          description: row.description,
          start_date: null,
          days_since_start: null,
          status: 'not_due',
          reason: 'no_start_date',
        };
      }
      if (days < 7) {
        return {
          strategy_id: row.id,
          goal_id: row.goal_id,
          description: row.description,
          start_date: row.start_date,
          days_since_start: days,
          status: 'not_due',
          reason: 'days_lt_7',
        };
      }
      return {
        strategy_id: row.id,
        goal_id: row.goal_id,
        description: row.description,
        start_date: row.start_date,
        days_since_start: days,
        status: 'due',
      };
    });
    return { checks };
  }

  private buildSourceRefs(weekStart: string, weekEnd: string): ReviewSourceRefs {
    const plans = this.db
      .prepare(
        `SELECT id FROM dispatch_plans
         WHERE plan_date >= ? AND plan_date <= ?
         ORDER BY plan_date, id`,
      )
      .all(weekStart, weekEnd) as unknown as Array<{ id: string }>;
    const breakpoints = this.db
      .prepare(
        `SELECT DISTINCT breakpoint_id FROM mastery_evidence
         WHERE substr(checked_at, 1, 10) >= ? AND substr(checked_at, 1, 10) <= ?
         ORDER BY breakpoint_id`,
      )
      .all(weekStart, weekEnd) as unknown as Array<{ breakpoint_id: string }>;
    return {
      plan_ids: plans.map((row) => row.id),
      breakpoint_ids: breakpoints.map((row) => row.breakpoint_id),
    };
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

/**
 * The review sent on Saturday covers the week that ended on the Friday before
 * it, so the default is the most recent Saturday of `today - 7 days`.
 */
export function defaultReviewWeekStart(now: number): string {
  return mostRecentSaturday(addDays(localDateKey(now), -7));
}

export function reviewWeekEnd(weekStart: string): string {
  return addDays(weekStart, 6);
}

export function mostRecentSaturday(dateKey: string): string {
  const date = parseDateKey(dateKey);
  const sinceSaturday = (date.getDay() + 1) % 7;
  return addDays(dateKey, -sinceSaturday);
}

export function addDays(dateKey: string, days: number): string {
  const date = parseDateKey(dateKey);
  const shifted = new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
  return formatDateKey(shifted);
}

export function isValidDateKey(value: string): boolean {
  if (!DATE_PATTERN.test(value)) {
    return false;
  }
  const date = parseDateKey(value);
  return formatDateKey(date) === value;
}

function parseDateKey(value: string): Date {
  const [year, month, day] = value.split('-').map(Number);
  if (year === undefined || month === undefined || day === undefined) {
    return new Date(Number.NaN);
  }
  return new Date(year, month - 1, day);
}

function formatDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function daysBetween(from: string, to: string): number {
  const start = parseDateKey(from);
  const end = parseDateKey(to);
  const startUtc = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
  const endUtc = Date.UTC(end.getFullYear(), end.getMonth(), end.getDate());
  return Math.round((endUtc - startUtc) / DAY_MS);
}

function normalizeTimeReport(value: TimeReport): TimeReport {
  if (!isRecord(value)) {
    throw new ReviewValidationError('time_report must be an object');
  }
  if (value.source === 'unavailable') {
    return { source: 'unavailable' };
  }
  if (value.source !== 'self_report') {
    throw new ReviewValidationError('time_report.source must be self_report or unavailable');
  }
  const investment = readHours(value.investment_hours);
  const necessary = readHours(value.necessary_hours);
  const unnecessary = readHours(value.unnecessary_hours);
  const waste = readHours(value.waste_hours);
  let days90: number | undefined;
  if (value.investment_days_90plus !== undefined) {
    if (
      typeof value.investment_days_90plus !== 'number' ||
      !Number.isInteger(value.investment_days_90plus) ||
      value.investment_days_90plus < 0 ||
      value.investment_days_90plus > 7
    ) {
      throw new ReviewValidationError('investment_days_90plus must be 0..7');
    }
    days90 = value.investment_days_90plus;
  }
  return {
    source: 'self_report',
    investment_hours: investment,
    necessary_hours: necessary,
    unnecessary_hours: unnecessary,
    waste_hours: waste,
    ...(days90 === undefined ? {} : { investment_days_90plus: days90 }),
  };
}

function readHours(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_WEEKLY_HOURS
  ) {
    throw new ReviewValidationError(`time_report hours must be 0..${MAX_WEEKLY_HOURS}`);
  }
  return value;
}

function normalizeWins(value: readonly string[]): readonly string[] {
  if (!Array.isArray(value)) {
    throw new ReviewValidationError('wins must be an array');
  }
  if (value.length > MAX_WINS) {
    throw new ReviewValidationError(`wins must contain at most ${MAX_WINS} entries`);
  }
  return value.map((entry, index) =>
    normalizeRequiredText(entry, `wins[${index}]`, MAX_TEXT_CHARS),
  );
}

function normalizeErrors(value: readonly ReviewErrorInput[]): readonly ReviewError[] {
  if (!Array.isArray(value)) {
    throw new ReviewValidationError('errors must be an array');
  }
  if (value.length > MAX_ERRORS) {
    throw new ReviewValidationError(`errors must contain at most ${MAX_ERRORS} entries`);
  }
  return value.map((entry, index) => normalizeError(entry, index));
}

function normalizeError(value: ReviewErrorInput, index: number): ReviewError {
  if (!isRecord(value)) {
    throw new ReviewValidationError(`errors[${index}] must be an object`);
  }
  const description = normalizeRequiredText(
    value.description,
    `errors[${index}].description`,
    MAX_TEXT_CHARS,
  );
  if (!isRecord(value.attribution)) {
    throw new ReviewValidationError(`errors[${index}].attribution must be an object`);
  }
  const attribution = value.attribution;
  const specific = attribution.specific;
  const temporary = attribution.temporary;
  const changeable = attribution.changeable;
  if (
    typeof specific !== 'boolean' ||
    typeof temporary !== 'boolean' ||
    typeof changeable !== 'boolean'
  ) {
    throw new ReviewValidationError(
      `errors[${index}].attribution needs boolean specific/temporary/changeable`,
    );
  }
  const cause = value.procrastination_cause;
  if (cause !== undefined && cause !== null && !isProcrastinationCause(cause)) {
    throw new ReviewValidationError(`errors[${index}].procrastination_cause is invalid`);
  }
  const nextAction = normalizeOptionalText(
    value.next_action,
    `errors[${index}].next_action`,
    MAX_TEXT_CHARS,
  );
  const route = value.route_to_diagnose;
  if (route !== undefined && typeof route !== 'boolean') {
    throw new ReviewValidationError(`errors[${index}].route_to_diagnose must be boolean`);
  }
  return {
    description,
    attribution: { specific, temporary, changeable },
    procrastination_cause: cause ?? null,
    next_action: nextAction,
    route_to_diagnose: route ?? false,
  };
}

function normalizeSolutions(value: readonly ReviewSolution[]): readonly ReviewSolution[] {
  if (!Array.isArray(value)) {
    throw new ReviewValidationError('solutions must be an array');
  }
  if (value.length > MAX_SOLUTIONS) {
    throw new ReviewValidationError(`solutions must contain at most ${MAX_SOLUTIONS} entries`);
  }
  return value.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new ReviewValidationError(`solutions[${index}] must be an object`);
    }
    const description = normalizeRequiredText(
      entry.description,
      `solutions[${index}].description`,
      MAX_TEXT_CHARS,
    );
    if (!isSolutionKind(entry.kind)) {
      throw new ReviewValidationError(`solutions[${index}].kind is invalid`);
    }
    if (!isSolutionStatus(entry.status)) {
      throw new ReviewValidationError(`solutions[${index}].status is invalid`);
    }
    return { description, kind: entry.kind, status: entry.status };
  });
}

function applyThresholdJudgements(
  check: ThresholdCheck,
  judgements: readonly ThresholdJudgement[],
): ThresholdCheck {
  if (!Array.isArray(judgements)) {
    throw new ReviewValidationError('threshold_judgements must be an array');
  }
  const checks = check.checks.map((entry) => ({ ...entry }));
  for (const judgement of judgements) {
    if (!isRecord(judgement)) {
      throw new ReviewValidationError('threshold judgement must be an object');
    }
    const strategyId = judgement.strategy_id;
    if (typeof strategyId !== 'string' || strategyId.length === 0) {
      throw new ReviewValidationError('threshold judgement needs strategy_id');
    }
    const entry = checks.find((candidate) => candidate.strategy_id === strategyId);
    if (entry === undefined) {
      throw new ReviewValidationError(`unknown strategy in threshold judgement: ${strategyId}`);
    }
    if (entry.days_since_start === null || entry.days_since_start < 7) {
      throw new ReviewValidationError(
        `strategy ${strategyId} is not due for a threshold judgement`,
      );
    }
    const status = judgement.status;
    if (status !== 'valid' && status !== 'invalid' && status !== 'not_due') {
      throw new ReviewValidationError(`invalid threshold status for ${strategyId}`);
    }
    const note = normalizeOptionalText(judgement.note, 'threshold note', MAX_TEXT_CHARS);
    entry.status = status;
    if (status === 'not_due') {
      entry.reason = 'dose_incomplete';
    } else {
      delete entry.reason;
    }
    if (note !== null) {
      entry.note = note;
    } else {
      delete entry.note;
    }
  }
  return { checks };
}

function assertCloseable(review: ReviewRecord): void {
  for (const [index, error] of review.errors.entries()) {
    if (
      !error.attribution.specific ||
      !error.attribution.temporary ||
      !error.attribution.changeable
    ) {
      throw new ReviewValidationError(
        `errors[${index}] fails the three checks (specific/temporary/changeable)`,
      );
    }
    if (error.procrastination_cause === null) {
      throw new ReviewValidationError(`errors[${index}] needs a procrastination cause`);
    }
    if (error.next_action === null) {
      throw new ReviewValidationError(`errors[${index}] needs a next_action`);
    }
  }
  if (review.solutions.some((solution) => solution.status === 'proposed')) {
    throw new ReviewValidationError('solutions must not stay proposed at close');
  }
  const confirmedBehavior = review.solutions.filter(
    (solution) =>
      (solution.kind === 'strategy_change' || solution.kind === 'obstacle_change') &&
      solution.status === 'confirmed',
  );
  if (confirmedBehavior.length > 1) {
    throw new ReviewValidationError('at most one confirmed behavior change is allowed per week');
  }
  const pending = review.thresholdCheck.checks.find((check) => check.status === 'due');
  if (pending !== undefined) {
    throw new ReviewValidationError(
      `threshold check for strategy ${pending.strategy_id} is still due`,
    );
  }
}

function toReview(row: ReviewRow): ReviewRecord {
  return {
    id: row.id,
    weekStart: row.week_start,
    weekEnd: row.week_end,
    status: row.status,
    goalSnapshot: parseJson<GoalSnapshot>(row.goal_snapshot_json, { goals: [] }),
    stats: parseJson<ReviewStatsSnapshot>(row.stats_json, emptyStats()),
    timeReport: parseJson<TimeReport>(row.time_report_json, { source: 'unavailable' }),
    wins: parseJson<readonly string[]>(row.wins_json, []),
    errors: parseJson<readonly ReviewError[]>(row.errors_json, []),
    solutions: parseJson<readonly ReviewSolution[]>(row.solutions_json, []),
    thresholdCheck: parseJson<ThresholdCheck>(row.threshold_check_json, { checks: [] }),
    nextMainObstacleId: row.next_main_obstacle_id,
    sourceRefs: parseJson<ReviewSourceRefs>(row.source_refs_json, {
      plan_ids: [],
      breakpoint_ids: [],
    }),
    skipReason: row.skip_reason,
    sentAt: row.sent_at,
    closedAt: row.closed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toMistake(row: MistakeRow): MistakeRecord {
  return {
    id: row.id,
    type: row.type,
    description: row.description,
    cause: row.cause,
    causeKey: row.cause_key,
    eliminationAction: row.elimination_action,
    categoryLabel: row.category_label,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
    occurrenceCount: row.occurrence_count,
    status: row.status,
    upgradedRuleRef: row.upgraded_rule_ref,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function emptyStats(): ReviewStatsSnapshot {
  return {
    dispatch: {
      plans: 0,
      items: { done: 0, partial: 0, missed: 0 },
      estimate_total: 0,
      actual_total: 0,
      obstacle_hits: { yes: 0, partial: 0, no: 0 },
      obstacle_hit_rate: null,
      most_important: { total: 0, done: 0 },
    },
    mastery: {
      breakpoints: { learning: 0, mastered: 0, regressed: 0, contested: 0 },
      due_count: 0,
      evidence_count: 0,
    },
    mistakes: { open: 0, high_occurrence: 0, by_type: EMPTY_TYPE_COUNTS() },
  };
}

function mapDispatchStats(stats: DispatchStats): ReviewStatsSnapshot['dispatch'] {
  return {
    plans: stats.plans,
    items: stats.items,
    estimate_total: stats.estimateTotal,
    actual_total: stats.actualTotal,
    obstacle_hits: stats.obstacleHits,
    obstacle_hit_rate: stats.obstacleHitRate,
    most_important: stats.mostImportant,
  };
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

function normalizeRequiredText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') {
    throw new ReviewValidationError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) {
    throw new ReviewValidationError(`${field} must be 1..${max} chars`);
  }
  return trimmed;
}

function normalizeOptionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return normalizeRequiredText(value, field, max);
}

function normalizeCause(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ReviewValidationError('cause must be a string');
  }
  const normalized = value.trim().replace(/\s+/g, ' ');
  if (normalized.length === 0 || normalized.length > MAX_TEXT_CHARS) {
    throw new ReviewValidationError(`cause must be 1..${MAX_TEXT_CHARS} chars`);
  }
  return normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMistakeType(value: unknown): value is MistakeType {
  return typeof value === 'string' && (MISTAKE_TYPES as readonly string[]).includes(value);
}

function isMistakeStatus(value: unknown): value is MistakeStatus {
  return typeof value === 'string' && (MISTAKE_STATUSES as readonly string[]).includes(value);
}

function isProcrastinationCause(value: unknown): value is ProcrastinationCause {
  return typeof value === 'string' && (PROCRASTINATION_CAUSES as readonly string[]).includes(value);
}

function isSolutionKind(value: unknown): value is SolutionKind {
  return typeof value === 'string' && (SOLUTION_KINDS as readonly string[]).includes(value);
}

function isSolutionStatus(value: unknown): value is SolutionStatus {
  return typeof value === 'string' && (SOLUTION_STATUSES as readonly string[]).includes(value);
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}
