import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { SqliteDispatchRepository } from './dispatch-store.js';
import {
  defaultReviewWeekStart,
  mostRecentSaturday,
  type ReviewErrorInput,
  ReviewNotFoundError,
  ReviewStateError,
  ReviewValidationError,
  reviewWeekEnd,
  SqliteReviewRepository,
} from './review-store.js';

const NOW = new Date(2026, 11, 12, 9, 0, 0).getTime();
const WEEK_START = '2026-12-05';
const WEEK_END = '2026-12-11';
const dbs: DatabaseSync[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

interface Setup {
  readonly db: DatabaseSync;
  readonly dispatch: SqliteDispatchRepository;
  readonly reviews: SqliteReviewRepository;
  readonly clock: { value: number };
}

function setup(): Setup {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  const clock = { value: NOW };
  const dispatch = new SqliteDispatchRepository(db, { now: () => clock.value });
  const reviews = new SqliteReviewRepository(db, dispatch, { now: () => clock.value });
  return { db, dispatch, reviews, clock };
}

function seedGoals(db: DatabaseSync): void {
  const created = '2026-11-20T00:00:00.000Z';
  db.prepare(
    `INSERT INTO goals (id, title, deadline, target_metric, verifiable_action, status,
       created_at, updated_at)
     VALUES ('g1', 'PA goal', '2027-03-01', '3 demos', 'ship demo', 'active', ?, ?)`,
  ).run(created, created);
  db.prepare(
    `INSERT INTO goals (id, title, deadline, target_metric, verifiable_action, status,
       created_at, updated_at)
     VALUES ('g2', 'Paused goal', '2027-04-01', 'metric', 'action', 'paused', ?, ?)`,
  ).run(created, created);
  db.prepare(
    `INSERT INTO obstacles (id, goal_id, description, is_main, status, created_at, updated_at)
     VALUES ('o1', 'g1', 'Boundary is fuzzy', 1, 'working', ?, ?)`,
  ).run(created, created);
  db.prepare(
    `INSERT INTO obstacles (id, goal_id, description, is_main, status, created_at, updated_at)
     VALUES ('o2', 'g1', 'Old blocker', 0, 'resolved', ?, ?)`,
  ).run(created, created);
  const strategies = [
    ['s1', 'g1', 'o1', 'Daily boundary work', 'active', '2026-11-25'],
    ['s2', 'g1', 'o1', 'Fresh experiment', 'active', '2026-12-10'],
    ['s3', 'g1', 'o1', 'Proposed only', 'proposed', null],
    ['s4', 'g2', 'o2', 'Paused goal strategy', 'active', '2026-11-01'],
  ] as const;
  for (const [id, goalId, obstacleId, description, status, startDate] of strategies) {
    db.prepare(
      `INSERT INTO strategies (id, goal_id, obstacle_id, description, dose, start_date,
         status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'daily 30m', ?, ?, ?, ?)`,
    ).run(id, goalId, obstacleId, description, startDate, status, created, created);
  }
}

function seedMastery(db: DatabaseSync): void {
  const created = '2026-11-01T00:00:00.000Z';
  const insertBreakpoint = db.prepare(
    `INSERT INTO breakpoints (id, goal_id, title, profile_id, profile_version,
       profile_snapshot_json, current_stage, status, next_check_at, created_at, updated_at)
     VALUES (?, 'g1', ?, 'technical', 1, '{}', 'K2', ?, ?, ?, ?)`,
  );
  insertBreakpoint.run('bp1', 'Boundary', 'mastered', '2026-12-10T00:00:00.000Z', created, created);
  insertBreakpoint.run('bp2', 'Testing', 'learning', '2026-12-20T00:00:00.000Z', created, created);
  const insertEvidence = db.prepare(
    `INSERT INTO mastery_evidence (id, breakpoint_id, stage, evidence_type, mode,
       source_refs, profile_version, passed, checked_at)
     VALUES (?, ?, 'K2', 'closed_book', 'explain', '[]', 1, 1, ?)`,
  );
  insertEvidence.run('e1', 'bp1', '2026-12-08T00:00:00.000Z');
  insertEvidence.run('e2', 'bp2', '2026-11-01T00:00:00.000Z');
}

function seedDispatch(dispatch: SqliteDispatchRepository, clock: { value: number }): string {
  const item = dispatch.addItem({
    description: 'Write boundary note',
    category: 'work',
    estimatedMinutes: 20,
    prewrittenObstacle: 'Phone',
  });
  clock.value += 1_000;
  const detail = dispatch.generatePlan({ date: '2026-12-08' });
  if (detail === null) throw new Error('expected a plan');
  dispatch.confirmPlan(detail.plan.id);
  dispatch.closePlan({
    planId: detail.plan.id,
    items: [{ itemId: item.id, status: 'done', actualMinutes: 20, obstacleHit: 'yes' }],
  });
  return detail.plan.id;
}

function seedMistakes(reviews: SqliteReviewRepository): void {
  reviews.addMistake({
    type: 'careless',
    description: 'Picked the easy task first',
    cause: 'Chose simple task over important one',
  });
  reviews.addMistake({
    type: 'careless',
    description: 'Picked the easy task first again',
    cause: 'chose simple task over important one',
  });
  const unknown = reviews.addMistake({
    type: 'unknown',
    description: 'Did not know the third question',
    cause: 'Did not memorize question 3',
  });
  reviews.updateMistake(unknown.mistake.id, {
    status: 'eliminated',
    eliminationAction: 'Drill q3',
  });
}

function validError(overrides: Partial<ReviewErrorInput> = {}): ReviewErrorInput {
  return {
    description: 'Wednesday chose field cleanup over module boundary',
    attribution: { specific: true, temporary: true, changeable: true },
    procrastination_cause: 'self_deception',
    next_action: 'First 90 minutes only the important task',
    ...overrides,
  };
}

describe('review week helpers', () => {
  it('computes the most recent completed Saturday-to-Friday window', () => {
    expect(mostRecentSaturday('2026-12-08')).toBe(WEEK_START);
    expect(reviewWeekEnd(WEEK_START)).toBe(WEEK_END);
    expect(defaultReviewWeekStart(new Date(2026, 11, 12, 9).getTime())).toBe(WEEK_START);
    expect(defaultReviewWeekStart(new Date(2026, 11, 13, 9).getTime())).toBe(WEEK_START);
    expect(defaultReviewWeekStart(new Date(2026, 11, 11, 9).getTime())).toBe('2026-11-28');
  });

  it('rejects non-Saturday or impossible week starts', () => {
    const { reviews } = setup();
    expect(() => reviews.prepare({ weekStart: '2026-12-08' })).toThrow(ReviewValidationError);
    expect(() => reviews.prepare({ weekStart: '2026-02-30' })).toThrow(ReviewValidationError);
    // The current window is not complete until its Friday has passed.
    expect(() => reviews.prepare({ weekStart: '2026-12-12' })).toThrow(ReviewValidationError);
    expect(() => reviews.getByWeek('2026-2-3')).toThrow(ReviewValidationError);
  });
});

describe('review prepare', () => {
  it('freezes goals, dispatch, mastery, mistakes, threshold, and source snapshots', () => {
    const { db, dispatch, reviews, clock } = setup();
    seedGoals(db);
    seedMastery(db);
    const planId = seedDispatch(dispatch, clock);
    seedMistakes(reviews);

    const review = reviews.prepare();
    expect(review).toMatchObject({
      weekStart: WEEK_START,
      weekEnd: WEEK_END,
      status: 'draft',
      timeReport: { source: 'unavailable' },
      wins: [],
      errors: [],
      solutions: [],
    });
    expect(review.goalSnapshot.goals.map((goal) => goal.id)).toEqual(['g1']);
    expect(review.goalSnapshot.goals[0]?.main_obstacle).toMatchObject({
      id: 'o1',
      status: 'working',
    });
    expect(review.goalSnapshot.goals[0]?.strategies.map((strategy) => strategy.id)).toEqual([
      's1',
      's2',
    ]);
    expect(review.stats.dispatch).toMatchObject({
      plans: 1,
      items: { done: 1, partial: 0, missed: 0 },
      estimate_total: 20,
      actual_total: 20,
      obstacle_hits: { yes: 1, partial: 0, no: 0 },
      obstacle_hit_rate: 1,
    });
    expect(review.stats.mastery).toEqual({
      breakpoints: { learning: 1, mastered: 1, regressed: 0, contested: 0 },
      due_count: 1,
      evidence_count: 1,
    });
    expect(review.stats.mistakes).toEqual({
      open: 1,
      high_occurrence: 0,
      by_type: { careless: 1, others_wrong: 0, unknown: 0, others_right: 0 },
    });
    expect(review.sourceRefs.plan_ids).toEqual([planId]);
    expect(review.sourceRefs.breakpoint_ids).toEqual(['bp1']);

    expect(review.thresholdCheck.checks).toEqual([
      expect.objectContaining({
        strategy_id: 's4',
        days_since_start: 40,
        status: 'due',
      }),
      expect.objectContaining({
        strategy_id: 's1',
        days_since_start: 16,
        status: 'due',
      }),
      expect.objectContaining({
        strategy_id: 's2',
        days_since_start: 1,
        status: 'not_due',
        reason: 'days_lt_7',
      }),
    ]);
  });

  it('is idempotent per week and does not recompute frozen snapshots', () => {
    const { db, dispatch, reviews } = setup();
    seedGoals(db);
    const first = reviews.prepare({ weekStart: WEEK_START });
    expect(reviews.prepare({ weekStart: WEEK_START }).id).toBe(first.id);

    dispatch.addItem({ description: 'late item' });
    const second = reviews.prepare({ weekStart: WEEK_START });
    expect(second.stats.dispatch.plans).toBe(first.stats.dispatch.plans);
    expect(second.updatedAt).toBe(first.updatedAt);
    expect(reviews.prepare({ weekStart: '2026-11-28' }).id).not.toBe(first.id);
  });
});

describe('review state machine', () => {
  it('moves draft to sent to in_progress to closed', () => {
    const { reviews } = setup();
    const draft = reviews.prepare({ weekStart: WEEK_START });
    const sent = reviews.send(draft.id);
    expect(sent.status).toBe('sent');
    expect(sent.sentAt).not.toBeNull();
    expect(reviews.send(draft.id).status).toBe('sent');

    const updated = reviews.update(draft.id, { wins: ['Taught the module to a peer'] });
    expect(updated.status).toBe('in_progress');
    expect(updated.wins).toEqual(['Taught the module to a peer']);
    // Re-sending an in-progress review is idempotent and keeps the first sent_at.
    expect(reviews.send(draft.id)).toMatchObject({
      status: 'in_progress',
      sentAt: sent.sentAt,
    });

    const closed = reviews.close(draft.id);
    expect(closed.status).toBe('closed');
    expect(closed.closedAt).not.toBeNull();
    expect(() => reviews.update(draft.id, { wins: ['x'] })).toThrow(ReviewStateError);
    expect(() => reviews.close(draft.id)).toThrow(ReviewStateError);
    expect(() => reviews.skip(draft.id, 'later')).toThrow(ReviewStateError);
  });

  it('records sent_at when the user answers before the scheduled send', () => {
    const { reviews } = setup();
    const draft = reviews.prepare({ weekStart: WEEK_START });
    const updated = reviews.update(draft.id, { wins: ['answered early'] });
    expect(updated).toMatchObject({ status: 'in_progress', sentAt: null });
    const sent = reviews.send(draft.id);
    expect(sent.status).toBe('in_progress');
    expect(sent.sentAt).not.toBeNull();
  });

  it('skips with a reason and keeps the reason', () => {
    const { reviews } = setup();
    const draft = reviews.prepare({ weekStart: WEEK_START });
    const skipped = reviews.skip(draft.id, '  family emergency  ');
    expect(skipped.status).toBe('skipped');
    expect(skipped.skipReason).toBe('family emergency');
    expect(skipped.closedAt).toBeNull();
    expect(() => reviews.update(draft.id, { wins: ['x'] })).toThrow(ReviewStateError);
    expect(() => reviews.skip(draft.id, 'again')).toThrow(ReviewStateError);
  });

  it('lists due reviews newest first and marks overdue windows', () => {
    const { reviews } = setup();
    const older = reviews.prepare({ weekStart: '2026-11-28' });
    const newer = reviews.prepare({ weekStart: WEEK_START });
    const due = reviews.due(WEEK_END);
    expect(due.map((entry) => entry.review.id)).toEqual([newer.id, older.id]);
    expect(due.map((entry) => entry.overdue)).toEqual([false, true]);
    expect(reviews.due('2026-12-13').find((entry) => entry.review.id === newer.id)?.overdue).toBe(
      false,
    );
    expect(reviews.due('2026-12-14').find((entry) => entry.review.id === newer.id)?.overdue).toBe(
      true,
    );
    reviews.close(newer.id);
    expect(reviews.due(WEEK_END).map((entry) => entry.review.id)).toEqual([older.id]);
  });
});

describe('review update validation', () => {
  it('accepts a complete self report and normalizes values', () => {
    const { reviews } = setup();
    const review = reviews.prepare({ weekStart: WEEK_START });
    const updated = reviews.update(review.id, {
      timeReport: {
        source: 'self_report',
        investment_hours: 8,
        necessary_hours: 12,
        unnecessary_hours: 4,
        waste_hours: 3,
        investment_days_90plus: 3,
      },
      wins: ['  win one  '],
      errors: [validError()],
      solutions: [{ description: 'First 90m', kind: 'strategy_change', status: 'proposed' }],
    });
    expect(updated.timeReport).toEqual({
      source: 'self_report',
      investment_hours: 8,
      necessary_hours: 12,
      unnecessary_hours: 4,
      waste_hours: 3,
      investment_days_90plus: 3,
    });
    expect(updated.wins).toEqual(['win one']);
    expect(updated.errors[0]?.procrastination_cause).toBe('self_deception');
    expect(updated.solutions[0]?.status).toBe('proposed');
  });

  it('rejects malformed patches', () => {
    const { reviews } = setup();
    const review = reviews.prepare({ weekStart: WEEK_START });
    expect(() => reviews.update(review.id, {})).toThrow(ReviewValidationError);
    expect(() =>
      reviews.update(review.id, {
        timeReport: {
          source: 'self_report',
          investment_hours: -1,
          necessary_hours: 0,
          unnecessary_hours: 0,
          waste_hours: 0,
        },
      }),
    ).toThrow(ReviewValidationError);
    expect(() =>
      reviews.update(review.id, { wins: Array.from({ length: 11 }, () => 'w') }),
    ).toThrow(ReviewValidationError);
    expect(() =>
      reviews.update(review.id, {
        errors: [validError(), validError(), validError(), validError()],
      }),
    ).toThrow(ReviewValidationError);
    expect(() =>
      reviews.update(review.id, {
        solutions: [{ description: 'x', kind: 'nope', status: 'confirmed' } as never],
      }),
    ).toThrow(ReviewValidationError);
    expect(() => reviews.update(review.id, { nextMainObstacleId: 'missing' })).toThrow(
      ReviewValidationError,
    );
    expect(() => reviews.update(review.id, { nextMainObstacleId: true as never })).toThrow(
      ReviewValidationError,
    );
  });

  it('judges only due strategies and records dose-incomplete as not_due', () => {
    const { db, reviews } = setup();
    seedGoals(db);
    const review = reviews.prepare({ weekStart: WEEK_START });
    expect(() =>
      reviews.update(review.id, {
        thresholdJudgements: [{ strategy_id: 'unknown', status: 'valid' }],
      }),
    ).toThrow(ReviewValidationError);
    expect(() =>
      reviews.update(review.id, {
        thresholdJudgements: [{ strategy_id: 's2', status: 'valid' }],
      }),
    ).toThrow(ReviewValidationError);

    const judged = reviews.update(review.id, {
      thresholdJudgements: [
        { strategy_id: 's1', status: 'invalid', note: 'boundary still fuzzy' },
        { strategy_id: 's4', status: 'not_due' },
      ],
    });
    expect(judged.thresholdCheck.checks.find((check) => check.strategy_id === 's1')).toMatchObject({
      status: 'invalid',
      note: 'boundary still fuzzy',
    });
    expect(judged.thresholdCheck.checks.find((check) => check.strategy_id === 's4')).toMatchObject({
      status: 'not_due',
      reason: 'dose_incomplete',
    });
  });
});

describe('review close validation', () => {
  it('rejects incomplete attribution, missing action, proposed solutions, and pending checks', () => {
    const { db, reviews } = setup();
    seedGoals(db);
    const review = reviews.prepare({ weekStart: WEEK_START });

    reviews.update(review.id, {
      errors: [
        validError({
          attribution: { specific: true, temporary: false, changeable: true },
        }),
      ],
    });
    expect(() => reviews.close(review.id)).toThrow(ReviewValidationError);

    reviews.update(review.id, { errors: [validError({ procrastination_cause: null })] });
    expect(() => reviews.close(review.id)).toThrow(ReviewValidationError);

    reviews.update(review.id, {
      errors: [validError({ next_action: null })],
      solutions: [{ description: 'first 90m', kind: 'strategy_change', status: 'proposed' }],
    });
    expect(() => reviews.close(review.id)).toThrow(ReviewValidationError);

    reviews.update(review.id, {
      errors: [validError()],
      solutions: [
        { description: 'first 90m', kind: 'strategy_change', status: 'confirmed' },
        { description: 'second change', kind: 'obstacle_change', status: 'confirmed' },
      ],
    });
    expect(() => reviews.close(review.id)).toThrow(ReviewValidationError);

    reviews.update(review.id, {
      solutions: [{ description: 'first 90m', kind: 'strategy_change', status: 'confirmed' }],
    });
    expect(() => reviews.close(review.id)).toThrow(ReviewValidationError); // s1/s4 still due

    reviews.update(review.id, {
      thresholdJudgements: [
        { strategy_id: 's1', status: 'invalid' },
        { strategy_id: 's4', status: 'valid' },
      ],
    });
    const closed = reviews.close(review.id);
    expect(closed.status).toBe('closed');
    expect(closed.closedAt).not.toBeNull();
  });
});

describe('mistake book', () => {
  it('deduplicates by normalized cause and updates the existing record', () => {
    const { reviews, clock } = setup();
    const first = reviews.addMistake({
      type: 'careless',
      description: 'Picked easy task',
      cause: '  Chose   simple task ',
      categoryLabel: 'entry',
    });
    expect(first).toMatchObject({ deduplicated: false, upgradeSuggested: false });
    expect(first.mistake).toMatchObject({
      cause: 'Chose simple task',
      causeKey: 'chose simple task',
      occurrenceCount: 1,
      status: 'open',
    });
    clock.value += 1_000;
    const second = reviews.addMistake({
      type: 'careless',
      description: 'Picked easy task again',
      cause: 'chose simple task',
      eliminationAction: 'First 90m only the important task',
    });
    expect(second.deduplicated).toBe(true);
    expect(second.mistake.id).toBe(first.mistake.id);
    expect(second.mistake.occurrenceCount).toBe(2);
    expect(second.mistake.description).toBe('Picked easy task');
    expect(second.mistake.eliminationAction).toBe('First 90m only the important task');
    expect(second.mistake.lastSeen > first.mistake.lastSeen).toBe(true);

    clock.value += 1_000;
    const third = reviews.addMistake({
      type: 'careless',
      description: 'Picked easy task once more',
      cause: 'CHOSE SIMPLE TASK',
    });
    expect(third.mistake.occurrenceCount).toBe(3);
    expect(third.upgradeSuggested).toBe(true);
  });

  it('deduplicates across mistake types by cause and keeps the first type', () => {
    const { reviews } = setup();
    const first = reviews.addMistake({
      type: 'careless',
      description: 'Picked easy task',
      cause: 'Q3 not memorized',
    });
    const second = reviews.addMistake({
      type: 'unknown',
      description: 'Missed question 3',
      cause: 'q3   NOT memorized',
    });
    expect(second.deduplicated).toBe(true);
    expect(second.mistake.id).toBe(first.mistake.id);
    expect(second.mistake.type).toBe('careless');
    expect(second.mistake.occurrenceCount).toBe(2);
  });

  it('fills only blank dedupe fields and never overwrites user values', () => {
    const { reviews } = setup();
    reviews.addMistake({
      type: 'careless',
      description: 'first',
      cause: 'same cause',
      eliminationAction: 'Action A',
      categoryLabel: 'label A',
    });
    const second = reviews.addMistake({
      type: 'careless',
      description: 'second',
      cause: 'SAME CAUSE',
      eliminationAction: 'Action B',
      categoryLabel: 'label B',
    });
    expect(second.deduplicated).toBe(true);
    expect(second.mistake.eliminationAction).toBe('Action A');
    expect(second.mistake.categoryLabel).toBe('label A');

    reviews.addMistake({ type: 'unknown', description: 'blank', cause: 'other cause' });
    const filled = reviews.addMistake({
      type: 'unknown',
      description: 'filled',
      cause: 'other cause',
      eliminationAction: 'Action',
      categoryLabel: 'label',
    });
    expect(filled.mistake.eliminationAction).toBe('Action');
    expect(filled.mistake.categoryLabel).toBe('label');
  });

  it('starts a new record after elimination and filters lists', () => {
    const { reviews } = setup();
    const first = reviews.addMistake({
      type: 'unknown',
      description: 'Missed question 3',
      cause: 'Q3 not memorized',
    });
    reviews.updateMistake(first.mistake.id, {
      status: 'eliminated',
      eliminationAction: 'Drill q3',
    });
    const again = reviews.addMistake({
      type: 'unknown',
      description: 'Missed question 3',
      cause: 'q3 not memorized',
    });
    expect(again.deduplicated).toBe(false);
    expect(again.mistake.id).not.toBe(first.mistake.id);

    expect(reviews.listMistakes({ status: 'open' }).map((m) => m.id)).toEqual([again.mistake.id]);
    expect(reviews.listMistakes({ type: 'careless' })).toEqual([]);
    expect(() => reviews.listMistakes({ limit: 0 })).toThrow(ReviewValidationError);
    expect(() => reviews.listMistakes({ limit: 201 })).toThrow(ReviewValidationError);
  });

  it('validates updates and upgraded/eliminated preconditions', () => {
    const { reviews } = setup();
    const added = reviews.addMistake({
      type: 'careless',
      description: 'Late start',
      cause: 'Started after lunch',
    });
    const id = added.mistake.id;
    expect(() => reviews.updateMistake(id, {})).toThrow(ReviewValidationError);
    expect(() => reviews.updateMistake(id, { status: 'upgraded' })).toThrow(ReviewValidationError);
    expect(() => reviews.updateMistake(id, { status: 'eliminated' })).toThrow(
      ReviewValidationError,
    );
    expect(() => reviews.updateMistake('missing', { description: 'x' })).toThrow(
      ReviewNotFoundError,
    );

    const upgraded = reviews.updateMistake(id, {
      status: 'upgraded',
      upgradedRuleRef: 'memory-rule-1',
    });
    expect(upgraded).toMatchObject({ status: 'upgraded', upgradedRuleRef: 'memory-rule-1' });

    reviews.addMistake({
      type: 'careless',
      description: 'Clash source',
      cause: 'Started after lunch',
    });
    const other = reviews.addMistake({
      type: 'careless',
      description: 'Other',
      cause: 'Different cause',
    });
    expect(() => reviews.updateMistake(other.mistake.id, { cause: 'Started after lunch' })).toThrow(
      ReviewValidationError,
    );
  });

  it('validates the effective state when clearing fields or reopening', () => {
    const { reviews } = setup();
    const eliminated = reviews.addMistake({
      type: 'unknown',
      description: 'Missed question 3',
      cause: 'Q3 not memorized',
    });
    reviews.updateMistake(eliminated.mistake.id, {
      status: 'eliminated',
      eliminationAction: 'Drill q3',
    });
    expect(() => reviews.updateMistake(eliminated.mistake.id, { eliminationAction: null })).toThrow(
      ReviewValidationError,
    );

    const upgraded = reviews.addMistake({
      type: 'careless',
      description: 'Late start',
      cause: 'Started after lunch',
    });
    reviews.updateMistake(upgraded.mistake.id, {
      status: 'upgraded',
      upgradedRuleRef: 'memory-rule-1',
    });
    expect(() => reviews.updateMistake(upgraded.mistake.id, { upgradedRuleRef: null })).toThrow(
      ReviewValidationError,
    );

    const reopenable = reviews.addMistake({
      type: 'careless',
      description: 'Clash source',
      cause: 'Repeated cause',
    });
    reviews.updateMistake(reopenable.mistake.id, {
      status: 'eliminated',
      eliminationAction: 'Fix it',
    });
    reviews.addMistake({
      type: 'careless',
      description: 'Now open again',
      cause: 'repeated   CAUSE',
    });
    expect(() => reviews.updateMistake(reopenable.mistake.id, { status: 'open' })).toThrow(
      ReviewValidationError,
    );
  });
});

describe('review stats', () => {
  it('aggregates review statuses and the global mistake book', () => {
    const { reviews } = setup();
    const closed = reviews.prepare({ weekStart: '2026-11-21' });
    reviews.close(closed.id);
    const skipped = reviews.prepare({ weekStart: '2026-11-28' });
    reviews.skip(skipped.id, 'travel');
    reviews.prepare({ weekStart: WEEK_START });
    reviews.addMistake({ type: 'careless', description: 'one', cause: 'cause one' });
    reviews.addMistake({ type: 'careless', description: 'two', cause: 'cause two' });

    const stats = reviews.stats('2026-11-21', WEEK_START);
    expect(stats.reviews).toEqual({
      total: 3,
      draft: 1,
      sent: 0,
      in_progress: 0,
      closed: 1,
      skipped: 1,
      closed_rate: 0.333,
    });
    expect(stats.mistakes).toEqual({
      total: 2,
      open: 2,
      eliminated: 0,
      upgraded: 0,
      high_occurrence: 0,
      by_type: { careless: 2, others_wrong: 0, unknown: 0, others_right: 0 },
    });
    expect(() => reviews.stats('2026-12-05', '2026-11-21')).toThrow(ReviewValidationError);
  });
});
