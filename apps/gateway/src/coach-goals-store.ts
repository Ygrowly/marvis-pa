import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const MAX_TITLE_CHARS = 200;
const MAX_TEXT_CHARS = 500;
const MAX_DOSE_CHARS = 200;
const MAX_ID_CHARS = 200;
const MAX_ACTIVE_GOALS = 3;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const GOAL_STATUSES = ['draft', 'active', 'paused', 'achieved', 'abandoned'] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

export const OBSTACLE_STATUSES = ['open', 'working', 'resolved', 'dropped'] as const;
export type ObstacleStatus = (typeof OBSTACLE_STATUSES)[number];

export const STRATEGY_STATUSES = ['proposed', 'active', 'paused', 'done', 'invalid'] as const;
export type StrategyStatus = (typeof STRATEGY_STATUSES)[number];

const GOAL_TRANSITIONS: Record<GoalStatus, readonly GoalStatus[]> = {
  draft: ['active', 'paused', 'abandoned'],
  active: ['paused', 'achieved', 'abandoned'],
  paused: ['active', 'achieved', 'abandoned'],
  achieved: [],
  abandoned: [],
};

export class CoachNotFoundError extends Error {}
export class CoachValidationError extends Error {}
export class CoachStateError extends Error {}

export interface GoalRecord {
  readonly id: string;
  readonly title: string;
  readonly deadline: string;
  readonly targetMetric: string;
  readonly verifiableAction: string;
  readonly identity: string | null;
  readonly antiVision: string | null;
  readonly currentState: Record<string, unknown> | null;
  readonly status: GoalStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ObstacleRecord {
  readonly id: string;
  readonly goalId: string;
  readonly description: string;
  readonly isMain: boolean;
  readonly weekStart: string | null;
  readonly status: ObstacleStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StrategyRecord {
  readonly id: string;
  readonly goalId: string;
  readonly obstacleId: string;
  readonly description: string;
  readonly dose: string | null;
  readonly startDate: string | null;
  readonly reviewDate: string | null;
  readonly status: StrategyStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface GoalDetail {
  readonly goal: GoalRecord;
  readonly obstacles: ObstacleRecord[];
  readonly strategies: StrategyRecord[];
}

export interface CreateGoalInput {
  readonly title: string;
  readonly deadline: string;
  readonly targetMetric: string;
  readonly verifiableAction: string;
  readonly identity?: string | null;
  readonly antiVision?: string | null;
  readonly currentState?: Record<string, unknown> | null;
  readonly status?: 'draft' | 'active';
}

export interface UpdateGoalPatch {
  readonly title?: string;
  readonly deadline?: string;
  readonly targetMetric?: string;
  readonly verifiableAction?: string;
  readonly identity?: string | null;
  readonly antiVision?: string | null;
  readonly currentState?: Record<string, unknown> | null;
  readonly status?: GoalStatus;
}

export interface GoalListOptions {
  readonly status?: GoalStatus;
}

export interface AddStrategyInput {
  readonly goalId: string;
  readonly obstacleId: string;
  readonly description: string;
  readonly dose?: string | null;
  readonly startDate?: string | null;
  readonly reviewDate?: string | null;
}

export interface CoachGoalsStoreOptions {
  readonly now?: () => number;
}

interface GoalRow {
  readonly id: string;
  readonly title: string;
  readonly deadline: string;
  readonly target_metric: string;
  readonly verifiable_action: string;
  readonly identity: string | null;
  readonly anti_vision: string | null;
  readonly current_state_json: string | null;
  readonly status: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ObstacleRow {
  readonly id: string;
  readonly goal_id: string;
  readonly description: string;
  readonly is_main: number;
  readonly week_start: string | null;
  readonly status: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface StrategyRow {
  readonly id: string;
  readonly goal_id: string;
  readonly obstacle_id: string;
  readonly description: string;
  readonly dose: string | null;
  readonly start_date: string | null;
  readonly review_date: string | null;
  readonly status: string;
  readonly created_at: string;
  readonly updated_at: string;
}

/**
 * SQLite persistence for coach-goals. The gateway is the only writer; this
 * class owns the goal status machine and the "one active main obstacle" rule.
 */
export class SqliteCoachGoalsRepository {
  private readonly now: () => number;

  constructor(
    private readonly db: DatabaseSync,
    options: CoachGoalsStoreOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  async createGoal(input: CreateGoalInput): Promise<GoalRecord> {
    const title = requireText(input.title, 'title', MAX_TITLE_CHARS);
    const deadline = normalizeDate(input.deadline, 'deadline');
    const targetMetric = requireText(input.targetMetric, 'target_metric', MAX_TEXT_CHARS);
    const verifiableAction = requireText(
      input.verifiableAction,
      'verifiable_action',
      MAX_TEXT_CHARS,
    );
    const identity = normalizeOptionalText(input.identity, 'identity', MAX_TEXT_CHARS);
    const antiVision = normalizeOptionalText(input.antiVision, 'anti_vision', MAX_TEXT_CHARS);
    const currentState = normalizeCurrentState(input.currentState);
    const status = input.status ?? 'draft';
    if (status !== 'draft' && status !== 'active') {
      throw new CoachValidationError(`invalid initial goal status: ${String(status)}`);
    }

    const id = `goal-${randomUUID()}`;
    const now = this.timestamp();
    this.transaction(() => {
      if (status === 'active') this.assertActiveCapacity();
      this.db
        .prepare(
          `
            INSERT INTO goals
              (id, title, deadline, target_metric, verifiable_action, identity,
               anti_vision, current_state_json, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
        )
        .run(
          id,
          title,
          deadline,
          targetMetric,
          verifiableAction,
          identity,
          antiVision,
          currentState,
          status,
          now,
          now,
        );
    });
    return this.requireGoal(id);
  }

  async updateGoal(id: string, patch: UpdateGoalPatch): Promise<GoalRecord> {
    const current = this.requireGoal(normalizeId(id, 'goal_id'));
    const editsFields =
      patch.title !== undefined ||
      patch.deadline !== undefined ||
      patch.targetMetric !== undefined ||
      patch.verifiableAction !== undefined ||
      patch.identity !== undefined ||
      patch.antiVision !== undefined ||
      patch.currentState !== undefined;
    if (editsFields) this.assertGoalEditable(current);
    rejectUnknownKeys(patch as unknown as Record<string, unknown>, [
      'title',
      'deadline',
      'targetMetric',
      'verifiableAction',
      'identity',
      'antiVision',
      'currentState',
      'status',
    ]);

    const sets: string[] = [];
    const values: Array<string | null> = [];
    if (patch.title !== undefined) {
      sets.push('title = ?');
      values.push(requireText(patch.title, 'title', MAX_TITLE_CHARS));
    }
    if (patch.deadline !== undefined) {
      sets.push('deadline = ?');
      values.push(normalizeDate(patch.deadline, 'deadline'));
    }
    if (patch.targetMetric !== undefined) {
      sets.push('target_metric = ?');
      values.push(requireText(patch.targetMetric, 'target_metric', MAX_TEXT_CHARS));
    }
    if (patch.verifiableAction !== undefined) {
      sets.push('verifiable_action = ?');
      values.push(requireText(patch.verifiableAction, 'verifiable_action', MAX_TEXT_CHARS));
    }
    if (patch.identity !== undefined) {
      sets.push('identity = ?');
      values.push(normalizeOptionalText(patch.identity, 'identity', MAX_TEXT_CHARS));
    }
    if (patch.antiVision !== undefined) {
      sets.push('anti_vision = ?');
      values.push(normalizeOptionalText(patch.antiVision, 'anti_vision', MAX_TEXT_CHARS));
    }
    if (patch.currentState !== undefined) {
      sets.push('current_state_json = ?');
      values.push(normalizeCurrentState(patch.currentState));
    }
    if (patch.status !== undefined) {
      if (!isGoalStatus(patch.status)) {
        throw new CoachValidationError(`invalid goal status: ${String(patch.status)}`);
      }
      if (patch.status !== current.status) {
        assertTransition(current.status, patch.status);
      }
      sets.push('status = ?');
      values.push(patch.status);
    }
    if (sets.length === 0) return current;

    sets.push('updated_at = ?');
    values.push(this.timestamp());
    values.push(current.id);
    this.transaction(() => {
      if (patch.status !== undefined && patch.status === 'active' && current.status !== 'active') {
        this.assertActiveCapacity();
      }
      this.db.prepare(`UPDATE goals SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    });
    return this.requireGoal(current.id);
  }

  async getGoal(id: string): Promise<GoalRecord | null> {
    const row = this.db
      .prepare(
        `
          SELECT id, title, deadline, target_metric, verifiable_action, identity,
                 anti_vision, current_state_json, status, created_at, updated_at
          FROM goals
          WHERE id = ?
        `,
      )
      .get(normalizeId(id, 'goal_id')) as unknown as GoalRow | undefined;
    return row === undefined ? null : mapGoalRow(row);
  }

  async listGoals(options: GoalListOptions = {}): Promise<GoalRecord[]> {
    const conditions: string[] = [];
    const params: string[] = [];
    if (options.status !== undefined) {
      if (!isGoalStatus(options.status)) {
        throw new CoachValidationError(`invalid goal status: ${String(options.status)}`);
      }
      conditions.push('status = ?');
      params.push(options.status);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `
          SELECT id, title, deadline, target_metric, verifiable_action, identity,
                 anti_vision, current_state_json, status, created_at, updated_at
          FROM goals
          ${where}
          ORDER BY created_at DESC, id ASC
        `,
      )
      .all(...params) as unknown as GoalRow[];
    return rows.map(mapGoalRow);
  }

  async getGoalDetail(id: string): Promise<GoalDetail> {
    const goal = this.requireGoal(id);
    const obstacles = this.db
      .prepare(
        `
          SELECT id, goal_id, description, is_main, week_start, status, created_at, updated_at
          FROM obstacles
          WHERE goal_id = ?
          ORDER BY created_at ASC, id ASC
        `,
      )
      .all(goal.id) as unknown as ObstacleRow[];
    const strategies = this.db
      .prepare(
        `
          SELECT id, goal_id, obstacle_id, description, dose, start_date, review_date,
                 status, created_at, updated_at
          FROM strategies
          WHERE goal_id = ?
          ORDER BY created_at ASC, id ASC
        `,
      )
      .all(goal.id) as unknown as StrategyRow[];
    return {
      goal,
      obstacles: obstacles.map(mapObstacleRow),
      strategies: strategies.map(mapStrategyRow),
    };
  }

  async addObstacle(goalId: string, description: string): Promise<ObstacleRecord> {
    const goal = this.requireGoal(normalizeId(goalId, 'goal_id'));
    this.assertGoalEditable(goal);
    const id = `obs-${randomUUID()}`;
    const now = this.timestamp();
    this.db
      .prepare(
        `
          INSERT INTO obstacles
            (id, goal_id, description, is_main, week_start, status, created_at, updated_at)
          VALUES (?, ?, ?, 0, NULL, 'open', ?, ?)
        `,
      )
      .run(id, goal.id, requireText(description, 'description', MAX_TEXT_CHARS), now, now);
    return this.requireObstacle(id);
  }

  async selectMainObstacle(obstacleId: string, weekStart?: string): Promise<ObstacleRecord> {
    const obstacle = this.requireObstacle(normalizeId(obstacleId, 'obstacle_id'));
    const goal = this.requireGoal(obstacle.goalId);
    this.assertGoalEditable(goal);
    if (obstacle.status === 'resolved' || obstacle.status === 'dropped') {
      throw new CoachStateError(`obstacle ${obstacle.id} is ${obstacle.status}`);
    }
    const week =
      weekStart === undefined
        ? weekStartOf(new Date(this.now()))
        : normalizeDate(weekStart, 'week_start');
    const now = this.timestamp();
    this.transaction(() => {
      this.db
        .prepare(
          `
            UPDATE obstacles
            SET is_main = 0, updated_at = ?
            WHERE is_main = 1 AND id <> ?
          `,
        )
        .run(now, obstacle.id);
      this.db
        .prepare(
          `
            UPDATE obstacles
            SET is_main = 1, week_start = ?, updated_at = ?
            WHERE id = ?
          `,
        )
        .run(week, now, obstacle.id);
    });
    return this.requireObstacle(obstacle.id);
  }

  async addStrategy(input: AddStrategyInput): Promise<StrategyRecord> {
    const goal = this.requireGoal(normalizeId(input.goalId, 'goal_id'));
    this.assertGoalEditable(goal);
    const obstacle = this.requireObstacle(normalizeId(input.obstacleId, 'obstacle_id'));
    if (obstacle.goalId !== goal.id) {
      throw new CoachStateError('strategy obstacle must belong to the same goal');
    }
    if (obstacle.status === 'resolved' || obstacle.status === 'dropped') {
      throw new CoachStateError(`obstacle ${obstacle.id} is ${obstacle.status}`);
    }
    const id = `strat-${randomUUID()}`;
    const now = this.timestamp();
    this.db
      .prepare(
        `
          INSERT INTO strategies
            (id, goal_id, obstacle_id, description, dose, start_date, review_date,
             status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)
        `,
      )
      .run(
        id,
        goal.id,
        obstacle.id,
        requireText(input.description, 'description', MAX_TEXT_CHARS),
        normalizeOptionalText(input.dose, 'dose', MAX_DOSE_CHARS),
        normalizeOptionalDate(input.startDate, 'start_date'),
        normalizeOptionalDate(input.reviewDate, 'review_date'),
        now,
        now,
      );
    return this.requireStrategy(id);
  }

  private requireGoal(id: string): GoalRecord {
    const row = this.db
      .prepare(
        `
          SELECT id, title, deadline, target_metric, verifiable_action, identity,
                 anti_vision, current_state_json, status, created_at, updated_at
          FROM goals
          WHERE id = ?
        `,
      )
      .get(normalizeId(id, 'goal_id')) as unknown as GoalRow | undefined;
    if (row === undefined) throw new CoachNotFoundError(`goal ${id} not found`);
    return mapGoalRow(row);
  }

  private requireObstacle(id: string): ObstacleRecord {
    const row = this.db
      .prepare(
        `
          SELECT id, goal_id, description, is_main, week_start, status, created_at, updated_at
          FROM obstacles
          WHERE id = ?
        `,
      )
      .get(id) as unknown as ObstacleRow | undefined;
    if (row === undefined) throw new CoachNotFoundError(`obstacle ${id} not found`);
    return mapObstacleRow(row);
  }

  private requireStrategy(id: string): StrategyRecord {
    const row = this.db
      .prepare(
        `
          SELECT id, goal_id, obstacle_id, description, dose, start_date, review_date,
                 status, created_at, updated_at
          FROM strategies
          WHERE id = ?
        `,
      )
      .get(id) as unknown as StrategyRow | undefined;
    if (row === undefined) throw new CoachNotFoundError(`strategy ${id} not found`);
    return mapStrategyRow(row);
  }

  private assertGoalEditable(goal: GoalRecord): void {
    if (goal.status === 'achieved' || goal.status === 'abandoned') {
      throw new CoachStateError(`goal ${goal.id} is ${goal.status}`);
    }
  }

  private assertActiveCapacity(): void {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM goals WHERE status = 'active'")
      .get() as unknown as { count: number };
    if (Number(row.count) >= MAX_ACTIVE_GOALS) {
      throw new CoachStateError(`at most ${MAX_ACTIVE_GOALS} active goals`);
    }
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

function mapGoalRow(row: GoalRow): GoalRecord {
  if (!isGoalStatus(row.status)) {
    throw new CoachStateError(`invalid goal status in database: ${row.status}`);
  }
  return {
    id: row.id,
    title: row.title,
    deadline: row.deadline,
    targetMetric: row.target_metric,
    verifiableAction: row.verifiable_action,
    identity: row.identity,
    antiVision: row.anti_vision,
    currentState: parseCurrentState(row.current_state_json),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapObstacleRow(row: ObstacleRow): ObstacleRecord {
  if (!isObstacleStatus(row.status)) {
    throw new CoachStateError(`invalid obstacle status in database: ${row.status}`);
  }
  return {
    id: row.id,
    goalId: row.goal_id,
    description: row.description,
    isMain: row.is_main === 1,
    weekStart: row.week_start,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapStrategyRow(row: StrategyRow): StrategyRecord {
  if (!isStrategyStatus(row.status)) {
    throw new CoachStateError(`invalid strategy status in database: ${row.status}`);
  }
  return {
    id: row.id,
    goalId: row.goal_id,
    obstacleId: row.obstacle_id,
    description: row.description,
    dose: row.dose,
    startDate: row.start_date,
    reviewDate: row.review_date,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function isGoalStatus(value: unknown): value is GoalStatus {
  return typeof value === 'string' && (GOAL_STATUSES as readonly string[]).includes(value);
}

export function isObstacleStatus(value: unknown): value is ObstacleStatus {
  return typeof value === 'string' && (OBSTACLE_STATUSES as readonly string[]).includes(value);
}

export function isStrategyStatus(value: unknown): value is StrategyStatus {
  return typeof value === 'string' && (STRATEGY_STATUSES as readonly string[]).includes(value);
}

export function canTransitionGoal(from: GoalStatus, to: GoalStatus): boolean {
  return from === to || GOAL_TRANSITIONS[from].includes(to);
}

function assertTransition(from: GoalStatus, to: GoalStatus): void {
  if (!canTransitionGoal(from, to)) {
    throw new CoachStateError(`goal cannot transition from ${from} to ${to}`);
  }
}

export function weekStartOf(date: Date): string {
  const day = date.getUTCDay();
  const diff = (day + 6) % 7;
  const monday = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - diff),
  );
  return monday.toISOString().slice(0, 10);
}

function normalizeId(value: string, field: string): string {
  return requireText(value, field, MAX_ID_CHARS);
}

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') {
    throw new CoachValidationError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) {
    throw new CoachValidationError(`${field} must be 1..${max} characters`);
  }
  return trimmed;
}

function normalizeOptionalText(
  value: string | null | undefined,
  field: string,
  max: number,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new CoachValidationError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > max) {
    throw new CoachValidationError(`${field} must be at most ${max} characters`);
  }
  return trimmed;
}

function normalizeDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) {
    throw new CoachValidationError(`${field} must be YYYY-MM-DD`);
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new CoachValidationError(`${field} must be a valid date`);
  }
  return value;
}

function normalizeOptionalDate(value: string | null | undefined, field: string): string | null {
  if (value === undefined || value === null) return null;
  return normalizeDate(value, field);
}

function normalizeCurrentState(value: Record<string, unknown> | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) {
    throw new CoachValidationError('current_state must be an object');
  }
  return JSON.stringify(value);
}

function parseCurrentState(value: string | null): Record<string, unknown> | null {
  if (value === null) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new CoachValidationError(`unknown field: ${key}`);
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
