import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { formatReplaySummary, replaySession } from './replay.js';

const DEFAULT_GATEWAY = 'http://127.0.0.1:8787';

async function readJson(res: Response): Promise<unknown> {
  if (!res.ok) {
    throw new Error(`gateway ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

type SseFrame = {
  event: string;
  data: unknown;
};

type StreamOutcome =
  | { kind: 'done'; finalResponse: string }
  | { kind: 'error'; message: string }
  | { kind: 'budget'; message: string };

export type ChatOptions = {
  readonly text: string;
  readonly sessionId?: string;
  readonly extraBudget?: {
    readonly steps?: number;
    readonly minutes?: number;
    readonly tokens?: number;
  };
  /** Stable across retries so the gateway attaches instead of running twice. */
  readonly clientMsgId?: string;
};

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** One initial attempt plus two reconnects. */
const MAX_STREAM_ATTEMPTS = 3;

function parseFrame(frame: string): SseFrame | null {
  let event = 'message';
  const data: string[] = [];

  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) {
      event = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      data.push(line.slice(5).trimStart());
    }
  }

  if (data.length === 0) {
    return null;
  }

  const raw = data.join('\n');
  try {
    return { event, data: JSON.parse(raw) };
  } catch {
    return { event, data: raw };
  }
}

export function handleFrame(frame: SseFrame): StreamOutcome | null {
  if (frame.event === 'session') {
    const sessionId = (frame.data as { sessionId?: unknown }).sessionId;
    if (typeof sessionId === 'string') {
      console.log(`session ${sessionId}`);
    }
    return null;
  }

  if (frame.event === 'notification') {
    const notification = frame.data as {
      method?: unknown;
      params?: { event?: { type?: unknown } };
    };
    const type = notification.params?.event?.type;
    const label =
      typeof type === 'string'
        ? type
        : typeof notification.method === 'string'
          ? notification.method
          : 'notification';
    console.log(`[${label}]`);
    return null;
  }

  if (frame.event === 'budget.warning') {
    const warning = frame.data as { budget?: unknown; used?: unknown; limit?: unknown };
    const percent =
      typeof warning.used === 'number' && typeof warning.limit === 'number' && warning.limit > 0
        ? Math.round((warning.used / warning.limit) * 100)
        : '?';
    console.error(
      `budget warning: ${String(warning.budget)} ${warning.used}/${warning.limit} (${percent}%)`,
    );
    return null;
  }

  if (frame.event === 'budget.exceeded') {
    const hint = (frame.data as { hint?: unknown }).hint;
    return {
      kind: 'budget',
      message: typeof hint === 'string' ? hint : 'budget exceeded',
    };
  }

  if (frame.event === 'done') {
    const finalResponse = (frame.data as { finalResponse?: unknown }).finalResponse;
    return {
      kind: 'done',
      finalResponse: typeof finalResponse === 'string' ? finalResponse : '',
    };
  }

  if (frame.event === 'error') {
    const data = frame.data as { error?: unknown; message?: unknown; hint?: unknown };
    if (data.error === 'budget_exceeded') {
      return {
        kind: 'budget',
        message: typeof data.hint === 'string' ? data.hint : 'budget exceeded',
      };
    }
    const message = data.message;
    return { kind: 'error', message: typeof message === 'string' ? message : 'harness error' };
  }

  return null;
}

export function parseChatArgs(args: readonly string[]): ChatOptions | string {
  const parts: string[] = [];
  const extra: { steps?: number; minutes?: number; tokens?: number } = {};
  let sessionId: string | undefined;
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
    return 'usage: marvis chat [--session <id>] [--extra-steps <n>] [--extra-minutes <n>] [--extra-tokens <n>] <text>';
  }

  return {
    text,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(hasExtra ? { extraBudget: extra } : {}),
  };
}

type StreamAttempt = {
  readonly outcome: StreamOutcome | null;
  readonly sawSession: boolean;
  readonly sessionId: string | null;
};

/**
 * Run a chat turn, reconnecting after a transport failure once the turn is known
 * to have started. Retries reuse `clientMsgId`, so the gateway attaches to the
 * in-flight turn rather than starting a second one.
 */
export async function streamChat(
  options: ChatOptions,
  baseUrl: string,
  fetchImpl: FetchLike = fetch,
): Promise<number> {
  const clientMsgId = options.clientMsgId ?? crypto.randomUUID();
  let sessionId = options.sessionId;

  for (let attempt = 1; attempt <= MAX_STREAM_ATTEMPTS; attempt += 1) {
    const result = await streamOnce(options, baseUrl, clientMsgId, sessionId, fetchImpl);
    if (result.sessionId !== null) {
      sessionId = result.sessionId;
    }
    if (result.outcome !== null) {
      return reportOutcome(result.outcome);
    }
    if (!result.sawSession) {
      break;
    }
    if (attempt === MAX_STREAM_ATTEMPTS) {
      break;
    }
    console.error(`stream interrupted; reconnecting (${attempt}/${MAX_STREAM_ATTEMPTS})...`);
  }

  console.error('stream ended without a final result');
  return 1;
}

async function streamOnce(
  options: ChatOptions,
  baseUrl: string,
  clientMsgId: string,
  sessionId: string | undefined,
  fetchImpl: FetchLike,
): Promise<StreamAttempt> {
  const body: Record<string, unknown> = { text: options.text, clientMsgId };
  if (sessionId !== undefined) {
    body.sessionId = sessionId;
  }
  if (options.extraBudget !== undefined) {
    body.extraBudget = options.extraBudget;
  }

  const res = await fetchImpl(`${baseUrl}/api/v1/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok || !res.body) {
    throw new Error(`gateway ${res.status}: ${await res.text()}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let outcome: StreamOutcome | null = null;
  let sawSession = false;
  let connectedSessionId: string | null = null;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      buffer += decoder.decode(value, { stream: true }).replaceAll('\r\n', '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const frame = parseFrame(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        if (frame) {
          if (frame.event === 'session') {
            sawSession = true;
            const id = (frame.data as { sessionId?: unknown }).sessionId;
            if (typeof id === 'string') {
              connectedSessionId = id;
            }
          }
          outcome = handleFrame(frame) ?? outcome;
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  } catch (error) {
    if (!sawSession) {
      throw error;
    }
    // A terminal frame already seen is final even if the socket dies right after it;
    // only a drop mid-turn is worth another attach.
    return { outcome, sawSession, sessionId: connectedSessionId };
  }

  return { outcome, sawSession, sessionId: connectedSessionId };
}

function reportOutcome(outcome: StreamOutcome): number {
  if (outcome.kind === 'budget') {
    console.error(outcome.message);
    return 3;
  }
  if (outcome.kind === 'error') {
    console.error(outcome.message);
    return 1;
  }
  console.log(`\n${outcome.finalResponse}`);
  return 0;
}

function usage(): string {
  return `marvis — CLI for Marvis PA

usage:
  marvis health
  marvis echo <text>
  marvis chat [--session <id>] [--extra-steps <n>] [--extra-minutes <n>] [--extra-tokens <n>] <text>
  marvis replay <session.jsonl>

exit codes:
  0  ok
  1  error
  2  bad usage
  3  budget exceeded

env:
  MARVIS_GATEWAY_URL  gateway base URL (default ${DEFAULT_GATEWAY})`;
}

export async function run(
  argv: string[],
  baseUrl = process.env.MARVIS_GATEWAY_URL ?? DEFAULT_GATEWAY,
) {
  const [command, ...rest] = argv;

  if (!command || command === 'help' || command === '--help') {
    console.log(usage());
    return 0;
  }

  if (command === 'replay') {
    const file = rest[0];
    if (!file) {
      console.error('usage: marvis replay <session.jsonl>');
      return 2;
    }
    console.log(formatReplaySummary(replaySession(await readFile(file, 'utf8'))));
    return 0;
  }

  if (command === 'health') {
    console.log(JSON.stringify(await readJson(await fetch(`${baseUrl}/api/v1/health`)), null, 2));
    return 0;
  }

  if (command === 'echo') {
    const body = JSON.stringify({
      id: crypto.randomUUID(),
      method: 'echo',
      params: { text: rest.join(' ') },
    });
    const res = await fetch(`${baseUrl}/api/v1/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    console.log(JSON.stringify(await readJson(res), null, 2));
    return 0;
  }

  if (command === 'chat') {
    const parsed = parseChatArgs(rest);
    if (typeof parsed === 'string') {
      console.error(parsed);
      return 2;
    }
    return streamChat(parsed, baseUrl);
  }

  console.error(`unknown command: ${command}`);
  console.error(usage());
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
