import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import {
  MasteryNotFoundError,
  MasteryStateError,
  MasteryValidationError,
} from './mastery-state.js';
import {
  type AttachEvidenceInput,
  type CoverageEntry,
  type KeyPointRecord,
  type QuestionRecord,
  SqliteMasteryRepository,
} from './mastery-store.js';

const START = Date.parse('2026-12-05T00:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function harness(): {
  repo: SqliteMasteryRepository;
  advance: (days: number) => void;
} {
  const db = openGatewayDatabase(':memory:');
  databases.push(db);
  let now = START;
  const repo = new SqliteMasteryRepository(db, { now: () => now });
  return {
    repo,
    advance: (days: number) => {
      now += days * DAY;
    },
  };
}

async function setupBreakpoint(
  repo: SqliteMasteryRepository,
  profileId = 'technical',
): Promise<{ breakpointId: string; keyPoints: KeyPointRecord[]; questions: QuestionRecord[] }> {
  const breakpoint = await repo.createBreakpoint({
    goalId: 'goal-rag',
    title: '闭卷讲清 RAG',
    profileId,
  });
  const keyPoints = await repo.confirmKeyPoints(breakpoint.id, [
    {
      title: 'RAG 是什么',
      expectedPoints: '检索增强生成的定义与动机',
      importance: 'normal',
      targetStage: 'K1',
      sourceRef: 'note#1',
    },
    {
      title: '召回',
      expectedPoints: '向量检索、切分、top-k',
      importance: 'core',
      targetStage: 'K2',
      sourceRef: 'note#2',
    },
    {
      title: '生成',
      expectedPoints: '把检索结果注入 prompt 并约束引用',
      importance: 'core',
      targetStage: 'K2',
      sourceRef: 'note#3',
    },
  ]);
  const questions = await repo.saveQuestions(
    breakpoint.id,
    keyPoints.flatMap((keyPoint) => [
      {
        keyPointId: keyPoint.id,
        question: `${keyPoint.title} 是什么`,
        mode: 'explain' as const,
        targetStage: 'K1' as const,
        expectedPoints: keyPoint.expectedPoints,
      },
      ...(keyPoint.targetStage === 'K2'
        ? [
            {
              keyPointId: keyPoint.id,
              question: `${keyPoint.title} 下一步怎么做`,
              mode: 'apply' as const,
              targetStage: 'K2' as const,
              expectedPoints: keyPoint.expectedPoints,
            },
          ]
        : []),
    ]),
  );
  return { breakpointId: breakpoint.id, keyPoints, questions };
}

function passingCoverage(
  keyPoints: readonly KeyPointRecord[],
  questions: readonly QuestionRecord[],
): CoverageEntry[] {
  return keyPoints.map((keyPoint) => {
    const question = questions.find(
      (item) => item.keyPointId === keyPoint.id && item.targetStage === keyPoint.targetStage,
    );
    if (question === undefined) throw new Error('missing question fixture');
    return {
      keyPointId: keyPoint.id,
      questionId: question.id,
      stage: question.targetStage,
      score: 0.9,
      passed: true,
      rationale: 'ok',
    };
  });
}

function closedBook(
  breakpointId: string,
  coverage: CoverageEntry[],
  overrides: Partial<Extract<AttachEvidenceInput, { evidenceType: 'closed_book' }>> = {},
): Extract<AttachEvidenceInput, { evidenceType: 'closed_book' }> {
  return {
    breakpointId,
    evidenceType: 'closed_book',
    stage: 'K2',
    passed: true,
    score: 0.86,
    coverage,
    judgeModel: 'judge-test',
    rubricVersion: 'rubric-v1',
    sourceRefs: ['session:answers'],
    ...overrides,
  };
}

describe('profiles', () => {
  it('seeds four read-only templates', async () => {
    const { repo } = harness();
    const profiles = await repo.listProfiles();
    expect(profiles.filter((item) => item.isTemplate).map((item) => item.id)).toEqual([
      'generic',
      'interview',
      'reading',
      'technical',
    ]);
    expect(profiles.find((item) => item.id === 'technical')?.definition.required).toEqual([
      'K2',
      'K3',
      'K4',
    ]);
  });

  it('rejects editing a template', async () => {
    const { repo } = harness();
    await expect(repo.updateProfile('technical', { required: ['K2'] })).rejects.toThrow(
      MasteryStateError,
    );
  });

  it('clones a template into an editable profile', async () => {
    const { repo } = harness();
    const clone = await repo.cloneProfile('technical', 'technical-custom');
    expect(clone).toMatchObject({
      id: 'technical-custom',
      isTemplate: false,
      parentId: 'technical',
      version: 1,
    });
    const updated = await repo.updateProfile('technical-custom', { required: ['K2', 'K3'] });
    expect(updated.version).toBe(2);
    expect(updated.definition.required).toEqual(['K2', 'K3']);
  });

  it('rejects duplicate clone ids and invalid patches', async () => {
    const { repo } = harness();
    await repo.cloneProfile('technical', 'technical-custom');
    await expect(repo.cloneProfile('technical', 'technical-custom')).rejects.toThrow(
      MasteryStateError,
    );
    await expect(
      repo.updateProfile('technical-custom', {
        e1: { rubric: { 准确性: 1, 完整性: 1, '迁移/应用': 1 } },
      }),
    ).rejects.toThrow(MasteryValidationError);
  });

  it('freezes the profile definition at breakpoint creation', async () => {
    const { repo } = harness();
    await repo.cloneProfile('technical', 'frozen');
    const old = await repo.createBreakpoint({
      goalId: 'goal-1',
      title: '旧断点',
      profileId: 'frozen',
    });
    await repo.updateProfile('frozen', { required: ['K2'] });
    const fresh = await repo.createBreakpoint({
      goalId: 'goal-1',
      title: '新断点',
      profileId: 'frozen',
    });
    expect(old.profileVersion).toBe(1);
    expect(old.profileSnapshot.required).toEqual(['K2', 'K3', 'K4']);
    expect(fresh.profileVersion).toBe(2);
    expect(fresh.profileSnapshot.required).toEqual(['K2']);
  });

  it('rejects an unknown profile', async () => {
    const { repo } = harness();
    await expect(
      repo.createBreakpoint({ goalId: 'goal-1', title: 'x', profileId: 'missing' }),
    ).rejects.toThrow(MasteryNotFoundError);
  });
});

describe('key points and questions', () => {
  it('requires 3-7 key points and replaces the active set', async () => {
    const { repo } = harness();
    const { breakpointId } = await setupBreakpoint(repo);
    expect(await repo.listKeyPoints(breakpointId)).toHaveLength(3);
    await expect(repo.confirmKeyPoints(breakpointId, [])).rejects.toThrow(MasteryValidationError);

    const replacement = [
      ...Array.from({ length: 3 }, (_, index) => ({
        title: `新关键点 ${index}`,
        expectedPoints: 'x',
        importance: 'normal' as const,
        targetStage: 'K2' as const,
        sourceRef: `note#${index}`,
      })),
    ];
    const next = await repo.confirmKeyPoints(breakpointId, replacement);
    expect(next).toHaveLength(3);
    const all = await repo.listKeyPoints(breakpointId, { includeArchived: true });
    expect(all).toHaveLength(6);
    expect(all.filter((item) => item.status === 'archived')).toHaveLength(3);
    expect(await repo.listQuestions(breakpointId)).toHaveLength(0);
  });

  it('requires 5-10 questions covering every key point', async () => {
    const { repo } = harness();
    const { breakpointId, keyPoints } = await setupBreakpoint(repo);
    await expect(
      repo.saveQuestions(
        breakpointId,
        keyPoints.slice(0, 2).map((keyPoint) => ({
          keyPointId: keyPoint.id,
          question: 'q',
          mode: 'apply',
          targetStage: 'K2',
          expectedPoints: 'x',
        })),
      ),
    ).rejects.toThrow(MasteryValidationError);

    const missing = keyPoints
      .filter((keyPoint) => keyPoint.targetStage === 'K2')
      .flatMap((keyPoint) =>
        Array.from({ length: 3 }, () => ({
          keyPointId: keyPoint.id,
          question: 'q',
          mode: 'apply' as const,
          targetStage: 'K2' as const,
          expectedPoints: 'x',
        })),
      );
    await expect(repo.saveQuestions(breakpointId, missing)).rejects.toThrow(/has no question/);

    const k1Point = keyPoints.find((keyPoint) => keyPoint.targetStage === 'K1');
    if (k1Point === undefined) throw new Error('missing K1 fixture');
    const stored = await repo.listQuestions(breakpointId);
    const elevated = stored.map((question) =>
      question.keyPointId === k1Point.id
        ? {
            keyPointId: question.keyPointId,
            question: question.question,
            mode: 'apply' as const,
            targetStage: 'K2' as const,
            expectedPoints: question.expectedPoints,
          }
        : {
            keyPointId: question.keyPointId,
            question: question.question,
            mode: question.mode,
            targetStage: question.targetStage,
            expectedPoints: question.expectedPoints,
          },
    );
    await expect(repo.saveQuestions(breakpointId, elevated)).rejects.toThrow(
      /exceeds its key point stage/,
    );
  });
});

describe('evidence and K state machine', () => {
  it('walks K2 -> K3 -> K4 and schedules a recheck', async () => {
    const { repo } = harness();
    const { breakpointId, keyPoints, questions } = await setupBreakpoint(repo);

    const afterK2 = await repo.attachEvidence(
      closedBook(breakpointId, passingCoverage(keyPoints, questions)),
    );
    expect(afterK2.breakpoint).toMatchObject({ currentStage: 'K2', status: 'learning' });

    const afterK3 = await repo.attachEvidence({
      breakpointId,
      evidenceType: 'artifact',
      sourceRefs: ['artifact:pr-1'],
      note: '检索 demo 测试通过',
    });
    expect(afterK3.breakpoint).toMatchObject({ currentStage: 'K3', status: 'learning' });

    const afterK4 = await repo.attachEvidence({
      breakpointId,
      evidenceType: 'external',
      sourceRefs: ['interview:2026-12-05'],
      note: '面试里讲清楚了召回与生成的取舍',
    });
    expect(afterK4.breakpoint).toMatchObject({
      currentStage: 'K4',
      status: 'mastered',
      nextCheckAt: '2026-12-12T00:00:00.000Z',
    });
  });

  it('rejects invalid evidence before writing', async () => {
    const { repo } = harness();
    const { breakpointId, keyPoints, questions } = await setupBreakpoint(repo);
    const coverage = passingCoverage(keyPoints, questions);

    await expect(
      repo.attachEvidence(closedBook(breakpointId, coverage, { score: 0.5 })),
    ).rejects.toThrow(/score >= 0.8/);
    await expect(
      repo.attachEvidence(closedBook(breakpointId, coverage, { judgeModel: '' })),
    ).rejects.toThrow(/judge_model/);
    await expect(
      repo.attachEvidence({
        breakpointId,
        evidenceType: 'external',
        sourceRefs: ['interview:1'],
      } as AttachEvidenceInput),
    ).rejects.toThrow(/reflection note/);
    await expect(
      repo.attachEvidence({
        breakpointId,
        evidenceType: 'artifact',
        sourceRefs: [],
      }),
    ).rejects.toThrow(/source_refs/);

    const core = keyPoints.find((item) => item.importance === 'core');
    if (core === undefined) throw new Error('missing core fixture');
    const missingCore = coverage.filter((entry) => entry.keyPointId !== core.id);
    await expect(repo.attachEvidence(closedBook(breakpointId, missingCore))).rejects.toThrow(
      /missing key point/,
    );

    const coreFailed = coverage.map((entry) =>
      entry.keyPointId === core.id ? { ...entry, passed: false } : entry,
    );
    await expect(repo.attachEvidence(closedBook(breakpointId, coreFailed))).rejects.toThrow(
      /core key point/,
    );

    await expect(
      repo.attachEvidence(closedBook(breakpointId, coverage, { stage: 'K1' })),
    ).rejects.toThrow(/highest coverage stage/);

    const k2Point = keyPoints.find((item) => item.targetStage === 'K2');
    if (k2Point === undefined) throw new Error('missing K2 fixture');
    const k1Question = questions.find(
      (item) => item.keyPointId === k2Point.id && item.targetStage === 'K1',
    );
    if (k1Question === undefined) throw new Error('missing K1 question fixture');
    const missingK2Coverage = coverage.map((entry) =>
      entry.keyPointId === k2Point.id
        ? {
            keyPointId: k2Point.id,
            questionId: k1Question.id,
            stage: 'K1' as const,
            score: 0.9,
            passed: true,
          }
        : entry,
    );
    await expect(repo.attachEvidence(closedBook(breakpointId, missingK2Coverage))).rejects.toThrow(
      /has no K2 coverage/,
    );
  });

  it('demotes on a failed recheck and restores on a passed recheck', async () => {
    const { repo, advance } = harness();
    const { breakpointId, keyPoints, questions } = await setupBreakpoint(repo);
    const coverage = passingCoverage(keyPoints, questions);
    await repo.attachEvidence(closedBook(breakpointId, coverage));
    await repo.attachEvidence({
      breakpointId,
      evidenceType: 'artifact',
      sourceRefs: ['artifact:1'],
    });
    await repo.attachEvidence({
      breakpointId,
      evidenceType: 'external',
      sourceRefs: ['interview:1'],
      note: '讲清楚了',
    });

    advance(7);
    const failed = await repo.attachEvidence(
      closedBook(breakpointId, coverage, {
        passed: false,
        score: 0.5,
        sourceRefs: ['session:recheck'],
      }),
    );
    expect(failed.breakpoint).toMatchObject({
      currentStage: 'K3',
      status: 'regressed',
      nextCheckAt: '2026-12-15T00:00:00.000Z',
    });

    const restored = await repo.attachEvidence(
      closedBook(breakpointId, coverage, { sourceRefs: ['session:recheck-2'] }),
    );
    expect(restored.breakpoint).toMatchObject({
      currentStage: 'K4',
      status: 'mastered',
      nextCheckAt: '2026-12-19T00:00:00.000Z',
    });
  });

  it('excludes contested evidence and clears contest on a passed check', async () => {
    const { repo } = harness();
    const { breakpointId, keyPoints, questions } = await setupBreakpoint(repo);
    const coverage = passingCoverage(keyPoints, questions);
    await repo.attachEvidence(closedBook(breakpointId, coverage));
    await repo.attachEvidence({
      breakpointId,
      evidenceType: 'artifact',
      sourceRefs: ['artifact:1'],
    });
    const external = await repo.attachEvidence({
      breakpointId,
      evidenceType: 'external',
      sourceRefs: ['interview:1'],
      note: '讲清楚了',
    });

    const contested = await repo.contestEvidence(external.evidence.id, '面试官反馈与自述不符');
    expect(contested.breakpoint).toMatchObject({
      currentStage: 'K3',
      status: 'contested',
      nextCheckAt: '2026-12-08T00:00:00.000Z',
    });
    await expect(repo.contestEvidence(external.evidence.id, 'again')).rejects.toThrow(
      MasteryStateError,
    );

    const replacement = await repo.attachEvidence({
      breakpointId,
      evidenceType: 'external',
      sourceRefs: ['interview:2'],
      note: '第二次面试讲清楚了',
    });
    expect(replacement.breakpoint.status).toBe('contested');

    const restored = await repo.attachEvidence(
      closedBook(breakpointId, coverage, { sourceRefs: ['session:recheck'] }),
    );
    expect(restored.breakpoint).toMatchObject({ currentStage: 'K4', status: 'mastered' });
  });
});

describe('due and summary', () => {
  it('returns only breakpoints inside the due window', async () => {
    const { repo, advance } = harness();
    const { breakpointId, keyPoints, questions } = await setupBreakpoint(repo);
    await repo.attachEvidence(closedBook(breakpointId, passingCoverage(keyPoints, questions)));
    await repo.attachEvidence({
      breakpointId,
      evidenceType: 'artifact',
      sourceRefs: ['artifact:1'],
    });
    await repo.attachEvidence({
      breakpointId,
      evidenceType: 'external',
      sourceRefs: ['interview:1'],
      note: '讲清楚了',
    });

    advance(6);
    expect(await repo.due(0)).toHaveLength(0);
    expect(await repo.due(1)).toHaveLength(1);
    advance(1);
    expect(await repo.due(0)).toHaveLength(1);
  });

  it('aggregates breakpoints by status and stage', async () => {
    const { repo } = harness();
    const { breakpointId, keyPoints, questions } = await setupBreakpoint(repo);
    await repo.attachEvidence(closedBook(breakpointId, passingCoverage(keyPoints, questions)));
    const summary = await repo.summary('goal-rag');
    expect(summary.total).toBe(1);
    expect(summary.byStage.K2).toBe(1);
    expect(summary.byStatus.learning).toBe(1);
    expect(summary.dueNow).toBe(0);
  });
});
