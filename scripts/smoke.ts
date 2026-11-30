import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../apps/gateway/src/app.js';
import type { BudgetDirective, ChatBudget } from '../apps/gateway/src/budget.js';
import type { ChatHarness, ChatSession } from '../apps/gateway/src/harness.js';
import { SqliteSessionRepository } from '../apps/gateway/src/session-store.js';

type RunOptions = NonNullable<Parameters<ChatSession['run']>[1]>;
type HarnessNotification = Parameters<NonNullable<RunOptions['onNotification']>>[0];

const SESSION_ID = 'smoke-session';
const CLIENT_MSG_ID = 'smoke-msg-1';
const TIMEOUT_MS = 5_000;

const directive: BudgetDirective = {
  version: 1,
  sessionId: SESSION_ID,
  issuedAt: 0,
  expiresAt: 0,
  maxSteps: 8,
  maxTurnMs: 600_000,
  dailyUsedTokens: 0,
  dailyLimitTokens: 300_000,
  dailyResetAt: 0,
};

function fakeHarness(): ChatHarness {
  return {
    session(sessionId = SESSION_ID) {
      return {
        id: sessionId,
        run: async (input, options) => {
          const notification = {
            method: 'session.event',
            params: {
              sessionId,
              event: {
                type: 'assistant/message',
                seq: 1,
                data: {
                  step: 1,
                  message: { content: [{ type: 'text', text: `echo:${input}` }] },
                },
              },
            },
          } as HarnessNotification;
          options?.onNotification?.(notification);
          return {
            sessionId,
            finalResponse: `echo:${input}`,
            finishReason: 'stop',
            events: [],
            notifications: [notification],
          };
        },
      };
    },
    close: async () => {},
  };
}

function fakeBudget(): ChatBudget {
  return {
    prepare(sessionId) {
      return {
        directive: { ...directive, sessionId },
        usage: { tokens: 0, usageMissing: 0, invalidLines: 0, unreadableFiles: 0 },
        warning: null,
      };
    },
    record: () => 0,
    clear: () => {},
  };
}

interface RpcSuccess {
  readonly jsonrpc: '2.0';
  readonly id: unknown;
  readonly result: Record<string, unknown>;
  readonly error?: undefined;
}

interface RpcFailure {
  readonly jsonrpc: '2.0';
  readonly id: unknown;
  readonly error: { readonly code: number; readonly message: string };
  readonly result?: undefined;
}

type RpcResponse = RpcSuccess | RpcFailure;

interface SseFrame {
  readonly event: string;
  readonly data: unknown;
}

interface StreamReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
}

interface SseStream {
  readonly frames: Promise<SseFrame[]>;
  cancel(): Promise<void>;
}

async function main(): Promise<void> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'marvis-smoke-'));
  let sessions: SqliteSessionRepository | undefined;
  let stream: SseStream | undefined;

  try {
    const repo = new SqliteSessionRepository(':memory:');
    sessions = repo;
    const app = createApp({
      harness: fakeHarness(),
      budget: fakeBudget(),
      sessions: repo,
      webDist: null,
      cancelDir: path.join(tmp, 'cancel'),
      history: async () => ({ messages: [], lastSeq: null }),
    });

    const health = await app.request('/api/v1/health');
    assertEqual(health.status, 200, 'health status');
    const healthBody = (await health.json()) as Record<string, unknown>;
    assertEqual(healthBody.ok, true, 'health ok');
    assertEqual(healthBody.db, 'ok', 'health db');

    await sessions.upsertSession({ dshSessionId: SESSION_ID, title: 'smoke' });

    const events = await app.request(`/api/v1/events?session_id=${SESSION_ID}&replay=all`);
    assertEqual(events.status, 200, 'events status');
    stream = readSseUntilTurnEnd(events, TIMEOUT_MS);
    // If a later assertion fails before turn.end, this keeps the reader's
    // eventual rejection from becoming an unhandled rejection.
    void stream.frames.catch(() => {});

    const send = await rpc(app, 'chat.send', {
      text: 'hello',
      session_id: SESSION_ID,
      client_msg_id: CLIENT_MSG_ID,
    });
    assertSuccess(send, 'chat.send');
    const turnId = String(send.result.turn_id);
    assertEqual(send.result.session_id, SESSION_ID, 'chat.send session');

    const frames = await stream.frames;
    assert(
      frames.some((frame) => frame.event === 'ready'),
      'ready received',
    );
    const done = frames.find((frame) => frame.event === 'message.done');
    assert(done !== undefined, 'message.done received');
    assertEqual((done.data as Record<string, unknown>).text, 'echo:hello', 'message.done text');
    const end = frames.find((frame) => frame.event === 'turn.end');
    assert(end !== undefined, 'turn.end received');
    assertEqual((end.data as Record<string, unknown>).status, 'ok', 'turn.end status');

    const replay = await rpc(app, 'chat.send', {
      text: 'hello',
      session_id: SESSION_ID,
      client_msg_id: CLIENT_MSG_ID,
    });
    assertSuccess(replay, 'chat.send replay');
    assertEqual(replay.result.replayed, true, 'replay flag');
    assertEqual(replay.result.turn_id, turnId, 'replay turn id');

    const list = await rpc(app, 'session.list', {});
    assertSuccess(list, 'session.list');
    const listed = list.result.sessions as Array<{ id?: unknown }>;
    assertEqual(listed.length, 1, 'session.list count');
    assertEqual(listed[0]?.id, SESSION_ID, 'session.list id');

    console.log('smoke: ok');
    console.log(`  health: ${health.status}`);
    console.log(`  turn: ${turnId}`);
    console.log(`  sse: ${frames.map((frame) => frame.event).join(', ')}`);
    console.log(`  replay: ${String(replay.result.replayed)}`);
    console.log(`  sessions: ${listed.length}`);
  } finally {
    // Unblock a pending SSE read so a failed assertion exits without waiting
    // for the read timeout.
    await stream?.cancel();
    try {
      await sessions?.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
}

async function rpc(
  app: ReturnType<typeof createApp>,
  method: string,
  params: unknown,
): Promise<RpcResponse> {
  const response = await app.request('/api/v1/rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: method, method, params }),
  });
  assertEqual(response.status, 200, `rpc ${method} status`);
  return (await response.json()) as RpcResponse;
}

function readSseUntilTurnEnd(response: Response, timeoutMs: number): SseStream {
  const body = response.body;
  assert(body !== null, 'SSE body');
  const reader = body.getReader();
  return {
    frames: readFrames(reader, timeoutMs),
    cancel: () => reader.cancel().catch(() => {}),
  };
}

async function readFrames(reader: StreamReader, timeoutMs: number): Promise<SseFrame[]> {
  const decoder = new TextDecoder();
  const frames: SseFrame[] = [];
  const deadline = Date.now() + timeoutMs;
  let buffer = '';

  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(1, deadline - Date.now());
      const result = await readWithTimeout(reader, remaining);
      if (result.done || result.value === undefined) {
        break;
      }
      buffer += decoder.decode(result.value, { stream: true }).replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const frame = parseSseFrame(raw);
        if (frame !== null) {
          frames.push(frame);
          if (frame.event === 'turn.end') {
            return frames;
          }
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
    throw new Error(`SSE timeout after ${timeoutMs}ms; frames=${JSON.stringify(frames)}`);
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function readWithTimeout(
  reader: StreamReader,
  timeoutMs: number,
): Promise<{ done: boolean; value?: Uint8Array }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`SSE read timeout after ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([reader.read(), timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function parseSseFrame(raw: string): SseFrame | null {
  let event = 'message';
  const data: string[] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('event:')) {
      event = line.slice('event:'.length).trim();
    } else if (line.startsWith('data:')) {
      data.push(line.slice('data:'.length).trim());
    }
  }
  if (data.length === 0) {
    return null;
  }
  const text = data.join('\n');
  try {
    return { event, data: JSON.parse(text) };
  } catch {
    return { event, data: text };
  }
}

function assertSuccess(response: RpcResponse, label: string): asserts response is RpcSuccess {
  assert(response.error === undefined, `${label} error: ${JSON.stringify(response.error)}`);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`smoke failed: ${message}`);
  }
}

function assertEqual(actual: unknown, expected: unknown, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `smoke failed: ${message}: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
