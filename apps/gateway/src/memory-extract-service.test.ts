import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openGatewayDatabase } from './db.js';
import type { ExtractModel, ExtractModelRequest } from './memory-extract-model.js';
import { SqliteExtractRunRepository } from './memory-extract-runs.js';
import { MemoryExtractService } from './memory-extract-service.js';
import { SqliteMemoryRepository } from './memory-store.js';
import { SqliteSessionRepository } from './session-store.js';

const SESSION_ID = 'session-svc';
const BASE_TIME = Date.parse('2026-11-30T08:00:00.000Z');

let tempDir: string | undefined;
let db: DatabaseSync;

beforeEach(() => {
  db = openGatewayDatabase(':memory:');
});

afterEach(() => {
  db.close();
  if (tempDir !== undefined) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

class FakeModel implements ExtractModel {
  readonly name = 'fake-model';
  readonly calls: ExtractModelRequest[] = [];
  private readonly responses: string[];

  constructor(...responses: string[]) {
    this.responses = responses;
  }

  async complete(request: ExtractModelRequest) {
    this.calls.push(request);
    const next = this.responses.shift();
    if (next === undefined) {
      throw new Error('no fake response left');
    }
    return { text: next, model: this.name, costUsd: null };
  }
}

/** First call blocks until `release()`, so a second run can overlap it. */
class GatedModel implements ExtractModel {
  readonly name = 'gated-model';
  readonly calls: ExtractModelRequest[] = [];
  private readonly responses: string[];
  private readonly gate: Promise<void>;
  private readonly started: Promise<void>;
  private releaseGate: (() => void) | undefined;
  private markStarted: (() => void) | undefined;

  constructor(...responses: string[]) {
    this.responses = responses;
    this.gate = new Promise((resolve) => {
      this.releaseGate = resolve;
    });
    this.started = new Promise((resolve) => {
      this.markStarted = resolve;
    });
  }

  async complete(request: ExtractModelRequest) {
    this.calls.push(request);
    this.markStarted?.();
    await this.gate;
    const next = this.responses.shift();
    if (next === undefined) {
      throw new Error('no fake response left');
    }
    return { text: next, model: this.name, costUsd: null };
  }

  firstCall(): Promise<void> {
    return this.started;
  }

  release(): void {
    this.releaseGate?.();
  }
}

function logLine(seq: number, text: string): string {
  return JSON.stringify({
    type: 'user/message',
    seq,
    time: BASE_TIME + seq * 1_000,
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  });
}

function dshHomeWith(lines: readonly string[]): string {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvis-extract-service-'));
  const dir = path.join(tempDir, 'sessions', '--project--', SESSION_ID);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), `${lines.join('\n')}\n`);
  return tempDir;
}

function candidate(content: string, sourceRef: string): string {
  return JSON.stringify({
    memories: [
      {
        kind: 'preference',
        content,
        origin: 'user_stated',
        sensitivity: 'normal',
        importance: 6,
        observed_at: '2026-11-30',
        source_event_ids: [sourceRef],
        action: 'create',
        target_memory_id: null,
      },
    ],
    skipped: [],
  });
}

function buildService(dshHome: string, model: ExtractModel) {
  const memory = new SqliteMemoryRepository(db, { now: () => BASE_TIME });
  const runs = new SqliteExtractRunRepository(db, { now: () => BASE_TIME });
  const sessions = new SqliteSessionRepository(db);
  const service = new MemoryExtractService({
    dshHome,
    memory,
    runs,
    sessions,
    model,
    logger: { warn: () => {} },
  });
  return { service, memory, runs, sessions };
}

describe('MemoryExtractService', () => {
  it('extracts one session on manual trigger', async () => {
    const dshHome = dshHomeWith([logLine(1, '我习惯早上写代码')]);
    const model = new FakeModel(candidate('习惯早上写代码', `${SESSION_ID}:1`));
    const { service, memory, runs } = buildService(dshHome, model);

    const run = await service.extractSession(SESSION_ID, 'manual');

    expect(run.status).toBe('completed');
    expect(run.trigger).toBe('manual');
    expect(run.fromEventId).toBe(`${SESSION_ID}:0`);
    expect(run.toEventId).toBe(`${SESSION_ID}:1`);
    expect(run.counts.candidatesCreated).toBe(1);
    expect(await memory.list({ status: 'active' })).toHaveLength(1);
    expect(await runs.list({ sessionId: SESSION_ID })).toHaveLength(1);
  });

  it('rejects an unsafe session id before reading the log', async () => {
    const { service } = buildService(dshHomeWith([]), new FakeModel());
    await expect(service.extractSession('../escape', 'manual')).rejects.toThrow(
      'unsafe session id',
    );
  });

  it('catches up after the newest completed run', async () => {
    const dshHome = dshHomeWith([logLine(1, '我习惯早上写代码')]);
    const model = new FakeModel(
      candidate('习惯早上写代码', `${SESSION_ID}:1`),
      candidate('喜欢安静的环境', `${SESSION_ID}:2`),
    );
    const { service, memory, runs, sessions } = buildService(dshHome, model);

    await service.extractSession(SESSION_ID, 'manual');
    fs.appendFileSync(
      path.join(dshHome, 'sessions', '--project--', SESSION_ID, 'session.v4.jsonl'),
      `${logLine(2, '我喜欢安静的环境')}\n`,
    );
    await sessions.upsertSession({ dshSessionId: SESSION_ID });

    const result = await service.catchUp({ limit: 5 });

    expect(result).toEqual({ scanned: 1, extracted: 1, skipped: 0, failed: 0 });
    const catchUpRun = (await runs.list({ sessionId: SESSION_ID })).find(
      (run) => run.trigger === 'catch_up',
    );
    expect(catchUpRun?.fromEventId).toBe(`${SESSION_ID}:2`);
    expect(catchUpRun?.toEventId).toBe(`${SESSION_ID}:2`);
    expect(await memory.list({ status: 'active' })).toHaveLength(2);
  });

  it('resumes session_end after the newest completed run', async () => {
    const dshHome = dshHomeWith([logLine(1, '我习惯早上写代码')]);
    const model = new FakeModel(
      candidate('习惯早上写代码', `${SESSION_ID}:1`),
      candidate('喜欢安静的环境', `${SESSION_ID}:2`),
    );
    const { service, runs } = buildService(dshHome, model);

    await service.extractSession(SESSION_ID, 'manual');
    fs.appendFileSync(
      path.join(dshHome, 'sessions', '--project--', SESSION_ID, 'session.v4.jsonl'),
      `${logLine(2, '我喜欢安静的环境')}\n`,
    );
    service.extractOnSessionEnd(SESSION_ID);

    await vi.waitFor(async () => {
      const list = await runs.list({ sessionId: SESSION_ID });
      expect(list.some((run) => run.trigger === 'session_end')).toBe(true);
    });
    const endRun = (await runs.list({ sessionId: SESSION_ID })).find(
      (run) => run.trigger === 'session_end',
    );
    expect(endRun?.fromEventId).toBe(`${SESSION_ID}:2`);
    expect(endRun?.toEventId).toBe(`${SESSION_ID}:2`);
  });

  it('serializes overlapping session_end and catch-up runs', async () => {
    const dshHome = dshHomeWith([logLine(1, '我习惯早上写代码')]);
    const model = new GatedModel(candidate('习惯早上写代码', `${SESSION_ID}:1`));
    const { service, memory, runs, sessions } = buildService(dshHome, model);
    await sessions.upsertSession({ dshSessionId: SESSION_ID });

    service.extractOnSessionEnd(SESSION_ID);
    await model.firstCall();

    const catchUp = service.catchUp({ limit: 5 });
    // Give catch-up time to reach the session lock. Without the lock it would
    // start a second run and call the model while the first is still running.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(model.calls).toHaveLength(1);
    expect(await runs.list({ sessionId: SESSION_ID })).toHaveLength(1);

    model.release();
    const result = await catchUp;

    expect(result).toEqual({ scanned: 1, extracted: 0, skipped: 1, failed: 0 });
    expect(model.calls).toHaveLength(1);
    expect(await runs.list({ sessionId: SESSION_ID })).toHaveLength(1);
    expect(await memory.list({ status: 'active' })).toHaveLength(1);
  });

  it('recomputes the resume window for a queued catch-up', async () => {
    const dshHome = dshHomeWith([logLine(1, '我习惯早上写代码')]);
    const model = new GatedModel(
      candidate('习惯早上写代码', `${SESSION_ID}:1`),
      candidate('喜欢安静的环境', `${SESSION_ID}:2`),
    );
    const { service, memory, runs, sessions } = buildService(dshHome, model);
    await sessions.upsertSession({ dshSessionId: SESSION_ID });

    service.extractOnSessionEnd(SESSION_ID);
    // The first run has already read the log and is waiting on the model.
    await model.firstCall();
    fs.appendFileSync(
      path.join(dshHome, 'sessions', '--project--', SESSION_ID, 'session.v4.jsonl'),
      `${logLine(2, '我喜欢安静的环境')}\n`,
    );

    const catchUp = service.catchUp({ limit: 5 });
    model.release();
    const result = await catchUp;

    expect(result).toEqual({ scanned: 1, extracted: 1, skipped: 0, failed: 0 });
    const runList = await runs.list({ sessionId: SESSION_ID });
    expect(runList).toHaveLength(2);
    const catchUpRun = runList.find((run) => run.trigger === 'catch_up');
    expect(catchUpRun?.fromEventId).toBe(`${SESSION_ID}:2`);
    expect(catchUpRun?.toEventId).toBe(`${SESSION_ID}:2`);
    expect(await memory.list({ status: 'active' })).toHaveLength(2);
  });

  it('does not create a run row when catch-up has nothing new', async () => {
    const dshHome = dshHomeWith([logLine(1, '我习惯早上写代码')]);
    const model = new FakeModel(candidate('习惯早上写代码', `${SESSION_ID}:1`));
    const { service, runs, sessions } = buildService(dshHome, model);

    await service.extractSession(SESSION_ID, 'manual');
    await sessions.upsertSession({ dshSessionId: SESSION_ID });

    const result = await service.catchUp({ limit: 5 });

    expect(result).toEqual({ scanned: 1, extracted: 0, skipped: 1, failed: 0 });
    expect(await runs.list({ sessionId: SESSION_ID })).toHaveLength(1);
  });

  it('skips indexed sessions whose log is gone', async () => {
    const dshHome = dshHomeWith([]);
    const { service, runs, sessions } = buildService(dshHome, new FakeModel());

    await sessions.upsertSession({ dshSessionId: 'session-missing' });
    const result = await service.catchUp({ limit: 5 });

    expect(result).toEqual({ scanned: 1, extracted: 0, skipped: 1, failed: 0 });
    expect(await runs.list()).toHaveLength(0);
  });
});
