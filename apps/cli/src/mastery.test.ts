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

  it('rejects malformed commands', () => {
    expect(parseMasteryArgs(['create', 'goal-1'])).toContain('usage: marvis mastery create');
    expect(parseMasteryArgs(['due', '--days', 'x'])).toBe('invalid value for --days');
    expect(parseMasteryArgs(['keypoints', 'bp-1'])).toContain('--file');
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
});
