import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type FetchLike, GatewayClient } from './client.js';
import { type MasteryCommand, parseMasteryArgs, runMastery } from './mastery.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function parse(args: readonly string[]): MasteryCommand {
  const command = parseMasteryArgs(args);
  if (typeof command === 'string') throw new Error(command);
  return command;
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { out: (text: string) => out.push(text), err: (text: string) => err.push(text) },
  };
}

function clientFor(handler: (body: { method: string; params?: unknown }) => unknown): {
  client: GatewayClient;
  calls: Array<{ method: string; params?: unknown }>;
} {
  const calls: Array<{ method: string; params?: unknown }> = [];
  const fetchImpl: FetchLike = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as {
      id?: string;
      method: string;
      params?: unknown;
    };
    calls.push({
      method: body.method,
      ...(body.params === undefined ? {} : { params: body.params }),
    });
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 'id', result: handler(body) }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  return { client: new GatewayClient({ baseUrl: 'http://gw', fetchImpl }), calls };
}

function tempFile(content: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-mastery-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'payload.json');
  fs.writeFileSync(file, JSON.stringify(content));
  return file;
}

function tempTextFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-mastery-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'source.txt');
  fs.writeFileSync(file, content);
  return file;
}

describe('parseMasteryArgs', () => {
  it('parses profiles, clone, and create', () => {
    expect(parse(['profiles'])).toEqual({ action: 'profiles' });
    expect(parse(['clone', 'technical', 'tech-custom', '--name', 'My Tech', '--json'])).toEqual({
      action: 'clone',
      templateId: 'technical',
      newId: 'tech-custom',
      name: 'My Tech',
      json: true,
    });
    expect(parse(['create', 'goal-1', '讲清 RAG', '--profile', 'reading'])).toEqual({
      action: 'create',
      goalId: 'goal-1',
      title: '讲清 RAG',
      profileId: 'reading',
    });
  });

  it('parses due and contest', () => {
    expect(parse(['due', '--days', '14', '--json'])).toEqual({
      action: 'due',
      withinDays: 14,
      json: true,
    });
    expect(parse(['contest', 'mev-1', '--reason', '自述不实'])).toEqual({
      action: 'contest',
      evidenceId: 'mev-1',
      reason: '自述不实',
    });
  });

  it('parses propose, gen-questions, and check', () => {
    expect(parse(['propose', 'bp-1', '--file', 'source.txt', '--source-ref', 'note#1'])).toEqual({
      action: 'propose',
      breakpointId: 'bp-1',
      file: 'source.txt',
      sourceRef: 'note#1',
    });
    expect(parse(['gen-questions', 'bp-1', '--json'])).toEqual({
      action: 'gen-questions',
      breakpointId: 'bp-1',
      json: true,
    });
    expect(parse(['check', 'bp-1', '--file', 'answers.json'])).toEqual({
      action: 'check',
      breakpointId: 'bp-1',
      file: 'answers.json',
    });
  });

  it('rejects malformed commands', () => {
    expect(parseMasteryArgs(['create', 'goal-1'])).toContain('usage: marvis mastery create');
    expect(parseMasteryArgs(['due', '--days', 'x'])).toBe('invalid value for --days');
    expect(parseMasteryArgs(['keypoints', 'bp-1'])).toContain('--file');
    expect(parseMasteryArgs(['propose', 'bp-1', '--file', 'x'])).toContain('--source-ref');
    expect(parseMasteryArgs(['gen-questions'])).toContain('usage: marvis mastery gen-questions');
  });
});

describe('runMastery', () => {
  it('lists profiles', async () => {
    const { client, calls } = clientFor(() => [
      { id: 'technical', name: '技术', version: 1, is_template: true },
    ]);
    const sink = io();
    expect(await runMastery(client, { action: 'profiles' }, sink.io)).toBe(0);
    expect(calls[0]).toEqual({ method: 'mastery.profile_list' });
    expect(sink.out[0]).toContain('technical');
  });

  it('creates a breakpoint', async () => {
    const { client, calls } = clientFor(() => ({
      id: 'bp-1',
      current_stage: 'K0',
      status: 'learning',
      next_check_at: null,
    }));
    const sink = io();
    const code = await runMastery(
      client,
      { action: 'create', goalId: 'goal-1', title: 'x', profileId: 'technical' },
      sink.io,
    );
    expect(code).toBe(0);
    expect(calls[0]).toMatchObject({
      method: 'mastery.create_breakpoint',
      params: { goal_id: 'goal-1', title: 'x', profile_id: 'technical' },
    });
    expect(sink.out[0]).toContain('bp-1');
  });

  it('reads a key-point file and sends it to the gateway', async () => {
    const file = tempFile([
      {
        title: '召回',
        expected_points: 'top-k',
        importance: 'core',
        target_stage: 'K2',
        source_ref: 'note#1',
      },
    ]);
    const { client, calls } = clientFor(() => []);
    const sink = io();
    const code = await runMastery(
      client,
      { action: 'keypoints', breakpointId: 'bp-1', file },
      sink.io,
    );
    expect(code).toBe(0);
    expect(calls[0]).toMatchObject({
      method: 'mastery.confirm_key_points',
      params: {
        breakpoint_id: 'bp-1',
        key_points: [expect.objectContaining({ title: '召回' })],
      },
    });
  });

  it('accepts the propose / gen-questions --json wrappers as files', async () => {
    const keyPointFile = tempFile({
      key_points: [
        {
          title: '召回',
          expected_points: 'top-k',
          importance: 'core',
          target_stage: 'K2',
          source_ref: 'note#1',
        },
      ],
    });
    const { client, calls } = clientFor(() => []);
    const sink = io();
    const code = await runMastery(
      client,
      { action: 'keypoints', breakpointId: 'bp-1', file: keyPointFile },
      sink.io,
    );
    expect(code).toBe(0);
    expect(calls[0]).toMatchObject({
      method: 'mastery.confirm_key_points',
      params: {
        breakpoint_id: 'bp-1',
        key_points: [expect.objectContaining({ title: '召回' })],
      },
    });

    const questionFile = tempFile({
      questions: [
        {
          key_point_id: 'kp-1',
          question: 'RAG 是什么',
          mode: 'explain',
          target_stage: 'K1',
          expected_points: '定义',
        },
      ],
    });
    const second = clientFor(() => []);
    const secondSink = io();
    const questionCode = await runMastery(
      second.client,
      { action: 'questions', breakpointId: 'bp-1', file: questionFile },
      secondSink.io,
    );
    expect(questionCode).toBe(0);
    expect(second.calls[0]).toMatchObject({
      method: 'mastery.save_questions',
      params: {
        breakpoint_id: 'bp-1',
        questions: [expect.objectContaining({ key_point_id: 'kp-1' })],
      },
    });
  });

  it('keeps the positional breakpoint id over a file-supplied one', async () => {
    const file = tempFile({
      breakpoint_id: 'bp-other',
      evidence_type: 'artifact',
      source_refs: ['artifact:1'],
    });
    const { client, calls } = clientFor(() => ({}));
    const sink = io();
    const code = await runMastery(
      client,
      { action: 'attach', breakpointId: 'bp-1', file },
      sink.io,
    );
    expect(code).toBe(0);
    expect(calls[0]).toMatchObject({
      method: 'mastery.attach_evidence',
      params: { breakpoint_id: 'bp-1', evidence_type: 'artifact' },
    });
  });

  it('prints due breakpoints', async () => {
    const { client } = clientFor(() => [
      {
        id: 'bp-1',
        current_stage: 'K4',
        status: 'mastered',
        next_check_at: '2026-12-12T00:00:00.000Z',
      },
    ]);
    const sink = io();
    await runMastery(client, { action: 'due', withinDays: 7 }, sink.io);
    expect(sink.out[0]).toContain('bp-1');
  });

  it('contests evidence', async () => {
    const { client, calls } = clientFor(() => ({
      breakpoint: { id: 'bp-1', current_stage: 'K3', status: 'contested', next_check_at: null },
    }));
    const sink = io();
    await runMastery(
      client,
      { action: 'contest', evidenceId: 'mev-1', reason: '自述不实' },
      sink.io,
    );
    expect(calls[0]).toEqual({
      method: 'mastery.contest',
      params: { evidence_id: 'mev-1', reason: '自述不实' },
    });
    expect(sink.out[0]).toContain('contested');
  });

  it('sends source text to propose_key_points', async () => {
    const file = tempTextFile('RAG = 检索 + 生成。');
    const { client, calls } = clientFor(() => ({
      key_points: [
        {
          title: '定义',
          expected_points: '是什么',
          importance: 'normal',
          target_stage: 'K1',
        },
      ],
    }));
    const sink = io();
    const code = await runMastery(
      client,
      { action: 'propose', breakpointId: 'bp-1', file, sourceRef: 'note#1' },
      sink.io,
    );
    expect(code).toBe(0);
    expect(calls[0]).toMatchObject({
      method: 'mastery.propose_key_points',
      params: { breakpoint_id: 'bp-1', source: 'RAG = 检索 + 生成。', source_ref: 'note#1' },
    });
    expect(sink.out[0]).toContain('K1');
  });

  it('generates questions', async () => {
    const { client, calls } = clientFor(() => ({
      questions: [
        {
          key_point_id: 'kp-1',
          question: 'RAG 是什么',
          mode: 'explain',
          target_stage: 'K1',
          expected_points: '定义',
        },
      ],
    }));
    const sink = io();
    const code = await runMastery(
      client,
      { action: 'gen-questions', breakpointId: 'bp-1' },
      sink.io,
    );
    expect(code).toBe(0);
    expect(calls[0]).toEqual({
      method: 'mastery.generate_questions',
      params: { breakpoint_id: 'bp-1' },
    });
    expect(sink.out[0]).toContain('RAG 是什么');
  });

  it('checks answers and keeps the positional breakpoint id', async () => {
    const file = tempFile({
      breakpoint_id: 'bp-other',
      closed_book: true,
      answers: [{ question_id: 'mq-1', answer: '闭卷回答' }],
      source_refs: ['session:1'],
    });
    const { client, calls } = clientFor(() => ({
      breakpoint: { id: 'bp-1', current_stage: 'K2', status: 'learning', next_check_at: null },
      judge: { model: 'judge-1', stage: 'K2', score: 0.9, passed: true },
    }));
    const sink = io();
    const code = await runMastery(client, { action: 'check', breakpointId: 'bp-1', file }, sink.io);
    expect(code).toBe(0);
    expect(calls[0]).toMatchObject({
      method: 'mastery.check',
      params: {
        breakpoint_id: 'bp-1',
        closed_book: true,
        answers: [{ question_id: 'mq-1', answer: '闭卷回答' }],
      },
    });
    expect(sink.out[0]).toContain('passed=true');
  });
});
