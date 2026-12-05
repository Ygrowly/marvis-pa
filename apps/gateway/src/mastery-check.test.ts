import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { type CheckAnswer, MasteryCheckService, MasteryOutputError } from './mastery-check.js';
import {
  type MasteryModel,
  type MasteryModelRequest,
  type MasteryModelResponse,
  MasteryModelUnavailableError,
} from './mastery-model.js';
import type { KeyPointRecord, QuestionRecord } from './mastery-store.js';
import { SqliteMasteryRepository } from './mastery-store.js';

const START = Date.parse('2026-12-05T00:00:00.000Z');
const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

class FakeModel implements MasteryModel {
  readonly calls: MasteryModelRequest[] = [];
  private readonly queue: Array<string | Error>;

  constructor(
    readonly name: string,
    responses: Array<string | Error>,
  ) {
    this.queue = [...responses];
  }

  async complete(request: MasteryModelRequest): Promise<MasteryModelResponse> {
    this.calls.push(request);
    const next = this.queue.shift();
    if (next === undefined) throw new Error('no fake response queued');
    if (next instanceof Error) throw next;
    return { text: next, model: `${this.name}-actual`, costUsd: null };
  }
}

function harness(generatorResponses: Array<string | Error>, judgeResponses: Array<string | Error>) {
  const db = openGatewayDatabase(':memory:');
  databases.push(db);
  const repo = new SqliteMasteryRepository(db, { now: () => START });
  const generator = new FakeModel('generator', generatorResponses);
  const judge = new FakeModel('judge', judgeResponses);
  const service = new MasteryCheckService({ mastery: repo, generator, judge });
  return { db, repo, service, generator, judge };
}

async function readyBreakpoint(repo: SqliteMasteryRepository): Promise<{
  breakpointId: string;
  keyPoints: KeyPointRecord[];
  questions: QuestionRecord[];
}> {
  const breakpoint = await repo.createBreakpoint({
    goalId: 'goal-rag',
    title: '闭卷讲清 RAG',
    profileId: 'technical',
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

function keyPointsJson(): string {
  return JSON.stringify({
    key_points: [
      {
        title: '定义',
        expected_points: 'RAG 的定义与动机',
        importance: 'normal',
        target_stage: 'K1',
      },
      {
        title: '召回',
        expected_points: '切分、向量检索、top-k',
        importance: 'core',
        target_stage: 'K2',
      },
      {
        title: '生成',
        expected_points: '注入 prompt 并约束引用',
        importance: 'core',
        target_stage: 'K2',
      },
    ],
  });
}

function questionsJson(keyPoints: readonly KeyPointRecord[]): string {
  const [k1, k2, k3] = keyPoints;
  if (k1 === undefined || k2 === undefined || k3 === undefined) {
    throw new Error('missing key point fixture');
  }
  return JSON.stringify({
    questions: [
      {
        key_point_id: k1.id,
        question: 'RAG 是什么',
        mode: 'explain',
        target_stage: 'K1',
        expected_points: '定义',
      },
      {
        key_point_id: k2.id,
        question: '召回是什么',
        mode: 'explain',
        target_stage: 'K1',
        expected_points: '定义',
      },
      {
        key_point_id: k2.id,
        question: '召回下一步怎么做',
        mode: 'apply',
        target_stage: 'K2',
        expected_points: '步骤',
      },
      {
        key_point_id: k3.id,
        question: '生成是什么',
        mode: 'explain',
        target_stage: 'K1',
        expected_points: '定义',
      },
      {
        key_point_id: k3.id,
        question: '生成下一步怎么做',
        mode: 'apply',
        target_stage: 'K2',
        expected_points: '步骤',
      },
    ],
  });
}

function answersFor(questions: readonly QuestionRecord[]): CheckAnswer[] {
  return questions.map((question) => ({
    questionId: question.id,
    answer: `${question.question} 的闭卷回答`,
  }));
}

function judgeJson(
  questions: readonly QuestionRecord[],
  options: {
    readonly score?: number;
    readonly scores?: Readonly<Record<string, number>>;
    readonly rubric?: Record<string, number>;
  } = {},
): string {
  const score = options.score ?? 0.9;
  return JSON.stringify({
    coverage: questions.map((question) => ({
      question_id: question.id,
      score: options.scores?.[question.id] ?? score,
      rationale: '答到了判分要点',
    })),
    rubric: options.rubric ?? { 准确性: score, 完整性: score, '迁移/应用': score },
    verdict: '整体结论',
  });
}

describe('proposeKeyPoints', () => {
  it('parses a proposal and fills source_ref from the caller', async () => {
    const { repo, service, generator } = harness([keyPointsJson()], []);
    const { breakpointId } = await readyBreakpoint(repo);

    const proposals = await service.proposeKeyPoints(breakpointId, {
      source: 'RAG = 检索 + 生成。',
      sourceRef: 'note#rag',
    });

    expect(proposals).toHaveLength(3);
    expect(proposals[0]).toMatchObject({
      title: '定义',
      importance: 'normal',
      targetStage: 'K1',
      sourceRef: 'note#rag',
    });
    expect(generator.calls).toHaveLength(1);
    expect(generator.calls[0]?.user).toContain('RAG = 检索 + 生成。');
  });

  it('retries invalid output once and then succeeds', async () => {
    const { repo, service, generator } = harness(['not json', keyPointsJson()], []);
    const { breakpointId } = await readyBreakpoint(repo);

    const proposals = await service.proposeKeyPoints(breakpointId, {
      source: 'source',
      sourceRef: 'note#1',
    });

    expect(proposals).toHaveLength(3);
    expect(generator.calls).toHaveLength(2);
  });

  it('rejects invalid output after the retry', async () => {
    const { repo, service } = harness(['{}', '{"key_points":[]}'], []);
    const { breakpointId } = await readyBreakpoint(repo);

    await expect(
      service.proposeKeyPoints(breakpointId, { source: 'source', sourceRef: 'note#1' }),
    ).rejects.toBeInstanceOf(MasteryOutputError);
  });
});

describe('generateQuestions', () => {
  it('parses a question sheet that covers every key point', async () => {
    const { repo } = harness([], []);
    const { breakpointId, keyPoints } = await readyBreakpoint(repo);
    const generatorResponse = questionsJson(keyPoints);
    const withGenerator = new MasteryCheckService({
      mastery: repo,
      generator: new FakeModel('generator', [generatorResponse]),
      judge: new FakeModel('judge', []),
    });

    const questions = await withGenerator.generateQuestions(breakpointId);

    expect(questions).toHaveLength(5);
    expect(new Set(questions.map((question) => question.keyPointId))).toEqual(
      new Set(keyPoints.map((keyPoint) => keyPoint.id)),
    );
  });

  it('rejects a sheet whose K2 key point has no K2 question', async () => {
    const { repo } = harness([], []);
    const { breakpointId, keyPoints } = await readyBreakpoint(repo);
    const k1 = keyPoints[0];
    const k2 = keyPoints[1];
    const k3 = keyPoints[2];
    if (k1 === undefined || k2 === undefined || k3 === undefined) {
      throw new Error('missing key point fixture');
    }
    const bad = JSON.stringify({
      questions: [
        {
          key_point_id: k1.id,
          question: 'q1',
          mode: 'explain',
          target_stage: 'K1',
          expected_points: 'x',
        },
        {
          key_point_id: k2.id,
          question: 'q2',
          mode: 'explain',
          target_stage: 'K1',
          expected_points: 'x',
        },
        {
          key_point_id: k2.id,
          question: 'q3',
          mode: 'explain',
          target_stage: 'K1',
          expected_points: 'x',
        },
        {
          key_point_id: k3.id,
          question: 'q4',
          mode: 'apply',
          target_stage: 'K2',
          expected_points: 'x',
        },
        {
          key_point_id: k3.id,
          question: 'q5',
          mode: 'apply',
          target_stage: 'K2',
          expected_points: 'x',
        },
      ],
    });
    const service = new MasteryCheckService({
      mastery: repo,
      generator: new FakeModel('generator', [bad, bad]),
      judge: new FakeModel('judge', []),
    });

    await expect(service.generateQuestions(breakpointId)).rejects.toBeInstanceOf(
      MasteryOutputError,
    );
  });

  it('uses the profile question modes in the prompt instead of hardcoded ones', async () => {
    const { repo } = harness([], []);
    await repo.cloneProfile('technical', 'apply-only');
    await repo.updateProfile('apply-only', {
      e1: { question_modes: { K1: ['apply'], K2: ['apply'] } },
    });
    const breakpoint = await repo.createBreakpoint({
      goalId: 'goal-rag',
      title: '只用 apply',
      profileId: 'apply-only',
    });
    const [a, b, c] = await repo.confirmKeyPoints(breakpoint.id, [
      {
        title: 'a',
        expectedPoints: 'x',
        importance: 'normal',
        targetStage: 'K1',
        sourceRef: 'n#1',
      },
      { title: 'b', expectedPoints: 'x', importance: 'core', targetStage: 'K2', sourceRef: 'n#2' },
      { title: 'c', expectedPoints: 'x', importance: 'core', targetStage: 'K2', sourceRef: 'n#3' },
    ]);
    if (a === undefined || b === undefined || c === undefined) {
      throw new Error('missing key point fixture');
    }
    const response = JSON.stringify({
      questions: [
        {
          key_point_id: a.id,
          question: 'q1',
          mode: 'apply',
          target_stage: 'K1',
          expected_points: 'x',
        },
        {
          key_point_id: b.id,
          question: 'q2',
          mode: 'apply',
          target_stage: 'K1',
          expected_points: 'x',
        },
        {
          key_point_id: b.id,
          question: 'q3',
          mode: 'apply',
          target_stage: 'K2',
          expected_points: 'x',
        },
        {
          key_point_id: c.id,
          question: 'q4',
          mode: 'apply',
          target_stage: 'K1',
          expected_points: 'x',
        },
        {
          key_point_id: c.id,
          question: 'q5',
          mode: 'apply',
          target_stage: 'K2',
          expected_points: 'x',
        },
      ],
    });
    const generator = new FakeModel('generator', [response]);
    const service = new MasteryCheckService({
      mastery: repo,
      generator,
      judge: new FakeModel('judge', []),
    });

    const questions = await service.generateQuestions(breakpoint.id);

    expect(questions).toHaveLength(5);
    expect(generator.calls[0]?.system).toContain('K1=apply；K2=apply');
    expect(generator.calls[0]?.system).not.toContain('K1 用 explain');
  });

  it('rejects a K2 question whose mode is not allowed by the profile', async () => {
    const { repo } = harness([], []);
    const { breakpointId, keyPoints } = await readyBreakpoint(repo);
    const k1 = keyPoints[0];
    const k2 = keyPoints[1];
    const k3 = keyPoints[2];
    if (k1 === undefined || k2 === undefined || k3 === undefined) {
      throw new Error('missing key point fixture');
    }
    const bad = JSON.stringify({
      questions: [
        {
          key_point_id: k1.id,
          question: 'q1',
          mode: 'explain',
          target_stage: 'K1',
          expected_points: 'x',
        },
        {
          key_point_id: k2.id,
          question: 'q2',
          mode: 'explain',
          target_stage: 'K1',
          expected_points: 'x',
        },
        {
          key_point_id: k2.id,
          question: 'q3',
          mode: 'explain',
          target_stage: 'K2',
          expected_points: 'x',
        },
        {
          key_point_id: k3.id,
          question: 'q4',
          mode: 'apply',
          target_stage: 'K2',
          expected_points: 'x',
        },
        {
          key_point_id: k3.id,
          question: 'q5',
          mode: 'apply',
          target_stage: 'K2',
          expected_points: 'x',
        },
      ],
    });
    const service = new MasteryCheckService({
      mastery: repo,
      generator: new FakeModel('generator', [bad, bad]),
      judge: new FakeModel('judge', []),
    });

    await expect(service.generateQuestions(breakpointId)).rejects.toBeInstanceOf(
      MasteryOutputError,
    );
  });
});

describe('check', () => {
  it('judges answers, writes closed-book evidence, and advances to K2', async () => {
    const { repo } = harness([], []);
    const { breakpointId, questions } = await readyBreakpoint(repo);
    const judge = new FakeModel('judge', [judgeJson(questions)]);
    const checker = new MasteryCheckService({
      mastery: repo,
      generator: new FakeModel('generator', []),
      judge,
    });

    const result = await checker.check(breakpointId, {
      answers: answersFor(questions),
      closedBook: true,
      sourceRefs: ['session:answers'],
    });

    expect(result.judge).toMatchObject({
      model: 'judge-actual',
      stage: 'K2',
      score: 0.9,
      passed: true,
    });
    expect(result.evidence).toMatchObject({
      evidenceType: 'closed_book',
      stage: 'K2',
      passed: true,
      judgeModel: 'judge-actual',
      score: 0.9,
    });
    expect(result.breakpoint).toMatchObject({ currentStage: 'K2', status: 'learning' });
    expect(await repo.listEvidence(breakpointId)).toHaveLength(1);
    expect(judge.calls[0]?.user).toContain('闭卷回答');
  });

  it('fails the check when a core key point scores below the threshold', async () => {
    const { repo } = harness([], []);
    const { breakpointId, keyPoints, questions } = await readyBreakpoint(repo);
    const coreQuestion = questions.find(
      (question) =>
        question.keyPointId === keyPoints.find((keyPoint) => keyPoint.importance === 'core')?.id &&
        question.targetStage === 'K2',
    );
    if (coreQuestion === undefined) throw new Error('missing core question fixture');
    const response = JSON.stringify({
      coverage: questions.map((question) => ({
        question_id: question.id,
        score: question.id === coreQuestion.id ? 0.7 : 0.9,
        rationale: 'board',
      })),
      rubric: { 准确性: 0.95, 完整性: 0.95, '迁移/应用': 0.95 },
      score: 1,
      passed: true,
    });
    const checker = new MasteryCheckService({
      mastery: repo,
      generator: new FakeModel('generator', []),
      judge: new FakeModel('judge', [response]),
    });

    const result = await checker.check(breakpointId, {
      answers: answersFor(questions),
      closedBook: true,
      sourceRefs: ['session:answers'],
    });

    expect(result.judge.score).toBe(0.95);
    expect(result.judge.passed).toBe(false);
    expect(result.evidence.passed).toBe(false);
    expect(result.breakpoint).toMatchObject({ currentStage: 'K0', status: 'learning' });
  });

  it('recomputes the score from rubric weights instead of trusting the model', async () => {
    const { repo } = harness([], []);
    const { breakpointId, questions } = await readyBreakpoint(repo);
    const response = judgeJson(questions, {
      score: 0.9,
      rubric: { 准确性: 1, 完整性: 0, '迁移/应用': 0 },
    });
    const checker = new MasteryCheckService({
      mastery: repo,
      generator: new FakeModel('generator', []),
      judge: new FakeModel('judge', [response]),
    });

    const result = await checker.check(breakpointId, {
      answers: answersFor(questions),
      closedBook: true,
      sourceRefs: ['session:answers'],
    });

    expect(result.judge.score).toBe(0.4);
    expect(result.judge.passed).toBe(false);
    expect(result.evidence.score).toBe(0.4);
  });

  it('requires a closed-book declaration and a source ref', async () => {
    const { repo, service } = harness([], []);
    const { breakpointId, questions } = await readyBreakpoint(repo);
    const answers = answersFor(questions);

    await expect(
      service.check(breakpointId, { answers, closedBook: false, sourceRefs: ['session:1'] }),
    ).rejects.toThrow(/closed_book/);
    await expect(service.check(breakpointId, { answers, closedBook: true })).rejects.toThrow(
      /source_ref/,
    );
  });

  it('requires an answer for every active question', async () => {
    const { repo, service } = harness([], []);
    const { breakpointId, questions } = await readyBreakpoint(repo);

    await expect(
      service.check(breakpointId, {
        answers: answersFor(questions).slice(0, 2),
        closedBook: true,
        sourceRefs: ['session:1'],
      }),
    ).rejects.toThrow(/cover every active question/);
  });

  it('rejects an empty answer instead of trusting the judge', async () => {
    const { repo, service } = harness([], []);
    const { breakpointId, questions } = await readyBreakpoint(repo);
    const answers = answersFor(questions);
    const first = questions[0];
    if (first === undefined) throw new Error('missing question fixture');
    answers[0] = { questionId: first.id, answer: '   ' };

    await expect(
      service.check(breakpointId, {
        answers,
        closedBook: true,
        sourceRefs: ['session:1'],
      }),
    ).rejects.toThrow(/non-empty/);
  });

  it('accepts a session id as the source ref', async () => {
    const { repo } = harness([], []);
    const { breakpointId, questions } = await readyBreakpoint(repo);
    const checker = new MasteryCheckService({
      mastery: repo,
      generator: new FakeModel('generator', []),
      judge: new FakeModel('judge', [judgeJson(questions)]),
    });

    const result = await checker.check(breakpointId, {
      answers: answersFor(questions),
      closedBook: true,
      sessionId: 'session-abc',
    });

    expect(result.evidence.sourceRefs).toContain('session:session-abc');
  });

  it('rejects judge output that misses a question after retrying', async () => {
    const { repo } = harness([], []);
    const { breakpointId, questions } = await readyBreakpoint(repo);
    const first = questions[0];
    if (first === undefined) throw new Error('missing question fixture');
    const incomplete = JSON.stringify({
      coverage: [{ question_id: first.id, score: 0.9, rationale: 'ok' }],
      rubric: { 准确性: 0.9, 完整性: 0.9, '迁移/应用': 0.9 },
    });
    const judge = new FakeModel('judge', [incomplete, incomplete]);
    const checker = new MasteryCheckService({
      mastery: repo,
      generator: new FakeModel('generator', []),
      judge,
    });

    await expect(
      checker.check(breakpointId, {
        answers: answersFor(questions),
        closedBook: true,
        sourceRefs: ['session:1'],
      }),
    ).rejects.toBeInstanceOf(MasteryOutputError);
    expect(judge.calls).toHaveLength(2);
  });

  it('rejects a legacy sheet whose question stage exceeds its key point', async () => {
    const { db, repo, service } = harness([], []);
    const { breakpointId, keyPoints } = await readyBreakpoint(repo);
    const k1 = keyPoints[0];
    if (k1 === undefined) throw new Error('missing key point fixture');
    // Simulate a sheet saved before the store enforced the stage invariant.
    db.prepare('UPDATE mastery_questions SET target_stage = ? WHERE key_point_id = ?').run(
      'K2',
      k1.id,
    );
    const questions = await repo.listQuestions(breakpointId);

    await expect(
      service.check(breakpointId, {
        answers: answersFor(questions),
        closedBook: true,
        sourceRefs: ['session:1'],
      }),
    ).rejects.toThrow(/regenerate/);
  });

  it('does not retry an unavailable judge model', async () => {
    const { repo } = harness([], []);
    const { breakpointId, questions } = await readyBreakpoint(repo);
    const judge = new FakeModel('judge', [
      new MasteryModelUnavailableError('no key'),
      new MasteryModelUnavailableError('no key'),
    ]);
    const checker = new MasteryCheckService({
      mastery: repo,
      generator: new FakeModel('generator', []),
      judge,
    });

    await expect(
      checker.check(breakpointId, {
        answers: answersFor(questions),
        closedBook: true,
        sourceRefs: ['session:1'],
      }),
    ).rejects.toBeInstanceOf(MasteryModelUnavailableError);
    expect(judge.calls).toHaveLength(1);
  });
});
