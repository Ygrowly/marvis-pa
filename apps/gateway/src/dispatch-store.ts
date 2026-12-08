import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { localDateKey } from './proactive-timing.js';

const MAX_DESCRIPTION_CHARS = 500;
const MAX_TEXT_CHARS = 500;
const MAX_ID_CHARS = 200;
const MAX_ESTIMATE_MINUTES = 1_440;
const MAX_PLAN_ITEMS = 3;
const MAX_WORK_ITEMS = 2;
const MAX_LIFE_ITEMS = 1;
const MAX_INTEREST_ITEMS = 1;
const DEFAULT_CAPACITY_MINUTES = { low: 60, normal: 120, high: 180 } as const;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const AUTO_MOST_IMPORTANT_REASON = '无目标线条目，按优先级选出的要事';

export const DISPATCH_CATEGORIES = ['work', 'life', 'project', 'learning', 'other'] as const;
export type DispatchCategory = (typeof DISPATCH_CATEGORIES)[number];

export const PLAN_STATUSES = ['draft', 'confirmed', 'closed'] as const;
export type DispatchPlanStatus = (typeof PLAN_STATUSES)[number];

export const ITEM_STATUSES = ['pool', 'pending', 'done', 'partial', 'missed', 'dropped'] as const;
export type DispatchItemStatus = (typeof ITEM_STATUSES)[number];

export const CAPACITIES = ['low', 'normal', 'high'] as const;
export type DispatchCapacity = (typeof CAPACITIES)[number];

export const OBSTACLE_HITS = ['yes', 'partial', 'no'] as const;
export type ObstacleHit = (typeof OBSTACLE_HITS)[number];

export class DispatchNotFoundError extends Error {}
export class DispatchValidationError extends Error {}
export class DispatchStateError extends Error {}

export interface DispatchPlanRecord {
  readonly id: string;
  readonly planDate: string;
  readonly mainObstacleId: string | null;
  readonly capacity: DispatchCapacity;
  readonly capacityMinutes: number | null;
  readonly status: DispatchPlanStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
}

export interface DispatchItemRecord {
  readonly id: string;
  readonly planId: string | null;
  readonly description: string;
  readonly category: DispatchCategory;
  readonly goalId: string | null;
  readonly strategyId: string | null;
  readonly breakpointId: string | null;
  readonly issueId: string | null;
  readonly isMostImportant: boolean;
  readonly mostImportantReason: string | null;
  readonly estimatedMinutes: number | null;
  readonly prewrittenObstacle: string | null;
  readonly status: DispatchItemStatus;
  readonly actualMinutes: number | null;
  readonly obstacleHit: ObstacleHit | null;
  readonly carryoverCount: number;
  readonly carryoverOf: string | null;
  readonly source: string | null;
  readonly note: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DispatchPlanDetail {
  readonly plan: DispatchPlanRecord;
  readonly items: DispatchItemRecord[];
}

export interface AddDispatchItemInput {
  readonly description: string;
  readonly category?: DispatchCategory;
  readonly goalId?: string | null;
  readonly strategyId?: string | null;
  readonly breakpointId?: string | null;
  readonly issueId?: string | null;
  readonly estimatedMinutes?: number | null;
  readonly prewrittenObstacle?: string | null;
  readonly source?: string | null;
  readonly note?: string | null;
}

export interface UpdateDispatchItemPatch {
  readonly description?: string;
  readonly category?: DispatchCategory;
  readonly goalId?: string | null;
  readonly strategyId?: string | null;
  readonly breakpointId?: string | null;
  readonly issueId?: string | null;
  readonly estimatedMinutes?: number | null;
  readonly prewrittenObstacle?: string | null;
  readonly note?: string | null;
}

export interface DispatchListOptions {
  readonly status?: DispatchItemStatus;
  readonly planId?: string;
  readonly limit?: number;
}

export interface GeneratePlanInput {
  /** Local `YYYY-MM-DD`; defaults to the injected clock's local day. */
  readonly date?: string;
  readonly capacity?: DispatchCapacity;
  readonly capacityMinutes?: number | null;
}

export interface UpdatePlanPatch {
  readonly capacity?: DispatchCapacity;
  readonly capacityMinutes?: number | null;
}

export interface DispatchAssessment {
  readonly itemId: string;
  readonly status: 'done' | 'partial' | 'missed';
  readonly actualMinutes: number;
  readonly obstacleHit: ObstacleHit;
}

export interface ClosePlanInput {
  readonly planId: string;
  readonly items: readonly DispatchAssessment[];
}

export interface DispatchStats {
  readonly plans: number;
  readonly items: { readonly done: number; readonly partial: number; readonly missed: number };
  readonly estimateTotal: number;
  readonly actualTotal: number;
  readonly obstacleHits: {
    readonly yes: number;
    readonly partial: number;
    readonly no: number;
  };
  readonly obstacleHitRate: number | null;
  readonly mostImportant: { readonly total: number; readonly done: number };
}

export interface DispatchStoreOptions {
  readonly now?: () => number;
}

interface PlanRow {
  readonly id: string;
  readonly plan_date: string;
  readonly main_obstacle_id: string | null;
  readonly capacity: string;
  readonly capacity_minutes: number | null;
  readonly status: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly closed_at: string | null;
}

interface ItemRow {
  readonly id: string;
  readonly plan_id: string | null;
  readonly description: string;
  readonly category: string;
  readonly goal_id: string | null;
  readonly strategy_id: string | null;
  readonly breakpoint_id: string | null;
  readonly issue_id: string | null;
  readonly is_most_important: number;
  readonly most_important_reason: string | null;
  readonly estimated_minutes: number | null;
  readonly prewritten_obstacle: string | null;
  readonly status: string;
  readonly actual_minutes: number | null;
  readonly obstacle_hit: string | null;
  readonly carryover_count: number;
  readonly carryover_of: string | null;
  readonly source: string | null;
  readonly note: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface StatsRow {
  readonly plan_date: string;
  readonly status: string | null;
  readonly estimated_minutes: number | null;
  readonly actual_minutes: number | null;
  readonly obstacle_hit: string | null;
  readonly is_most_important: number | null;
}

/**
 * SQLite persistence for coach-dispatch. The gateway is the only writer.
 * Plan generation is deterministic in M3-1: structured pool items are ranked by
 * their link to the current main obstacle, then by category.
 */
export class SqliteDispatchRepository {
  private readonly now: () => number;

  constructor(
    private readonly db: DatabaseSync,
    options: DispatchStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  addItem(input: AddDispatchItemInput): DispatchItemRecord {
    const description = normalizeText(
      input.description,
      'description',
      MAX_DESCRIPTION_CHARS,
      true,
    );
    if (description === null) {
      throw new DispatchValidationError('description must be 1..500 chars');
    }
    const category = input.category ?? 'other';
    if (!isCategory(category)) {
      throw new DispatchValidationError(`invalid category: ${String(category)}`);
    }
    const nowIso = this.timestamp();
    const id = `item-${randomUUID()}`;
    this.db
      .prepare(
        `
          INSERT INTO dispatch_items
            (id, plan_id, description, category, goal_id, strategy_id, breakpoint_id,
             issue_id, estimated_minutes, prewritten_obstacle, status, source, note,
             created_at, updated_at)
          VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'pool', ?, ?, ?, ?)
        `,
      )
      .run(
        id,
        description,
        category,
        normalizeId(input.goalId, 'goal_id'),
        normalizeId(input.strategyId, 'strategy_id'),
        normalizeId(input.breakpointId, 'breakpoint_id'),
        normalizeId(input.issueId, 'issue_id'),
        normalizeEstimate(input.estimatedMinutes),
        normalizeText(input.prewrittenObstacle, 'prewritten_obstacle', MAX_TEXT_CHARS, false),
        normalizeText(input.source, 'source', MAX_TEXT_CHARS, false),
        normalizeText(input.note, 'note', MAX_TEXT_CHARS, false),
        nowIso,
        nowIso,
      );
    return this.getItem(id);
  }

  getItem(id: string): DispatchItemRecord {
    const row = this.db.prepare('SELECT * FROM dispatch_items WHERE id = ?').get(id) as
      | ItemRow
      | undefined;
    if (row === undefined) {
      throw new DispatchNotFoundError(`dispatch item not found: ${id}`);
    }
    return toItem(row);
  }

  listItems(options: DispatchListOptions = {}): DispatchItemRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options.status !== undefined) {
      if (!isItemStatus(options.status)) {
        throw new DispatchValidationError(`invalid status: ${String(options.status)}`);
      }
      clauses.push('status = ?');
      params.push(options.status);
    }
    if (options.planId !== undefined) {
      clauses.push('plan_id = ?');
      params.push(normalizeId(options.planId, 'plan_id') as string);
    }
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new DispatchValidationError('limit must be 1..500');
    }
    const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`;
    const rows = this.db
      .prepare(`SELECT * FROM dispatch_items ${where} ORDER BY created_at, id LIMIT ?`)
      .all(...params, limit) as unknown as ItemRow[];
    return rows.map(toItem);
  }

  updateItem(id: string, patch: UpdateDispatchItemPatch): DispatchItemRecord {
    const current = this.getItem(id);
    if (current.status !== 'pool') {
      throw new DispatchStateError(`dispatch item ${id} is ${current.status}`);
    }
    const assignments: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.description !== undefined) {
      const value = normalizeText(patch.description, 'description', MAX_DESCRIPTION_CHARS, true);
      if (value === null) {
        throw new DispatchValidationError('description must be 1..500 chars');
      }
      assignments.push('description = ?');
      params.push(value);
    }
    if (patch.category !== undefined) {
      if (!isCategory(patch.category)) {
        throw new DispatchValidationError(`invalid category: ${String(patch.category)}`);
      }
      assignments.push('category = ?');
      params.push(patch.category);
    }
    for (const [field, column] of [
      ['goalId', 'goal_id'],
      ['strategyId', 'strategy_id'],
      ['breakpointId', 'breakpoint_id'],
      ['issueId', 'issue_id'],
    ] as const) {
      const value = patch[field];
      if (value !== undefined) {
        assignments.push(`${column} = ?`);
        params.push(normalizeId(value, column));
      }
    }
    if (patch.estimatedMinutes !== undefined) {
      assignments.push('estimated_minutes = ?');
      params.push(normalizeEstimate(patch.estimatedMinutes));
    }
    if (patch.prewrittenObstacle !== undefined) {
      assignments.push('prewritten_obstacle = ?');
      params.push(
        normalizeText(patch.prewrittenObstacle, 'prewritten_obstacle', MAX_TEXT_CHARS, false),
      );
    }
    if (patch.note !== undefined) {
      assignments.push('note = ?');
      params.push(normalizeText(patch.note, 'note', MAX_TEXT_CHARS, false));
    }
    if (assignments.length === 0) {
      return current;
    }
    assignments.push('updated_at = ?');
    params.push(this.timestamp(), id);
    this.db
      .prepare(`UPDATE dispatch_items SET ${assignments.join(', ')} WHERE id = ?`)
      .run(...params);
    return this.getItem(id);
  }

  dropItem(id: string): DispatchItemRecord {
    const current = this.getItem(id);
    if (current.status !== 'pool') {
      throw new DispatchStateError(`dispatch item ${id} is ${current.status}`);
    }
    this.db
      .prepare("UPDATE dispatch_items SET status = 'dropped', updated_at = ? WHERE id = ?")
      .run(this.timestamp(), id);
    return this.getItem(id);
  }

  /** The module doc's `plan_generate`: a draft, never auto-confirmed here. */
  generatePlan(input: GeneratePlanInput = {}): DispatchPlanDetail | null {
    const capacity = input.capacity ?? 'normal';
    if (!isCapacity(capacity)) {
      throw new DispatchValidationError(`invalid capacity: ${String(capacity)}`);
    }
    const capacityMinutes =
      input.capacityMinutes === null || input.capacityMinutes === undefined
        ? DEFAULT_CAPACITY_MINUTES[capacity]
        : normalizeEstimate(input.capacityMinutes);
    if (capacityMinutes === null) {
      throw new DispatchValidationError('capacity_minutes must be > 0');
    }
    const date = input.date ?? localDateKey(this.now());
    if (!isValidDateKey(date)) {
      throw new DispatchValidationError('date must be YYYY-MM-DD');
    }

    return this.transaction(() => {
      const existing = this.getPlanRowByDate(date);
      if (existing !== undefined) {
        throw new DispatchStateError(`plan already exists for ${date}`);
      }
      const mainObstacleId = this.currentMainObstacleId();
      const mainStrategyIds = this.strategyIdsForObstacle(mainObstacleId);
      const pool = this.listItems({ status: 'pool', limit: 500 });
      const ordered = pool
        .filter(isEligibleForPlan)
        .sort(
          (left, right) =>
            priorityOf(left, mainStrategyIds) - priorityOf(right, mainStrategyIds) ||
            left.createdAt.localeCompare(right.createdAt) ||
            left.id.localeCompare(right.id),
        );

      const selected: DispatchItemRecord[] = [];
      const selectedIssues = new Set<string>();
      let minutes = 0;
      const counts = { work: 0, life: 0, interest: 0 };
      for (const item of ordered) {
        if (selected.length >= MAX_PLAN_ITEMS) {
          break;
        }
        // coach-diagnose: at most one experiment action per issue per day.
        if (item.issueId !== null && selectedIssues.has(item.issueId)) {
          continue;
        }
        const estimate = item.estimatedMinutes ?? 0;
        if (minutes + estimate > capacityMinutes) {
          continue;
        }
        if (item.category === 'work' && counts.work >= MAX_WORK_ITEMS) {
          continue;
        }
        if (item.category === 'life' && counts.life >= MAX_LIFE_ITEMS) {
          continue;
        }
        if (isLearningInterest(item) && counts.interest >= MAX_INTEREST_ITEMS) {
          continue;
        }
        selected.push(item);
        if (item.issueId !== null) {
          selectedIssues.add(item.issueId);
        }
        minutes += estimate;
        if (item.category === 'work') {
          counts.work += 1;
        } else if (item.category === 'life') {
          counts.life += 1;
        } else if (isLearningInterest(item)) {
          counts.interest += 1;
        }
      }
      if (selected.length === 0) {
        return null;
      }

      const linked = selected.find(hasLink);
      const mostImportant = linked ?? selected[0];
      if (mostImportant === undefined) {
        return null;
      }
      const reason = needsMostImportantReason(mostImportant) ? AUTO_MOST_IMPORTANT_REASON : null;

      const nowIso = this.timestamp();
      const planId = `plan-${randomUUID()}`;
      this.db
        .prepare(
          `
            INSERT INTO dispatch_plans
              (id, plan_date, main_obstacle_id, capacity, capacity_minutes, status,
               created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)
          `,
        )
        .run(planId, date, mainObstacleId, capacity, capacityMinutes, nowIso, nowIso);

      const update = this.db.prepare(
        `
          UPDATE dispatch_items
          SET plan_id = ?, status = 'pending', is_most_important = ?,
              most_important_reason = ?, updated_at = ?
          WHERE id = ?
        `,
      );
      for (const item of selected) {
        update.run(
          planId,
          item.id === mostImportant.id ? 1 : 0,
          item.id === mostImportant.id ? reason : null,
          nowIso,
          item.id,
        );
      }
      return this.requirePlan(planId);
    });
  }

  getPlanByDate(date: string): DispatchPlanDetail | null {
    if (!isValidDateKey(date)) {
      throw new DispatchValidationError('date must be YYYY-MM-DD');
    }
    const row = this.getPlanRowByDate(date);
    return row === undefined ? null : this.detailOf(row);
  }

  getPlan(id: string): DispatchPlanDetail {
    return this.requirePlan(id);
  }

  listPlansBetween(from: string, to: string): DispatchPlanDetail[] {
    if (!isValidDateKey(from) || !isValidDateKey(to)) {
      throw new DispatchValidationError('from/to must be YYYY-MM-DD');
    }
    const rows = this.db
      .prepare(
        'SELECT * FROM dispatch_plans WHERE plan_date >= ? AND plan_date <= ? ORDER BY plan_date',
      )
      .all(from, to) as unknown as PlanRow[];
    return rows.map((row) => this.detailOf(row));
  }

  /** Confirmed plans at or before `today` that still need the evening close. */
  listOpenPlans(today: string): DispatchPlanDetail[] {
    if (!isValidDateKey(today)) {
      throw new DispatchValidationError('today must be YYYY-MM-DD');
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM dispatch_plans
         WHERE status = 'confirmed' AND plan_date <= ?
         ORDER BY plan_date`,
      )
      .all(today) as unknown as PlanRow[];
    return rows.map((row) => this.detailOf(row));
  }

  confirmPlan(id: string): DispatchPlanDetail {
    const plan = this.requirePlan(id).plan;
    if (plan.status === 'confirmed') {
      return this.requirePlan(id);
    }
    if (plan.status !== 'draft') {
      throw new DispatchStateError(`plan ${id} is ${plan.status}`);
    }
    this.db
      .prepare("UPDATE dispatch_plans SET status = 'confirmed', updated_at = ? WHERE id = ?")
      .run(this.timestamp(), id);
    return this.requirePlan(id);
  }

  updatePlan(id: string, patch: UpdatePlanPatch): DispatchPlanDetail {
    const plan = this.requirePlan(id).plan;
    if (plan.status === 'closed') {
      throw new DispatchStateError(`plan ${id} is closed`);
    }
    const assignments: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.capacity !== undefined) {
      if (!isCapacity(patch.capacity)) {
        throw new DispatchValidationError(`invalid capacity: ${String(patch.capacity)}`);
      }
      assignments.push('capacity = ?');
      params.push(patch.capacity);
    }
    if (patch.capacityMinutes !== undefined) {
      assignments.push('capacity_minutes = ?');
      params.push(normalizeEstimate(patch.capacityMinutes));
    } else if (patch.capacity !== undefined) {
      // Generated plans materialize the tier default; changing the tier alone
      // must move the minute budget with it.
      assignments.push('capacity_minutes = ?');
      params.push(DEFAULT_CAPACITY_MINUTES[patch.capacity]);
    }
    if (assignments.length === 0) {
      return this.requirePlan(id);
    }
    assignments.push('updated_at = ?');
    params.push(this.timestamp(), id);
    this.db
      .prepare(`UPDATE dispatch_plans SET ${assignments.join(', ')} WHERE id = ?`)
      .run(...params);
    return this.requirePlan(id);
  }

  closePlan(input: ClosePlanInput): DispatchPlanDetail {
    return this.transaction(() => {
      const detail = this.requirePlan(input.planId);
      if (detail.plan.status !== 'confirmed') {
        throw new DispatchStateError(`plan ${input.planId} is ${detail.plan.status}`);
      }
      const byId = new Map(detail.items.map((item) => [item.id, item]));
      if (input.items.length !== detail.items.length) {
        throw new DispatchValidationError('close must cover every plan item');
      }
      const seen = new Set<string>();
      for (const assessment of input.items) {
        if (!byId.has(assessment.itemId)) {
          throw new DispatchValidationError(`item ${assessment.itemId} is not in this plan`);
        }
        if (seen.has(assessment.itemId)) {
          throw new DispatchValidationError(`duplicate assessment for ${assessment.itemId}`);
        }
        seen.add(assessment.itemId);
        if (
          assessment.status !== 'done' &&
          assessment.status !== 'partial' &&
          assessment.status !== 'missed'
        ) {
          throw new DispatchValidationError('assessment status must be done/partial/missed');
        }
        if (
          !Number.isSafeInteger(assessment.actualMinutes) ||
          assessment.actualMinutes < 0 ||
          assessment.actualMinutes > MAX_ESTIMATE_MINUTES
        ) {
          throw new DispatchValidationError('actual_minutes must be 0..1440');
        }
        if (!isObstacleHit(assessment.obstacleHit)) {
          throw new DispatchValidationError(`invalid obstacle_hit: ${assessment.obstacleHit}`);
        }
      }

      const nowIso = this.timestamp();
      const update = this.db.prepare(
        `
          UPDATE dispatch_items
          SET status = ?, actual_minutes = ?, obstacle_hit = ?, updated_at = ?
          WHERE id = ?
        `,
      );
      for (const assessment of input.items) {
        update.run(
          assessment.status,
          assessment.actualMinutes,
          assessment.obstacleHit,
          nowIso,
          assessment.itemId,
        );
      }
      this.db
        .prepare(
          `UPDATE dispatch_plans
           SET status = 'closed', closed_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(nowIso, nowIso, input.planId);
      return this.requirePlan(input.planId);
    });
  }

  /** Manual carryover; the old item keeps its terminal status. */
  carryover(itemId: string): { item: DispatchItemRecord; flagged: boolean } {
    return this.transaction(() => {
      const source = this.getItem(itemId);
      if (source.status !== 'partial' && source.status !== 'missed') {
        throw new DispatchStateError(`dispatch item ${itemId} is ${source.status}`);
      }
      // Retries must not duplicate the task; a dropped copy may be re-carried.
      const existing = this.db
        .prepare(
          `SELECT id FROM dispatch_items
           WHERE carryover_of = ? AND status <> 'dropped'
           LIMIT 1`,
        )
        .get(itemId) as { id?: string } | undefined;
      if (existing !== undefined) {
        throw new DispatchStateError(`dispatch item ${itemId} already carried over`);
      }
      const count = source.carryoverCount + 1;
      const nowIso = this.timestamp();
      const id = `item-${randomUUID()}`;
      this.db
        .prepare(
          `
            INSERT INTO dispatch_items
              (id, plan_id, description, category, goal_id, strategy_id, breakpoint_id,
               issue_id, estimated_minutes, prewritten_obstacle, status, carryover_count,
               carryover_of, source, note, created_at, updated_at)
            VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'pool', ?, ?, 'carryover', NULL, ?, ?)
          `,
        )
        .run(
          id,
          source.description,
          source.category,
          source.goalId,
          source.strategyId,
          source.breakpointId,
          source.issueId,
          source.estimatedMinutes,
          source.prewrittenObstacle,
          count,
          source.id,
          nowIso,
          nowIso,
        );
      return { item: this.getItem(id), flagged: count >= 2 };
    });
  }

  stats(from: string, to: string): DispatchStats {
    if (!isValidDateKey(from) || !isValidDateKey(to)) {
      throw new DispatchValidationError('from/to must be YYYY-MM-DD');
    }
    const rows = this.db
      .prepare(
        `
          SELECT p.plan_date, i.status, i.estimated_minutes, i.actual_minutes,
                 i.obstacle_hit, i.is_most_important
          FROM dispatch_plans p
          LEFT JOIN dispatch_items i ON i.plan_id = p.id
          WHERE p.plan_date >= ? AND p.plan_date <= ?
        `,
      )
      .all(from, to) as unknown as StatsRow[];

    const plans = new Set<string>();
    let done = 0;
    let partial = 0;
    let missed = 0;
    let estimateTotal = 0;
    let actualTotal = 0;
    const hits = { yes: 0, partial: 0, no: 0 };
    let mostImportantTotal = 0;
    let mostImportantDone = 0;
    for (const row of rows) {
      plans.add(row.plan_date);
      estimateTotal += row.estimated_minutes ?? 0;
      actualTotal += row.actual_minutes ?? 0;
      if (row.status === 'done') {
        done += 1;
      } else if (row.status === 'partial') {
        partial += 1;
      } else if (row.status === 'missed') {
        missed += 1;
      }
      if (row.obstacle_hit === 'yes') {
        hits.yes += 1;
      } else if (row.obstacle_hit === 'partial') {
        hits.partial += 1;
      } else if (row.obstacle_hit === 'no') {
        hits.no += 1;
      }
      if (row.is_most_important === 1) {
        mostImportantTotal += 1;
        if (row.status === 'done') {
          mostImportantDone += 1;
        }
      }
    }
    const assessed = hits.yes + hits.partial + hits.no;
    return {
      plans: plans.size,
      items: { done, partial, missed },
      estimateTotal,
      actualTotal,
      obstacleHits: hits,
      obstacleHitRate: assessed === 0 ? null : round3(hits.yes / assessed),
      mostImportant: { total: mostImportantTotal, done: mostImportantDone },
    };
  }

  private requirePlan(id: string): DispatchPlanDetail {
    const row = this.db.prepare('SELECT * FROM dispatch_plans WHERE id = ?').get(id) as
      | PlanRow
      | undefined;
    if (row === undefined) {
      throw new DispatchNotFoundError(`dispatch plan not found: ${id}`);
    }
    return this.detailOf(row);
  }

  private getPlanRowByDate(date: string): PlanRow | undefined {
    return this.db.prepare('SELECT * FROM dispatch_plans WHERE plan_date = ?').get(date) as
      | PlanRow
      | undefined;
  }

  private detailOf(row: PlanRow): DispatchPlanDetail {
    const items = this.db
      .prepare(
        `SELECT * FROM dispatch_items WHERE plan_id = ? ORDER BY is_most_important DESC, created_at, id`,
      )
      .all(row.id) as unknown as ItemRow[];
    return { plan: toPlan(row), items: items.map(toItem) };
  }

  private currentMainObstacleId(): string | null {
    const row = this.db
      .prepare(
        `SELECT id FROM obstacles
         WHERE is_main = 1 AND status IN ('open', 'working')
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get() as { id?: string } | undefined;
    return row?.id ?? null;
  }

  private strategyIdsForObstacle(obstacleId: string | null): Set<string> {
    if (obstacleId === null) {
      return new Set();
    }
    const rows = this.db
      .prepare(
        `SELECT id FROM strategies
         WHERE obstacle_id = ? AND status IN ('proposed', 'active')`,
      )
      .all(obstacleId) as unknown as Array<{ id: string }>;
    return new Set(rows.map((row) => row.id));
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

function toPlan(row: PlanRow): DispatchPlanRecord {
  return {
    id: row.id,
    planDate: row.plan_date,
    mainObstacleId: row.main_obstacle_id,
    capacity: row.capacity as DispatchCapacity,
    capacityMinutes: row.capacity_minutes,
    status: row.status as DispatchPlanStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
  };
}

function toItem(row: ItemRow): DispatchItemRecord {
  return {
    id: row.id,
    planId: row.plan_id,
    description: row.description,
    category: row.category as DispatchCategory,
    goalId: row.goal_id,
    strategyId: row.strategy_id,
    breakpointId: row.breakpoint_id,
    issueId: row.issue_id,
    isMostImportant: row.is_most_important === 1,
    mostImportantReason: row.most_important_reason,
    estimatedMinutes: row.estimated_minutes,
    prewrittenObstacle: row.prewritten_obstacle,
    status: row.status as DispatchItemStatus,
    actualMinutes: row.actual_minutes,
    obstacleHit: row.obstacle_hit as ObstacleHit | null,
    carryoverCount: row.carryover_count,
    carryoverOf: row.carryover_of,
    source: row.source,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isEligibleForPlan(item: DispatchItemRecord): boolean {
  if (item.category === 'other' || item.estimatedMinutes === null) {
    return false;
  }
  if (item.prewrittenObstacle === null) {
    return false;
  }
  if (item.category === 'project' && item.goalId === null && item.issueId === null) {
    return false;
  }
  return true;
}

function hasLink(item: DispatchItemRecord): boolean {
  return (
    item.strategyId !== null ||
    item.issueId !== null ||
    item.breakpointId !== null ||
    item.goalId !== null
  );
}

function isLearningInterest(item: DispatchItemRecord): boolean {
  return item.category === 'learning' && item.goalId === null && item.issueId === null;
}

function needsMostImportantReason(item: DispatchItemRecord): boolean {
  return item.category === 'life' || isLearningInterest(item);
}

/** Lower is more important; mirrors the module doc's selection order. */
function priorityOf(item: DispatchItemRecord, mainStrategyIds: ReadonlySet<string>): number {
  if (item.strategyId !== null) {
    return mainStrategyIds.has(item.strategyId) ? 0 : 1;
  }
  if (item.issueId !== null) {
    return 2;
  }
  if (item.breakpointId !== null) {
    return 3;
  }
  if (item.goalId !== null) {
    return 4;
  }
  if (item.category === 'work') {
    return 5;
  }
  if (item.category === 'life') {
    return 6;
  }
  return 7;
}

function normalizeText(
  value: string | null | undefined,
  field: string,
  max: number,
  required: boolean,
): string | null {
  if (value === null || value === undefined) {
    if (required) {
      throw new DispatchValidationError(`${field} is required`);
    }
    return null;
  }
  if (typeof value !== 'string') {
    throw new DispatchValidationError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    if (required) {
      throw new DispatchValidationError(`${field} is required`);
    }
    return null;
  }
  if (trimmed.length > max) {
    throw new DispatchValidationError(`${field} must be <= ${max} chars`);
  }
  return trimmed;
}

function normalizeId(value: string | null | undefined, field: string): string | null {
  const text = normalizeText(value, field, MAX_ID_CHARS, false);
  return text;
}

function normalizeEstimate(value: number | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_ESTIMATE_MINUTES) {
    throw new DispatchValidationError('estimated_minutes must be 1..1440');
  }
  return value;
}

function isCategory(value: unknown): value is DispatchCategory {
  return typeof value === 'string' && (DISPATCH_CATEGORIES as readonly string[]).includes(value);
}

function isItemStatus(value: unknown): value is DispatchItemStatus {
  return typeof value === 'string' && (ITEM_STATUSES as readonly string[]).includes(value);
}

function isCapacity(value: unknown): value is DispatchCapacity {
  return typeof value === 'string' && (CAPACITIES as readonly string[]).includes(value);
}

function isObstacleHit(value: unknown): value is ObstacleHit {
  return typeof value === 'string' && (OBSTACLE_HITS as readonly string[]).includes(value);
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

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}
