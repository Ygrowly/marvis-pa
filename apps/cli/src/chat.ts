import { randomUUID } from 'node:crypto';
import {
  type EventStream,
  type EventStreamOptions,
  GatewayError,
  RpcError,
  type SseFrame,
  UnauthorizedError,
} from './client.js';

const MAX_RECONNECTS = 3;
const RECONNECT_DELAY_MS = 500;
const READY_TIMEOUT_MS = 15_000;
const CLIENT_MSG_ID = /^[A-Za-z0-9._:-]{1,200}$/;

export interface ChatOptions {
  readonly text: string;
  readonly sessionId?: string;
  readonly extraBudget?: {
    readonly steps?: number;
    readonly minutes?: number;
    readonly tokens?: number;
  };
  readonly clientMsgId?: string;
}

export interface ChatIo {
  out(text: string): void;
  err(text: string): void;
  readonly signal?: AbortSignal;
  /** Tests shorten the backoff; production uses the default. */
  readonly reconnectDelayMs?: number;
}

export interface ChatClient {
  rpc<T = unknown>(method: string, params?: unknown, signal?: AbortSignal): Promise<T>;
  openEvents(sessionId: string, options?: EventStreamOptions): Promise<EventStream>;
}

interface ChatSendResult {
  readonly turn_id: string;
  readonly session_id: string;
  readonly replayed?: boolean;
}

interface HistoryMessage {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly seq?: number;
}

interface HistoryResult {
  readonly session_id: string;
  readonly messages: readonly HistoryMessage[];
  readonly last_seq: number | null;
}

interface Connection {
  readonly stream: EventStream;
}

/**
 * Send one turn and render its SSE stream.
 *
 * Ctrl-C aborts rendering only. The turn keeps running until an explicit
 * `chat.cancel`; the exit message carries the command to run.
 */
export async function runChat(
  client: ChatClient,
  options: ChatOptions,
  io: ChatIo,
): Promise<number> {
  const signal = io.signal;
  const sendParams = {
    text: options.text,
    ...(options.sessionId === undefined ? {} : { session_id: options.sessionId }),
    ...(options.extraBudget === undefined ? {} : { extra_budget: options.extraBudget }),
    client_msg_id: options.clientMsgId ?? randomUUID(),
  };

  let sessionId = options.sessionId;
  let turnId: string | undefined;
  let connection: Connection | null = null;
  let lastEventId: string | undefined;
  let lastDshSeq: number | null = null;
  let recoveredThroughSeq: number | null = null;
  let lastErrorMessage: string | undefined;
  let budgetMessage: string | undefined;

  const interrupted = (): number => {
    if (turnId !== undefined) {
      io.err(`interrupted; turn ${turnId} is still running.`);
      io.err(`cancel it with: marvis cancel ${turnId}`);
    } else {
      io.err('interrupted');
    }
    return 130;
  };

  if (isAborted(signal)) {
    return interrupted();
  }

  // An existing session is known before the send, so subscribe first and avoid
  // losing turn.start / early errors.
  if (sessionId !== undefined) {
    try {
      connection = await connect(client, sessionId, { signal });
    } catch (error) {
      if (isAbortError(error) || isAborted(signal)) {
        return interrupted();
      }
      if (error instanceof UnauthorizedError) {
        io.err('unauthorized: run `marvis login`');
        return 1;
      }
      reportError(error, io);
      return 1;
    }
  }

  let sent: ChatSendResult;
  try {
    sent = await sendWithRetry(client, sendParams, signal);
  } catch (error) {
    if (connection !== null) {
      await connection.stream.close();
    }
    if (isAbortError(error) || isAborted(signal)) {
      return interrupted();
    }
    reportSendError(error, io);
    return 1;
  }

  turnId = sent.turn_id;
  sessionId = sent.session_id;
  io.err(`session ${sessionId}  turn ${turnId}`);

  // A new session has no id until chat.send returns; a replayed send may have
  // started before this client subscribed. In both cases replay the ring so a
  // fast turn cannot finish unseen.
  if (connection === null || sent.replayed === true) {
    if (connection !== null) {
      await connection.stream.close();
    }
    connection = null;
    try {
      connection = await connect(client, sessionId, { signal, replayAll: true });
    } catch (error) {
      if (isAbortError(error) || isAborted(signal)) {
        return interrupted();
      }
      if (error instanceof UnauthorizedError) {
        io.err('unauthorized while connecting the event stream; run `marvis login`');
      } else {
        io.err(`turn started but the event stream failed: ${errorMessage(error)}`);
      }
      io.err(`check it with: marvis history ${sessionId}`);
      io.err(`cancel it with: marvis cancel ${turnId}`);
      return 1;
    }
  }

  let attempts = 0;
  let recovered = false;
  const processedFrames = new Set<string>();

  const handleFrame = async (frame: SseFrame): Promise<number | null> => {
    if (frame.id !== undefined) {
      if (processedFrames.has(frame.id)) {
        return null;
      }
      processedFrames.add(frame.id);
      lastEventId = frame.id;
    }
    const seq = dshSequence(frame, sessionId);
    if (seq !== null) {
      lastDshSeq = lastDshSeq === null ? seq : Math.max(lastDshSeq, seq);
    }

    if (frame.event === 'heartbeat' || frame.event === 'ready') {
      return null;
    }
    if (frame.event === 'resync') {
      if (!recovered) {
        recovered = true;
        io.err('event history gap; recovering the transcript...');
        const cursor = await recoverHistory(client, sessionId, lastDshSeq, io);
        lastDshSeq = maxSeq(lastDshSeq, cursor);
        // History already covered these events; skip the matching live copies
        // that were queued between the resubscribe and the history read.
        recoveredThroughSeq = maxSeq(recoveredThroughSeq, cursor);
      }
      return null;
    }
    if (frame.event === 'budget.warning') {
      if (!belongsToTurn(frame.data, turnId)) {
        return null;
      }
      io.err(formatBudgetWarning(frame.data));
      return null;
    }
    if (frame.event === 'budget.exceeded') {
      if (!belongsToTurn(frame.data, turnId)) {
        return null;
      }
      budgetMessage = readBudgetMessage(frame.data);
      io.err(budgetMessage);
      return null;
    }
    if (frame.event === 'error') {
      if (!belongsToTurn(frame.data, turnId)) {
        return null;
      }
      lastErrorMessage = readErrorMessage(frame.data);
      io.err(`error: ${lastErrorMessage}`);
      return null;
    }
    if (frame.event === 'message.done') {
      if (!belongsToTurn(frame.data, turnId)) {
        return null;
      }
      if (seq !== null && recoveredThroughSeq !== null && seq <= recoveredThroughSeq) {
        // The transcript fetch already printed this message.
        return null;
      }
      const text = readString(frame.data, 'text');
      if (text !== undefined && text.length > 0) {
        writeMessage(io, text);
      }
      return null;
    }
    if (frame.event === 'tool.call') {
      if (!belongsToTurn(frame.data, turnId)) {
        return null;
      }
      const name = readString(frame.data, 'name');
      io.err(`[tool] ${name ?? 'call'}`);
      return null;
    }
    if (frame.event === 'tool.result') {
      if (!belongsToTurn(frame.data, turnId)) {
        return null;
      }
      if (readBoolean(frame.data, 'is_error') === true) {
        io.err('[tool] failed');
      }
      return null;
    }
    if (frame.event === 'turn.end') {
      if (!belongsToTurn(frame.data, turnId)) {
        return null;
      }
      const status = readString(frame.data, 'status');
      if (status === 'ok') {
        return 0;
      }
      if (status === 'cancelled') {
        io.err('turn cancelled');
        return 130;
      }
      if (status === 'budget') {
        if (budgetMessage === undefined) {
          io.err('budget exceeded');
        }
        return 3;
      }
      const message = readString(frame.data, 'message');
      if (message !== undefined && message !== lastErrorMessage) {
        io.err(`error: ${message}`);
      }
      return 1;
    }

    return null;
  };

  while (true) {
    if (connection === null) {
      if (attempts >= MAX_RECONNECTS) {
        break;
      }
      io.err(`stream disconnected; reconnecting (${attempts + 1}/${MAX_RECONNECTS})...`);
      attempts += 1;
      try {
        await delay(io.reconnectDelayMs ?? RECONNECT_DELAY_MS, signal);
      } catch {
        return interrupted();
      }
      if (isAborted(signal)) {
        return interrupted();
      }
      try {
        connection = await connect(client, sessionId, {
          lastEventId,
          replayAll: lastEventId === undefined,
          signal,
        });
        recovered = false;
      } catch (error) {
        if (isAbortError(error) || isAborted(signal)) {
          return interrupted();
        }
        if (error instanceof UnauthorizedError) {
          io.err('unauthorized: run `marvis login`');
          return 1;
        }
        io.err(`reconnect failed: ${errorMessage(error)}`);
        continue;
      }
    }

    try {
      for await (const frame of connection.stream.frames) {
        const outcome = await handleFrame(frame);
        if (outcome !== null) {
          await connection.stream.close();
          return outcome;
        }
        // A stream that delivered frames was healthy; give the next drop a
        // fresh reconnect budget instead of counting a long-lived stream.
        attempts = 0;
      }
    } catch (error) {
      if (isAbortError(error) || isAborted(signal)) {
        await connection.stream.close();
        return interrupted();
      }
    }

    await connection.stream.close();
    connection = null;
  }

  io.err('event stream ended before turn.end');
  if (turnId !== undefined) {
    io.err(`the turn may still be running; check with: marvis history ${sessionId}`);
    io.err(`cancel it with: marvis cancel ${turnId}`);
  }
  return 1;
}

async function connect(
  client: ChatClient,
  sessionId: string,
  options: EventStreamOptions,
): Promise<Connection> {
  const stream = await client.openEvents(sessionId, options);
  try {
    const first = await nextFrame(stream, READY_TIMEOUT_MS);
    if (first.done) {
      throw new GatewayError('event stream closed before ready');
    }
    if (first.value.event !== 'ready') {
      throw new GatewayError(`expected ready, got ${first.value.event}`);
    }
  } catch (error) {
    await stream.close();
    throw error;
  }
  return { stream };
}

/** Headers can arrive without any SSE frame; do not hang before `ready`. */
function nextFrame(stream: EventStream, timeoutMs: number): Promise<IteratorResult<SseFrame>> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new GatewayError('event stream did not become ready')),
      timeoutMs,
    );
  });
  return Promise.race([stream.frames.next(), timeout]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

async function sendWithRetry(
  client: ChatClient,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<ChatSendResult> {
  try {
    return await client.rpc<ChatSendResult>('chat.send', params, signal);
  } catch (error) {
    if (error instanceof RpcError || error instanceof UnauthorizedError || isAbortError(error)) {
      throw error;
    }
    if (error instanceof GatewayError && error.status !== undefined && error.status < 500) {
      throw error;
    }
    await delay(RECONNECT_DELAY_MS, signal);
    return client.rpc<ChatSendResult>('chat.send', params, signal);
  }
}

async function recoverHistory(
  client: ChatClient,
  sessionId: string,
  lastSeq: number | null,
  io: ChatIo,
): Promise<number | null> {
  let history: HistoryResult;
  try {
    history = await client.rpc<HistoryResult>('session.history', {
      session_id: sessionId,
      limit: 20,
    });
  } catch (error) {
    if (isAbortError(error) || (error instanceof RpcError && error.code === 4004)) {
      return lastSeq;
    }
    io.err(`history unavailable: ${errorMessage(error)}`);
    return lastSeq;
  }

  const assistants = history.messages.filter((message) => {
    if (message.role !== 'assistant') {
      return false;
    }
    if (lastSeq === null) {
      return true;
    }
    return message.seq !== undefined && message.seq > lastSeq;
  });
  // With no cursor, print only the latest assistant message: the user has
  // already seen the rest of the session, and a gap must not dump the whole log.
  const selected = lastSeq === null ? assistants.slice(-1) : assistants;
  if (selected.length > 0) {
    io.err(`[history] recovered ${selected.length} message(s)`);
    for (const message of selected) {
      writeMessage(io, message.text);
    }
  }
  return maxSeq(history.last_seq, lastSeq);
}

function reportSendError(error: unknown, io: ChatIo): void {
  if (error instanceof UnauthorizedError) {
    io.err('unauthorized: run `marvis login`');
    return;
  }
  if (error instanceof RpcError) {
    switch (error.code) {
      case 4090:
        io.err('session busy: another turn is running in this session');
        return;
      case 4004:
        io.err('session not found: omit --session to start a new session');
        return;
      case 4091:
        io.err('client_msg_id is already used by another session');
        return;
      case -32602:
        io.err(`invalid request: ${error.message}`);
        return;
      default:
        io.err(`gateway error (${error.code}): ${error.message}`);
        return;
    }
  }
  reportError(error, io);
}

function reportError(error: unknown, io: ChatIo): void {
  io.err(errorMessage(error));
}

function writeMessage(io: ChatIo, text: string): void {
  io.out(text.endsWith('\n') ? text : `${text}\n`);
}

function formatBudgetWarning(data: unknown): string {
  const budget = readString(data, 'budget') ?? 'budget';
  const used = readNumber(data, 'used');
  const limit = readNumber(data, 'limit');
  if (used !== undefined && limit !== undefined && limit > 0) {
    return `budget warning: ${budget} ${used}/${limit} (${Math.round((used / limit) * 100)}%)`;
  }
  return `budget warning: ${budget}`;
}

function readBudgetMessage(data: unknown): string {
  return readString(data, 'hint') ?? readString(data, 'message') ?? 'budget exceeded';
}

function readErrorMessage(data: unknown): string {
  return readString(data, 'message') ?? readString(data, 'code') ?? 'turn failed';
}

function belongsToTurn(data: unknown, turnId: string | undefined): boolean {
  const value = readString(data, 'turn_id');
  return value === undefined || turnId === undefined || value === turnId;
}

function maxSeq(a: number | null, b: number | null): number | null {
  if (a === null) {
    return b;
  }
  if (b === null) {
    return a;
  }
  return Math.max(a, b);
}

function dshSequence(frame: SseFrame, sessionId: string): number | null {
  if (frame.id === undefined) {
    return null;
  }
  const prefix = `d:${sessionId}:`;
  if (!frame.id.startsWith(prefix)) {
    return null;
  }
  const seq = Number(frame.id.slice(prefix.length));
  return Number.isSafeInteger(seq) ? seq : null;
}

function readString(value: unknown, key: string): string | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === 'string' ? raw : undefined;
}

function readNumber(value: unknown, key: string): number | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

function readBoolean(value: unknown, key: string): boolean | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === 'boolean' ? raw : undefined;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.reject(abortError());
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

export function parseChatArgs(args: readonly string[]): ChatOptions | string {
  const parts: string[] = [];
  const extra: { steps?: number; minutes?: number; tokens?: number } = {};
  let sessionId: string | undefined;
  let clientMsgId: string | undefined;
  let hasExtra = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      continue;
    }
    if (arg === '--session') {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) {
        return 'missing value for --session';
      }
      sessionId = value;
      index += 1;
      continue;
    }
    if (arg === '--client-msg-id') {
      const value = args[index + 1];
      if (value === undefined || !CLIENT_MSG_ID.test(value)) {
        return 'invalid value for --client-msg-id: expected 1-200 safe characters';
      }
      clientMsgId = value;
      index += 1;
      continue;
    }
    if (arg === '--extra-steps' || arg === '--extra-minutes' || arg === '--extra-tokens') {
      const value = args[index + 1];
      const amount = Number(value);
      if (value === undefined || !Number.isSafeInteger(amount) || amount < 1) {
        return `invalid value for ${arg}: expected a positive integer`;
      }
      extra[arg.slice('--extra-'.length) as 'steps' | 'minutes' | 'tokens'] = amount;
      hasExtra = true;
      index += 1;
      continue;
    }
    if (arg.startsWith('--')) {
      return `unknown option: ${arg}`;
    }
    parts.push(arg);
  }

  const text = parts.join(' ').trim();
  if (text.length === 0) {
    return 'usage: marvis chat [--session <id>] [--client-msg-id <id>] [--extra-steps <n>] [--extra-minutes <n>] [--extra-tokens <n>] <text>';
  }

  return {
    text,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(clientMsgId !== undefined ? { clientMsgId } : {}),
    ...(hasExtra ? { extraBudget: extra } : {}),
  };
}
