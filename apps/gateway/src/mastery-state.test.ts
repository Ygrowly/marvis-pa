import { describe, expect, it } from 'vitest';
import {
  applyContest,
  applyEvidence,
  type MasteryEvidenceSummary,
  type MasteryProfileDefinition,
  MasteryValidationError,
  nextRecheckIntervalDays,
  parseProfileDefinition,
  previousStage,
} from './mastery-state.js';

const NOW = new Date('2026-12-05T00:00:00.000Z');

const TECHNICAL: MasteryProfileDefinition = parseProfileDefinition({
  required: ['K2', 'K3', 'K4'],
  e1: {
    question_modes: { K1: ['explain'], K2: ['predict', 'find_error', 'apply'] },
    coverage: 'all_key_points',
    pass_rule: 'core_all_pass && score >= 0.8',
    rubric: { 准确性: 0.4, 完整性: 0.3, '迁移/应用': 0.3 },
  },
  e2: { artifact_types: ['code'], verify: 'tests_or_review' },
  e3: { evidence_types: ['interview_feedback'], verify: 'record_and_reflect' },
  recheck: { intervals_days: [7, 14, 30], on_fail: 'drop_one_stage', fail_interval_days: 3 },
});

function evidence(
  stage: MasteryEvidenceSummary['stage'],
  evidenceType: MasteryEvidenceSummary['evidenceType'],
  overrides: Partial<MasteryEvidenceSummary> = {},
): MasteryEvidenceSummary {
  return {
    stage,
    evidenceType,
    passed: true,
    contested: false,
    checkedAt: NOW.toISOString(),
    ...overrides,
  };
}

const LEARNING = {
  currentStage: 'K0' as const,
  status: 'learning' as const,
  nextCheckAt: null,
  lastCheckedAt: null,
};

describe('parseProfileDefinition', () => {
  it('accepts the four template shapes', () => {
    expect(TECHNICAL.required).toEqual(['K2', 'K3', 'K4']);
    expect(TECHNICAL.e1.rubric['迁移/应用']).toBe(0.3);
  });

  it('rejects an empty required set', () => {
    expect(() => parseProfileDefinition({ ...validRaw(), required: [] })).toThrow(
      MasteryValidationError,
    );
  });

  it('rejects K0 as a required stage', () => {
    expect(() => parseProfileDefinition({ ...validRaw(), required: ['K0'] })).toThrow(
      MasteryValidationError,
    );
  });

  it('rejects duplicate required stages', () => {
    expect(() => parseProfileDefinition({ ...validRaw(), required: ['K2', 'K2'] })).toThrow(
      MasteryValidationError,
    );
  });

  it('rejects rubric weights that do not sum to 1', () => {
    const raw = validRaw();
    raw.e1.rubric = { 准确性: 0.5, 完整性: 0.5, '迁移/应用': 0.5 };
    expect(() => parseProfileDefinition(raw)).toThrow(/sum to 1/);
  });

  it('rejects unsorted recheck intervals', () => {
    const raw = validRaw();
    raw.recheck.intervals_days = [14, 7];
    expect(() => parseProfileDefinition(raw)).toThrow(/strictly increasing/);
  });

  it('rejects unknown fields', () => {
    expect(() => parseProfileDefinition({ ...validRaw(), extra: true })).toThrow(/unknown/);
  });
});

describe('applyEvidence', () => {
  it('advances K1 and K2 through closed-book passes but stays learning', () => {
    const k1 = evidence('K1', 'closed_book');
    const afterK1 = applyEvidence({
      state: LEARNING,
      profile: TECHNICAL,
      allEvidence: [k1],
      appended: k1,
      now: NOW,
    });
    expect(afterK1).toMatchObject({ currentStage: 'K1', status: 'learning', nextCheckAt: null });

    const k2 = evidence('K2', 'closed_book');
    const afterK2 = applyEvidence({
      state: afterK1,
      profile: TECHNICAL,
      allEvidence: [k1, k2],
      appended: k2,
      now: NOW,
    });
    expect(afterK2).toMatchObject({
      currentStage: 'K2',
      status: 'learning',
      nextCheckAt: null,
      lastCheckedAt: NOW.toISOString(),
    });
  });

  it('requires the highest required stage before mastered', () => {
    const k2 = evidence('K2', 'closed_book');
    const k3 = evidence('K3', 'artifact');
    const afterK3 = applyEvidence({
      state: { ...LEARNING, currentStage: 'K2' },
      profile: TECHNICAL,
      allEvidence: [k2, k3],
      appended: k3,
      now: NOW,
    });
    expect(afterK3).toMatchObject({ currentStage: 'K3', status: 'learning' });

    const k4 = evidence('K4', 'external');
    const afterK4 = applyEvidence({
      state: afterK3,
      profile: TECHNICAL,
      allEvidence: [k2, k3, k4],
      appended: k4,
      now: NOW,
    });
    expect(afterK4.status).toBe('mastered');
    expect(afterK4.nextCheckAt).toBe('2026-12-12T00:00:00.000Z');
  });

  it('demotes one stage and retries in 3 days after a failed recheck', () => {
    const failed = evidence('K2', 'closed_book', { passed: false });
    const after = applyEvidence({
      state: {
        currentStage: 'K4',
        status: 'mastered',
        nextCheckAt: '2026-12-12T00:00:00.000Z',
        lastCheckedAt: '2026-12-05T00:00:00.000Z',
      },
      profile: TECHNICAL,
      allEvidence: [failed],
      appended: failed,
      now: NOW,
    });
    expect(after).toEqual({
      currentStage: 'K3',
      status: 'regressed',
      nextCheckAt: '2026-12-08T00:00:00.000Z',
      lastCheckedAt: NOW.toISOString(),
    });
  });

  it('stays learning when a first check fails', () => {
    const failed = evidence('K2', 'closed_book', { passed: false });
    const after = applyEvidence({
      state: LEARNING,
      profile: TECHNICAL,
      allEvidence: [failed],
      appended: failed,
      now: NOW,
    });
    expect(after).toMatchObject({ currentStage: 'K0', status: 'learning', nextCheckAt: null });
  });

  it('does not clear contest or regression through artifact evidence', () => {
    const artifact = evidence('K3', 'artifact');
    for (const status of ['contested', 'regressed'] as const) {
      const after = applyEvidence({
        state: {
          currentStage: 'K2',
          status,
          nextCheckAt: '2026-12-08T00:00:00.000Z',
          lastCheckedAt: null,
        },
        profile: TECHNICAL,
        allEvidence: [artifact],
        appended: artifact,
        now: NOW,
      });
      expect(after.status).toBe(status);
      expect(after.currentStage).toBe('K3');
    }
  });

  it('restores mastery from untouched evidence after a passed recheck', () => {
    const k2 = evidence('K2', 'closed_book');
    const k3 = evidence('K3', 'artifact');
    const k4 = evidence('K4', 'external');
    const failed = evidence('K2', 'closed_book', { passed: false });
    const recheck = evidence('K2', 'closed_book');
    const after = applyEvidence({
      state: {
        currentStage: 'K3',
        status: 'regressed',
        nextCheckAt: '2026-12-08T00:00:00.000Z',
        lastCheckedAt: NOW.toISOString(),
      },
      profile: TECHNICAL,
      allEvidence: [k2, k3, k4, failed, recheck],
      appended: recheck,
      now: NOW,
    });
    expect(after.status).toBe('mastered');
    expect(after.currentStage).toBe('K4');
    expect(after.nextCheckAt).toBe('2026-12-12T00:00:00.000Z');
  });

  it('starts at 7 days on first mastery regardless of learning checks', () => {
    const k1 = evidence('K1', 'closed_book');
    const k2 = evidence('K2', 'closed_book');
    const k3 = evidence('K3', 'artifact');
    const k4 = evidence('K4', 'external');
    const recheck = evidence('K2', 'closed_book');
    const after = applyEvidence({
      state: {
        currentStage: 'K3',
        status: 'learning',
        nextCheckAt: null,
        lastCheckedAt: NOW.toISOString(),
      },
      profile: TECHNICAL,
      allEvidence: [k1, k2, k3, k4, recheck],
      appended: recheck,
      now: NOW,
    });
    expect(after.status).toBe('mastered');
    expect(after.nextCheckAt).toBe('2026-12-12T00:00:00.000Z');
  });

  it('anchors the recheck cadence when artifact and external reach mastery first', () => {
    const interview = parseProfileDefinition({
      required: ['K3', 'K4'],
      e1: {
        question_modes: { K1: ['explain'], K2: ['predict', 'find_error', 'apply'] },
        coverage: 'all_key_points',
        pass_rule: 'core_all_pass && score >= 0.8',
        rubric: { 准确性: 0.4, 完整性: 0.3, '迁移/应用': 0.3 },
      },
      e2: { artifact_types: ['project'], verify: 'tests_or_review' },
      e3: { evidence_types: ['interview_feedback'], verify: 'record_and_reflect' },
      recheck: { intervals_days: [7, 14, 30], on_fail: 'drop_one_stage', fail_interval_days: 3 },
    });
    const k3 = evidence('K3', 'artifact');
    const k4 = evidence('K4', 'external');
    const mastered = applyEvidence({
      state: LEARNING,
      profile: interview,
      allEvidence: [k3, k4],
      appended: k4,
      now: NOW,
    });
    expect(mastered).toMatchObject({
      currentStage: 'K4',
      status: 'mastered',
      lastCheckedAt: NOW.toISOString(),
      nextCheckAt: '2026-12-12T00:00:00.000Z',
    });

    // A stale learning-check timestamp must not become the recheck anchor.
    const stale = applyEvidence({
      state: {
        ...LEARNING,
        currentStage: 'K3',
        lastCheckedAt: '2026-11-01T00:00:00.000Z',
      },
      profile: interview,
      allEvidence: [k3, k4],
      appended: k4,
      now: NOW,
    });
    expect(stale.lastCheckedAt).toBe(NOW.toISOString());

    const recheckAt = new Date('2026-12-12T00:00:00.000Z');
    const recheck = evidence('K2', 'closed_book', { checkedAt: recheckAt.toISOString() });
    const after = applyEvidence({
      state: mastered,
      profile: interview,
      allEvidence: [k3, k4, recheck],
      appended: recheck,
      now: recheckAt,
    });
    expect(after.nextCheckAt).toBe('2026-12-26T00:00:00.000Z');
  });

  it('advances 7 -> 14 -> 30 -> 30 from the previous schedule', () => {
    const mastered = (lastCheckedAt: string, nextCheckAt: string) => ({
      currentStage: 'K4' as const,
      status: 'mastered' as const,
      lastCheckedAt,
      nextCheckAt,
    });
    expect(
      nextRecheckIntervalDays(
        mastered('2026-12-05T00:00:00.000Z', '2026-12-12T00:00:00.000Z'),
        TECHNICAL,
      ),
    ).toBe(14);
    expect(
      nextRecheckIntervalDays(
        mastered('2026-12-12T00:00:00.000Z', '2026-12-26T00:00:00.000Z'),
        TECHNICAL,
      ),
    ).toBe(30);
    expect(
      nextRecheckIntervalDays(
        mastered('2026-12-26T00:00:00.000Z', '2027-01-25T00:00:00.000Z'),
        TECHNICAL,
      ),
    ).toBe(30);
  });

  it('restarts at 7 days after a regression', () => {
    expect(
      nextRecheckIntervalDays(
        {
          currentStage: 'K3',
          status: 'regressed',
          lastCheckedAt: '2026-12-05T00:00:00.000Z',
          nextCheckAt: '2026-12-08T00:00:00.000Z',
        },
        TECHNICAL,
      ),
    ).toBe(7);
  });

  it('keeps demoting on repeated failed rechecks', () => {
    const failed = evidence('K2', 'closed_book', { passed: false });
    const after = applyEvidence({
      state: {
        currentStage: 'K3',
        status: 'regressed',
        nextCheckAt: '2026-12-08T00:00:00.000Z',
        lastCheckedAt: '2026-12-05T00:00:00.000Z',
      },
      profile: TECHNICAL,
      allEvidence: [failed],
      appended: failed,
      now: NOW,
    });
    expect(after).toEqual({
      currentStage: 'K2',
      status: 'regressed',
      nextCheckAt: '2026-12-08T00:00:00.000Z',
      lastCheckedAt: NOW.toISOString(),
    });
  });
});

describe('applyContest', () => {
  it('drops current stage when the only K3 evidence is contested', () => {
    const k3: MasteryEvidenceSummary = {
      ...evidence('K3', 'artifact'),
      contested: true,
    };
    const after = applyContest({
      state: {
        currentStage: 'K4',
        status: 'mastered',
        nextCheckAt: '2026-12-12T00:00:00.000Z',
        lastCheckedAt: null,
      },
      profile: TECHNICAL,
      allEvidence: [evidence('K2', 'closed_book'), k3],
      now: NOW,
    });
    expect(after).toEqual({
      currentStage: 'K2',
      status: 'contested',
      nextCheckAt: '2026-12-08T00:00:00.000Z',
      lastCheckedAt: null,
    });
  });
});

describe('previousStage', () => {
  it('floors at K0', () => {
    expect(previousStage('K0')).toBe('K0');
    expect(previousStage('K3')).toBe('K2');
  });
});

function validRaw(): {
  required: string[];
  e1: {
    question_modes: Record<string, string[]>;
    coverage: string;
    pass_rule: string;
    rubric: Record<string, number>;
  };
  e2: { artifact_types: string[]; verify: string };
  e3: { evidence_types: string[]; verify: string };
  recheck: { intervals_days: number[]; on_fail: string; fail_interval_days: number };
} {
  return {
    required: ['K2', 'K3'],
    e1: {
      question_modes: { K1: ['explain'], K2: ['predict'] },
      coverage: 'all_key_points',
      pass_rule: 'core_all_pass && score >= 0.8',
      rubric: { 准确性: 0.4, 完整性: 0.3, '迁移/应用': 0.3 },
    },
    e2: { artifact_types: ['code'], verify: 'tests_or_review' },
    e3: { evidence_types: ['interview_feedback'], verify: 'record_and_reflect' },
    recheck: { intervals_days: [7, 14, 30], on_fail: 'drop_one_stage', fail_interval_days: 3 },
  };
}
