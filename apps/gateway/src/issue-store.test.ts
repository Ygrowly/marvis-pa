import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { SqliteDispatchRepository } from './dispatch-store.js';
import {
  type AddIssueSolutionInput,
  IssueNotFoundError,
  IssueStateError,
  IssueValidationError,
  SqliteIssueRepository,
} from './issue-store.js';

const NOW = new Date(2026, 11, 8, 9, 0, 0).getTime();
const dbs: DatabaseSync[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

interface Setup {
  readonly db: DatabaseSync;
  readonly dispatch: SqliteDispatchRepository;
  readonly issues: SqliteIssueRepository;
  readonly clock: { value: number };
}

function setup(): Setup {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  const clock = { value: NOW };
  const dispatch = new SqliteDispatchRepository(db, { now: () => clock.value });
  const issues = new SqliteIssueRepository(db, dispatch, { now: () => clock.value });
  return { db, dispatch, issues, clock };
}

function solution(index: number): AddIssueSolutionInput {
  return {
    description: `Solution ${index}`,
    firstStep: `First step ${index}`,
    expectedEffect: `Effect ${index}`,
    cost: `Cost ${index}`,
    successSignal: `Signal ${index}`,
    ruledOutIfFail: `Ruled out ${index}`,
  };
}

function createIssue(
  issues: SqliteIssueRepository,
  overrides: Partial<{
    title: string;
    sourceType: 'review' | 'dispatch' | 'user' | 'mastery';
    sourceRef: string;
    evidenceRefs: readonly string[];
  }> = {},
) {
  return issues.create({
    title: overrides.title ?? '面试被追问项目分工时卡壳',
    sourceType: overrides.sourceType ?? 'user',
    sourceRef: overrides.sourceRef ?? 'cli',
    ...(overrides.evidenceRefs === undefined ? {} : { evidenceRefs: overrides.evidenceRefs }),
  });
}

function diagnoseSimple(issues: SqliteIssueRepository, id: string, extra = {}) {
  return issues.diagnose(id, {
    triage: 'other',
    attribution: { specific: true, temporary: true, changeable: true },
    procrastinationCause: 'self_deception',
    note: 'Triage note',
    ...extra,
  });
}

function select(
  issues: SqliteIssueRepository,
  id: string,
  solutionId: string,
  date = '2026-12-15',
) {
  return issues.selectSolution(id, solutionId, {
    successCondition: 'Two of three mock answers stay under 30 seconds',
    followUpAt: date,
    dose: '7 days, 3 attempts',
  });
}

describe('issue creation and dedupe', () => {
  it('deduplicates active titles by normalized key and merges evidence', () => {
    const { issues, clock } = setup();
    const first = createIssue(issues, { evidenceRefs: ['review:1'] });
    expect(first.deduplicated).toBe(false);
    expect(first.issue).toMatchObject({
      titleKey: '面试被追问项目分工时卡壳',
      occurrenceCount: 1,
      isComplex: false,
      isStuck: false,
      status: 'open',
      evidenceRefs: ['review:1'],
    });

    clock.value += 1_000;
    const second = createIssue(issues, {
      title: '  面试被追问项目分工时卡壳  ',
      evidenceRefs: ['review:2', 'review:1'],
    });
    expect(second.deduplicated).toBe(true);
    expect(second.issue.id).toBe(first.issue.id);
    expect(second.issue.occurrenceCount).toBe(2);
    expect(second.issue.isComplex).toBe(true);
    expect(second.issue.evidenceRefs).toEqual(['review:1', 'review:2']);
    expect(second.issue.lastSeen > first.issue.lastSeen).toBe(true);
  });

  it('allows a new issue after a terminal one and rejects trait titles', () => {
    const { issues } = setup();
    const first = createIssue(issues);
    issues.close(first.issue.id, { outcome: 'dropped', note: 'Not reproducible' });
    const second = createIssue(issues);
    expect(second.deduplicated).toBe(false);
    expect(second.issue.id).not.toBe(first.issue.id);

    expect(() => createIssue(issues, { title: '我这个人就是不行' })).toThrow(IssueValidationError);
    expect(() => createIssue(issues, { sourceType: 'nope' as never })).toThrow(
      IssueValidationError,
    );
    expect(() => createIssue(issues, { sourceRef: '  ' })).toThrow(IssueValidationError);
    expect(() => issues.get('missing')).toThrow(IssueNotFoundError);
  });
});

describe('issue lifecycle', () => {
  it('runs diagnose → solutions → experiment → follow-up → resolve', () => {
    const { issues, dispatch, clock } = setup();
    const created = createIssue(issues).issue;
    const diagnosed = diagnoseSimple(issues, created.id);
    expect(diagnosed.status).toBe('diagnosing');
    expect(diagnosed.diagnosis).toMatchObject({
      triage: 'other',
      procrastinationCause: 'self_deception',
    });

    const solutions = issues.addSolutions(created.id, [solution(1), solution(2), solution(3)]);
    expect(solutions).toHaveLength(3);
    expect(solutions[0]).toMatchObject({ status: 'proposed', dose: null });

    const experimenting = select(issues, created.id, solutions[0]!.id);
    expect(experimenting.status).toBe('experimenting');
    expect(experimenting.currentSolutionId).toBe(solutions[0]!.id);
    expect(experimenting.successCondition).not.toBeNull();
    expect(experimenting.followUpAt).toBe('2026-12-15');
    expect(issues.listSolutions(created.id)[0]).toMatchObject({
      status: 'trying',
      dose: '7 days, 3 attempts',
      followUpAt: '2026-12-15',
    });

    const item = issues.schedule(created.id, {
      estimatedMinutes: 20,
      prewrittenObstacle: 'Talking about boundaries drifts',
    });
    expect(item).toMatchObject({
      issueId: created.id,
      status: 'pool',
      category: 'project',
      estimatedMinutes: 20,
    });
    expect(item.description).toBe('Solution 1');
    expect(dispatch.listItems({ status: 'pool' }).map((entry) => entry.id)).toEqual([item.id]);

    expect(() =>
      issues.schedule(created.id, {
        estimatedMinutes: 2000,
        prewrittenObstacle: 'Too long',
      }),
    ).toThrow(IssueValidationError);
    issues.schedule(created.id, {
      estimatedMinutes: 20,
      prewrittenObstacle: 'Talking about boundaries drifts',
    });
    issues.schedule(created.id, {
      estimatedMinutes: 20,
      prewrittenObstacle: 'Talking about boundaries drifts',
    });
    const plan = dispatch.generatePlan({ date: '2026-12-08' });
    expect(plan).not.toBeNull();
    expect(plan?.items.filter((entry) => entry.issueId === created.id)).toHaveLength(1);

    clock.value += 1_000;
    const continued = issues.followUp(created.id, {
      outcome: 'continue',
      note: 'Dose not complete',
      followUpAt: '2026-12-18',
    });
    expect(continued.status).toBe('experimenting');
    expect(continued.followUpAt).toBe('2026-12-18');
    expect(continued.followUps).toHaveLength(1);
    expect(continued.followUps[0]).toMatchObject({
      outcome: 'continue',
      solutionId: solutions[0]!.id,
    });
    expect(() =>
      issues.followUp(created.id, {
        outcome: 'continue',
        note: 'Again',
        followUpAt: '2026-12-20',
      }),
    ).toThrow(IssueValidationError);

    const next = issues.followUp(created.id, {
      outcome: 'next_solution',
      note: 'Ruled out: the script did not survive follow-up questions',
    });
    expect(next.status).toBe('diagnosing');
    expect(next.currentSolutionId).toBeNull();
    expect(issues.listSolutions(created.id)[0]).toMatchObject({
      status: 'ruled_out',
      resultNote: 'Ruled out: the script did not survive follow-up questions',
    });

    const second = select(issues, created.id, solutions[1]!.id, '2026-12-20');
    expect(second.status).toBe('experimenting');
    const resolved = issues.followUp(created.id, {
      outcome: 'resolved',
      note: 'Two mock answers stayed under 30 seconds',
      evidenceRefs: ['dispatch:item-1'],
    });
    expect(resolved.status).toBe('resolved');
    expect(resolved.resolvedAt).not.toBeNull();
    expect(resolved.resolutionNote).toBe('Two mock answers stayed under 30 seconds');
    expect(resolved.evidenceRefs).toContain('dispatch:item-1');
    expect(issues.listSolutions(created.id)[1]).toMatchObject({
      status: 'worked',
      resultNote: 'Two mock answers stayed under 30 seconds',
    });
    expect(() => issues.diagnose(created.id, { triage: 'other' })).toThrow(IssueStateError);
    expect(() => issues.close(created.id, { outcome: 'dropped', note: 'x' })).toThrow(
      IssueStateError,
    );
  });

  it('rejects illegal transitions and missing solutions', () => {
    const { issues } = setup();
    const created = createIssue(issues).issue;
    expect(() => issues.addSolutions(created.id, [solution(1)])).toThrow(IssueStateError);
    expect(() =>
      issues.selectSolution(created.id, 'missing', {
        successCondition: 'x',
        followUpAt: '2026-12-15',
        dose: '7 days',
      }),
    ).toThrow(IssueStateError);

    diagnoseSimple(issues, created.id);
    const solutions = issues.addSolutions(created.id, [solution(1)]);
    expect(() => issues.followUp(created.id, { outcome: 'resolved', note: 'x' })).toThrow(
      IssueStateError,
    );
    expect(() =>
      issues.schedule(created.id, { estimatedMinutes: 10, prewrittenObstacle: 'x' }),
    ).toThrow(IssueStateError);
    expect(() =>
      issues.selectSolution(created.id, 'missing', {
        successCondition: 'x',
        followUpAt: '2026-12-15',
        dose: '7 days',
      }),
    ).toThrow(IssueNotFoundError);

    const other = createIssue(issues, { title: '另一个问题' }).issue;
    diagnoseSimple(issues, other.id);
    const otherSolutions = issues.addSolutions(other.id, [solution(2)]);
    expect(() =>
      issues.selectSolution(created.id, otherSolutions[0]!.id, {
        successCondition: 'x',
        followUpAt: '2026-12-15',
        dose: '7 days',
      }),
    ).toThrow(IssueValidationError);

    select(issues, created.id, solutions[0]!.id);
    expect(() => select(issues, created.id, solutions[0]!.id)).toThrow(IssueStateError);
    expect(() => issues.addSolutions(created.id, [solution(3)])).toThrow(IssueStateError);
  });
});

describe('AQAL and solution pool', () => {
  it('requires four quadrants for complex issues before experimenting', () => {
    const { issues } = setup();
    const first = createIssue(issues).issue;
    createIssue(issues);
    const issue = issues.get(first.id);
    expect(issue.isComplex).toBe(true);
    expect(() => diagnoseSimple(issues, issue.id, { isComplex: false })).toThrow(
      IssueValidationError,
    );
    diagnoseSimple(issues, issue.id);
    const solutions = issues.addSolutions(issue.id, [solution(1)]);
    expect(() => select(issues, issue.id, solutions[0]!.id)).toThrow(IssueValidationError);

    expect(() =>
      issues.diagnose(issue.id, {
        rootCauses: {
          quadrants: [
            { quadrant: 'inner', cause: 'Fear of being exposed', evidence: null, actionable: true },
            {
              quadrant: 'behavior',
              cause: 'No 30-second script',
              evidence: null,
              actionable: true,
            },
            { quadrant: 'culture', cause: 'Peer comparison', evidence: null, actionable: false },
          ],
          main: 'behavior',
        },
      }),
    ).toThrow(IssueValidationError);

    expect(() =>
      issues.diagnose(issue.id, {
        rootCauses: {
          quadrants: [
            { quadrant: 'inner', cause: 'x', evidence: null, actionable: 'yes' },
            { quadrant: 'behavior', cause: 'x', evidence: null, actionable: true },
            { quadrant: 'culture', cause: 'x', evidence: null, actionable: true },
            { quadrant: 'system', cause: 'x', evidence: null, actionable: true },
          ],
          main: 'inner',
        } as never,
      }),
    ).toThrow(IssueValidationError);
    expect(() =>
      issues.diagnose(issue.id, {
        rootCauses: {
          quadrants: [null, null, null, null],
          main: 'inner',
        } as never,
      }),
    ).toThrow(IssueValidationError);

    const roots = {
      quadrants: [
        { quadrant: 'inner', cause: 'Fear of being exposed', evidence: null, actionable: true },
        { quadrant: 'behavior', cause: 'No 30-second script', evidence: null, actionable: true },
        { quadrant: 'culture', cause: 'Peer comparison', evidence: null, actionable: false },
        {
          quadrant: 'system',
          cause: 'Interviewers probe boundaries',
          evidence: null,
          actionable: false,
        },
      ],
      main: 'behavior',
    } as const;
    const diagnosed = issues.diagnose(issue.id, { rootCauses: roots });
    expect(diagnosed.rootCauses?.main).toBe('behavior');
    expect(select(issues, issue.id, solutions[0]!.id).status).toBe('experimenting');
  });

  it('enforces unstuck and stuck solution pool sizes', () => {
    const { issues } = setup();
    const unstuck = createIssue(issues).issue;
    diagnoseSimple(issues, unstuck.id);
    expect(() => issues.addSolutions(unstuck.id, [1, 2, 3, 4].map(solution))).toThrow(
      IssueValidationError,
    );

    const stuck = createIssue(issues, { title: '另一个问题' }).issue;
    issues.diagnose(stuck.id, { triage: 'other', isStuck: true });
    const four = issues.addSolutions(stuck.id, [1, 2, 3, 4].map(solution));
    expect(() => select(issues, stuck.id, four[0]!.id)).toThrow(IssueValidationError);
    issues.addSolutions(stuck.id, [solution(5)]);
    expect(select(issues, stuck.id, four[0]!.id).status).toBe('experimenting');
  });
});

describe('follow-up rules', () => {
  it('allows continue once and auto-marks stuck after two ruled-out solutions', () => {
    const { issues } = setup();
    const created = createIssue(issues).issue;
    diagnoseSimple(issues, created.id);
    const solutions = issues.addSolutions(created.id, [1, 2, 3].map(solution));
    select(issues, created.id, solutions[0]!.id);

    expect(() => issues.followUp(created.id, { outcome: 'resolved', note: 'Done' })).toThrow(
      IssueValidationError,
    );

    issues.followUp(created.id, {
      outcome: 'continue',
      note: 'Dose not complete',
      followUpAt: '2026-12-18',
    });
    expect(() =>
      issues.followUp(created.id, {
        outcome: 'continue',
        note: 'Again',
        followUpAt: '2026-12-20',
      }),
    ).toThrow(IssueValidationError);

    issues.followUp(created.id, { outcome: 'next_solution', note: 'Ruled out A' });
    select(issues, created.id, solutions[1]!.id, '2026-12-22');
    issues.followUp(created.id, { outcome: 'next_solution', note: 'Ruled out B' });
    expect(issues.get(created.id).isStuck).toBe(true);
    expect(() => select(issues, created.id, solutions[2]!.id, '2026-12-25')).toThrow(
      IssueValidationError,
    );
  });

  it('requires new evidence when resolving, even if the issue was created with evidence', () => {
    const { issues } = setup();
    const created = createIssue(issues, { evidenceRefs: ['review:old'] }).issue;
    diagnoseSimple(issues, created.id);
    const first = issues.addSolutions(created.id, [solution(1)])[0]!;
    select(issues, created.id, first.id);
    expect(() => issues.followUp(created.id, { outcome: 'resolved', note: 'Done' })).toThrow(
      IssueValidationError,
    );
    const resolved = issues.followUp(created.id, {
      outcome: 'resolved',
      note: 'Done',
      evidenceRefs: ['dispatch:new'],
    });
    expect(resolved.status).toBe('resolved');

    const second = createIssue(issues, {
      title: '另一个问题',
      evidenceRefs: ['review:old'],
    }).issue;
    diagnoseSimple(issues, second.id);
    const candidate = issues.addSolutions(second.id, [solution(2)])[0]!;
    select(issues, second.id, candidate.id);
    expect(() => issues.close(second.id, { outcome: 'resolved', note: 'Done' })).toThrow(
      IssueValidationError,
    );
  });
});

describe('close rules', () => {
  it('enforces resolved evidence and terminal immutability', () => {
    const { issues } = setup();
    const open = createIssue(issues).issue;
    expect(() =>
      issues.close(open.id, { outcome: 'resolved', note: 'Done', evidenceRefs: ['e'] }),
    ).toThrow(IssueStateError);
    expect(() => issues.close(open.id, { outcome: 'dropped', note: '  ' })).toThrow(
      IssueValidationError,
    );
    const dropped = issues.close(open.id, { outcome: 'dropped', note: 'Not reproducible' });
    expect(dropped.status).toBe('dropped');
    expect(() => issues.close(open.id, { outcome: 'dropped', note: 'Again' })).toThrow(
      IssueStateError,
    );

    const experiment = createIssue(issues, { title: '另一个问题' }).issue;
    diagnoseSimple(issues, experiment.id);
    const candidate = issues.addSolutions(experiment.id, [solution(1)])[0]!;
    select(issues, experiment.id, candidate.id);
    expect(() => issues.close(experiment.id, { outcome: 'resolved', note: 'Done' })).toThrow(
      IssueValidationError,
    );
    const resolved = issues.close(experiment.id, {
      outcome: 'resolved',
      note: 'Done',
      evidenceRefs: ['dispatch:1'],
    });
    expect(resolved.status).toBe('resolved');
    expect(resolved.resolvedAt).not.toBeNull();
    expect(issues.listSolutions(experiment.id)[0]).toMatchObject({ status: 'worked' });
    expect(() => issues.close(experiment.id, { outcome: 'escalated', note: 'x' })).toThrow(
      IssueStateError,
    );

    const escalatedIssue = createIssue(issues, { title: '第三个问题' }).issue;
    diagnoseSimple(issues, escalatedIssue.id);
    const escalated = issues.close(escalatedIssue.id, {
      outcome: 'escalated',
      note: 'Needs coach-goals',
    });
    expect(escalated.status).toBe('escalated');
    expect(escalated.resolutionNote).toBe('Needs coach-goals');
  });
});

describe('due and stats', () => {
  it('lists due experiments and summarizes issue/solution counts', () => {
    const { issues, clock } = setup();
    const created = createIssue(issues, {
      sourceType: 'review',
      sourceRef: 'review:1',
    }).issue;
    diagnoseSimple(issues, created.id);
    const candidate = issues.addSolutions(created.id, [solution(1)])[0]!;
    select(issues, created.id, candidate.id, '2026-12-15');

    expect(issues.due('2026-12-14')).toEqual([]);
    const due = issues.due('2026-12-15');
    expect(due).toHaveLength(1);
    expect(due[0]?.overdue).toBe(false);
    expect(issues.due('2026-12-16')[0]?.overdue).toBe(true);

    const stats = issues.stats('2026-12-01', '2026-12-31');
    expect(stats.issues).toMatchObject({
      total: 1,
      experimenting: 1,
      complex: 0,
      stuck: 0,
    });
    expect(stats.solutions).toMatchObject({ total: 1, trying: 1 });
    expect(stats.by_source.review).toBe(1);

    clock.value += 3 * 86_400_000;
    const resolved = issues.followUp(created.id, {
      outcome: 'resolved',
      note: 'Done',
      evidenceRefs: ['dispatch:1'],
    });
    expect(resolved.status).toBe('resolved');
    const after = issues.stats('2026-12-01', '2026-12-31');
    expect(after.issues).toMatchObject({ total: 1, resolved: 1 });
    expect(after.solutions.worked).toBe(1);
    expect(after.issues.average_survival_days).toBe(3);

    // A just-after-midnight issue must count on that local day even when its
    // UTC timestamp falls on the previous day.
    clock.value = new Date(2026, 11, 9, 0, 30, 0).getTime();
    createIssue(issues, { title: '跨时区统计', sourceType: 'user', sourceRef: 'cli' });
    const boundary = issues.stats('2026-12-09', '2026-12-09');
    expect(boundary.issues.total).toBe(1);
  });
});
