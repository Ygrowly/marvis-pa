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

type StreamOutcome = { kind: 'done'; finalResponse: string } | { kind: 'error'; message: string };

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

function handleFrame(frame: SseFrame): StreamOutcome | null {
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

  if (frame.event === 'done') {
    const finalResponse = (frame.data as { finalResponse?: unknown }).finalResponse;
    return {
      kind: 'done',
      finalResponse: typeof finalResponse === 'string' ? finalResponse : '',
    };
  }

  if (frame.event === 'error') {
    const message = (frame.data as { message?: unknown }).message;
    return { kind: 'error', message: typeof message === 'string' ? message : 'harness error' };
  }

  return null;
}

async function streamChat(text: string, baseUrl: string): Promise<number> {
  const res = await fetch(`${baseUrl}/api/v1/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });

  if (!res.ok || !res.body) {
    throw new Error(`gateway ${res.status}: ${await res.text()}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let outcome: StreamOutcome | null = null;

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
        outcome = handleFrame(frame) ?? outcome;
      }
      boundary = buffer.indexOf('\n\n');
    }
  }

  if (outcome?.kind === 'error') {
    console.error(outcome.message);
    return 1;
  }
  if (outcome?.kind === 'done') {
    console.log(`\n${outcome.finalResponse}`);
    return 0;
  }

  console.error('stream ended without a final result');
  return 1;
}

function usage(): string {
  return `marvis — CLI for Marvis PA

usage:
  marvis health
  marvis echo <text>
  marvis chat <text>
  marvis replay <session.jsonl>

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
    const text = rest.join(' ');
    if (!text) {
      console.error('usage: marvis chat <text>');
      return 2;
    }
    return streamChat(text, baseUrl);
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
