import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openGatewayDatabase } from './db.js';
import { SqliteMasteryRepository } from './mastery-store.js';
import { handleRpc, RPC_ERROR_CODES } from './rpc.js';

const START = Date.parse('2026-12-05T00:00:00.000Z');
const dbs: DatabaseSync[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function store(): SqliteMasteryRepository {
  const db = openGatewayDatabase(':memory:');
  dbs.push(db);
  return new SqliteMasteryRepository(db, { now: () => START });
}

function request(method: string, params?: unknown, id: string | number = 'req-1') {
  return {
    jsonrpc: '2.0',
    id,
    method,
    ...(params === undefined ? {} : { params }),
  };
}

function resultOf<T>(response: Awaited<ReturnType<typeof handleRpc>>): T {
  if ('error' in response) throw new Error(`RPC failed: ${response.error.message}`);
  return response.result as T;
}

interface KeyPointPayload {
  id: string;
  target_stage: 'K1' | 'K2';
  importance: 'core' | 'normal';
}

interface QuestionPayload {
  id: string;
  key_point_id: string;
  target_stage: 'K1' | 'K2';
}

interface BreakpointPayload {
  id: string;
  current_stage: string;
  status: string;
  next_check_at: string | null;
}

async function createReadyBreakpoint(mastery: SqliteMasteryRepository): Promise<{
  breakpoint: BreakpointPayload;
  keyPoints: KeyPointPayload[];
  questions: QuestionPayload[];
}> {
  const breakpoint = resultOf<BreakpointPayload>(
    await handleRpc(
      request('mastery.create_breakpoint', {
        goal_id: 'goal-rag',
        title: '闭卷讲清 RAG',
        profile_id: 'technical',
      }),
      { mastery },
    ),
  );
  const keyPoints = resultOf<KeyPointPayload[]>(
    await handleRpc(
      request('mastery.confirm_key_points', {
        breakpoint_id: breakpoint.id,
        key_points: [
          {
            title: 'RAG 是什么',
            expected_points: '定义与动机',
            importance: 'normal',
            target_stage: 'K1',
            source_ref: 'note#1',
          },
          {
            title: '召回',
            expected_points: '切分与 top-k',
            importance: 'core',
            target_stage: 'K2',
            source_ref: 'note#2',
          },
          {
            title: '生成',
            expected_points: '注入 prompt 并约束引用',
            importance: 'core',
            target_stage: 'K2',
            source_ref: 'note#3',
          },
        ],
      }),
      { mastery },
    ),
  );
  const questions = resultOf<QuestionPayload[]>(
    await handleRpc(
      request('mastery.save_questions', {
        breakpoint_id: breakpoint.id,
        questions: keyPoints.flatMap((keyPoint) => [
          {
            key_point_id: keyPoint.id,
            question: `${keyPoint.id} 是什么`,
            mode: 'explain',
            target_stage: 'K1',
            expected_points: '定义',
          },
          {
            key_point_id: keyPoint.id,
            question: `${keyPoint.id} 怎么用`,
            mode: 'apply',
            target_stage: 'K2',
            expected_points: '步骤',
          },
        ]),
      }),
      { mastery },
    ),
  );
  return { breakpoint, keyPoints, questions };
}

describe('mastery RPC', () => {
  it('lists templates and creates a breakpoint with key points and questions', async () => {
    const mastery = store();
    const profiles = resultOf<Array<{ id: string; is_template: boolean }>>(
      await handleRpc(request('mastery.profile_list'), { mastery }),
    );
    expect(profiles.filter((item) => item.is_template).map((item) => item.id)).toContain(
      'technical',
    );

    const { breakpoint, keyPoints, questions } = await createReadyBreakpoint(mastery);
    expect(breakpoint).toMatchObject({ current_stage: 'K0', status: 'learning' });
    expect(keyPoints).toHaveLength(3);
    expect(questions).toHaveLength(6);

    const detail = resultOf<{
      breakpoint: BreakpointPayload;
      key_points: KeyPointPayload[];
      questions: QuestionPayload[];
      evidence: unknown[];
    }>(await handleRpc(request('mastery.get', { id: breakpoint.id }), { mastery }));
    expect(detail.key_points).toHaveLength(3);
    expect(detail.evidence).toHaveLength(0);
  });

  it('attaches closed-book, artifact, and external evidence through RPC', async () => {
    const mastery = store();
    const { breakpoint, keyPoints, questions } = await createReadyBreakpoint(mastery);
    const coverage = keyPoints.map((keyPoint) => {
      const question = questions.find(
        (item) => item.key_point_id === keyPoint.id && item.target_stage === keyPoint.target_stage,
      );
      if (question === undefined) throw new Error('missing question fixture');
      return {
        key_point_id: keyPoint.id,
        question_id: question.id,
        stage: question.target_stage,
        score: 0.9,
        passed: true,
      };
    });

    const closed = resultOf<{ breakpoint: BreakpointPayload }>(
      await handleRpc(
        request('mastery.attach_evidence', {
          breakpoint_id: breakpoint.id,
          evidence_type: 'closed_book',
          stage: 'K2',
          passed: true,
          score: 0.86,
          coverage,
          judge_model: 'judge-test',
          rubric_version: 'rubric-v1',
          source_refs: ['session:answers'],
        }),
        { mastery },
      ),
    );
    expect(closed.breakpoint.current_stage).toBe('K2');

    await handleRpc(
      request('mastery.attach_evidence', {
        breakpoint_id: breakpoint.id,
        evidence_type: 'artifact',
        source_refs: ['artifact:pr-1'],
        note: '检索 demo 测试通过',
      }),
      { mastery },
    );
    const external = resultOf<{ breakpoint: BreakpointPayload }>(
      await handleRpc(
        request('mastery.attach_evidence', {
          breakpoint_id: breakpoint.id,
          evidence_type: 'external',
          source_refs: ['interview:1'],
          note: '面试里讲清楚了',
        }),
        { mastery },
      ),
    );
    expect(external.breakpoint).toMatchObject({
      current_stage: 'K4',
      status: 'mastered',
      next_check_at: '2026-12-12T00:00:00.000Z',
    });
  });

  it('returns stable error kinds', async () => {
    const mastery = store();
    const missing = await handleRpc(
      request('mastery.create_breakpoint', {
        goal_id: 'goal-1',
        title: 'x',
        profile_id: 'missing',
      }),
      { mastery },
    );
    expect(missing).toMatchObject({ error: { code: RPC_ERROR_CODES.masteryNotFound } });

    const invalid = await handleRpc(request('mastery.create_breakpoint', { goal_id: 'goal-1' }), {
      mastery,
    });
    expect(invalid).toMatchObject({ error: { code: RPC_ERROR_CODES.invalidParams } });

    const unavailable = await handleRpc(request('mastery.profile_list'), {});
    expect(unavailable).toMatchObject({ error: { code: RPC_ERROR_CODES.masteryUnavailable } });
  });

  it('lists due breakpoints and summarizes a goal', async () => {
    const mastery = store();
    const { breakpoint } = await createReadyBreakpoint(mastery);
    const due = resultOf<BreakpointPayload[]>(
      await handleRpc(request('mastery.due', { within_days: 7 }), { mastery }),
    );
    expect(due).toHaveLength(0);
    const summary = resultOf<{ total: number; by_stage: Record<string, number> }>(
      await handleRpc(request('mastery.summary', { goal_id: 'goal-rag' }), { mastery }),
    );
    expect(summary.total).toBe(1);
    expect(summary.by_stage.K0).toBe(1);
    expect(breakpoint.id).toBeTruthy();
  });

  it('rejects unknown params instead of silently ignoring them', async () => {
    const mastery = store();
    const response = await handleRpc(request('mastery.due', { within_days: 3, extra: true }), {
      mastery,
    });
    expect(response).toMatchObject({ error: { code: RPC_ERROR_CODES.invalidParams } });
  });
});
