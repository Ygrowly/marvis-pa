import type { GatewayClient } from './client.js';
import type { CommandIo } from './commands.js';

interface InboxMessage {
  readonly id: string;
  readonly category: string;
  readonly trigger_id: string | null;
  readonly summary: string | null;
  readonly channel: string;
  readonly priority: string;
  readonly sensitivity: string;
  readonly confirmed_at: string | null;
  readonly scheduled_at: string;
  readonly status: string;
  readonly feedback_type: string | null;
}

interface InboxResult {
  readonly messages: readonly InboxMessage[];
  readonly pending_confirmation: number;
  readonly pending: readonly { readonly id: string; readonly category: string }[];
  readonly paused_categories: readonly string[];
}

interface AuthorizationRecord {
  readonly id: string;
  readonly channel: string;
  readonly category: string;
  readonly status: string;
  readonly paused_until: string | null;
  readonly granted_at: string;
}

interface StatsResult {
  readonly from: string;
  readonly to: string;
  readonly total: number;
  readonly by_status: Readonly<Record<string, number>>;
  readonly by_category: Readonly<Record<string, number>>;
  readonly feedback: Readonly<Record<string, number>>;
}

export type InboxCommand =
  | { readonly kind: 'list'; readonly limit?: number; readonly json?: boolean }
  | { readonly kind: 'read'; readonly id: string }
  | { readonly kind: 'answer'; readonly id: string }
  | { readonly kind: 'confirm'; readonly id: string }
  | { readonly kind: 'badcase'; readonly id: string; readonly type: string; readonly note?: string }
  | { readonly kind: 'stats'; readonly days?: number; readonly json?: boolean }
  | {
      readonly kind: 'pause' | 'resume';
      readonly category?: string;
      readonly channel?: string;
      readonly until?: string;
    }
  | { readonly kind: 'auth'; readonly json?: boolean };

const FEEDBACK_TYPES = ['too_early', 'too_late', 'too_frequent', 'irrelevant', 'good'] as const;
const CATEGORIES = [
  'morning_plan',
  'evening_review',
  'weekly_review',
  'issue_followup',
  'mastery_due',
] as const;

export function parseInboxArgs(args: readonly string[]): InboxCommand | string {
  const [subcommand, ...rest] = args;
  if (subcommand === undefined || subcommand.startsWith('--')) {
    return parseList(args);
  }
  switch (subcommand) {
    case 'read':
    case 'answer':
    case 'confirm':
      return parseId(subcommand, rest);
    case 'badcase':
      return parseBadcase(rest);
    case 'stats':
      return parseStats(rest);
    case 'pause':
    case 'resume':
      return parsePause(subcommand, rest);
    case 'auth':
      return parseJsonOnly(rest) === null
        ? 'usage: marvis inbox auth [--json]'
        : { kind: 'auth', ...(parseJsonOnly(rest) === true ? { json: true } : {}) };
    default:
      return `unknown inbox command: ${subcommand}`;
  }
}

export async function runInbox(
  client: GatewayClient,
  command: InboxCommand,
  io: CommandIo,
): Promise<number> {
  switch (command.kind) {
    case 'list':
      return list(client, command, io);
    case 'read':
    case 'answer':
    case 'confirm':
      return transition(client, command.kind, command.id, io);
    case 'badcase':
      return badcase(client, command, io);
    case 'stats':
      return stats(client, command, io);
    case 'pause':
    case 'resume':
      return pauseOrResume(client, command, io);
    case 'auth':
      return auth(client, command.json === true, io);
  }
}

async function list(
  client: GatewayClient,
  command: Extract<InboxCommand, { kind: 'list' }>,
  io: CommandIo,
): Promise<number> {
  const result = await client.rpc<InboxResult>('proactive.inbox', {
    ...(command.limit === undefined ? {} : { limit: command.limit }),
  });
  if (command.json === true) {
    io.out(JSON.stringify(result, null, 2));
    return 0;
  }
  if (result.messages.length === 0) {
    io.out('inbox empty');
  } else {
    for (const message of result.messages) {
      io.out(
        `${message.status.padEnd(9)} ${formatTime(message.scheduled_at)}  ${message.priority.padEnd(6)} ${message.category}: ${message.summary ?? '(no summary)'}  [${message.id}]`,
      );
    }
  }
  if (result.pending_confirmation > 0) {
    io.out(`${result.pending_confirmation} sensitive message(s) waiting for confirmation:`);
    for (const pending of result.pending) {
      io.out(`  pending  ${pending.category}: [${pending.id}]  marvis inbox confirm ${pending.id}`);
    }
  }
  if (result.paused_categories.length > 0) {
    io.out(`paused: ${result.paused_categories.join(', ')} (marvis inbox resume)`);
  }
  return 0;
}

async function transition(
  client: GatewayClient,
  kind: 'read' | 'answer' | 'confirm',
  id: string,
  io: CommandIo,
): Promise<number> {
  const result = await client.rpc<{ message: InboxMessage }>(`proactive.${kind}`, { id });
  io.out(`${kind} ${result.message.id} (${result.message.status})`);
  return 0;
}

async function badcase(
  client: GatewayClient,
  command: Extract<InboxCommand, { kind: 'badcase' }>,
  io: CommandIo,
): Promise<number> {
  const result = await client.rpc<{ message: InboxMessage }>('proactive.badcase', {
    id: command.id,
    type: command.type,
    ...(command.note === undefined ? {} : { note: command.note }),
  });
  io.out(`badcase ${result.message.id}: ${command.type}`);
  return 0;
}

async function stats(
  client: GatewayClient,
  command: Extract<InboxCommand, { kind: 'stats' }>,
  io: CommandIo,
): Promise<number> {
  const result = await client.rpc<StatsResult>('proactive.stats', {
    ...(command.days === undefined ? {} : { days: command.days }),
  });
  if (command.json === true) {
    io.out(JSON.stringify(result, null, 2));
    return 0;
  }
  io.out(`proactive stats ${formatTime(result.from)} .. ${formatTime(result.to)}`);
  io.out(`  total ${result.total}`);
  for (const [status, count] of Object.entries(result.by_status)) {
    io.out(`  ${status}: ${count}`);
  }
  for (const [type, count] of Object.entries(result.feedback)) {
    io.out(`  feedback ${type}: ${count}`);
  }
  return 0;
}

async function pauseOrResume(
  client: GatewayClient,
  command: Extract<InboxCommand, { kind: 'pause' | 'resume' }>,
  io: CommandIo,
): Promise<number> {
  const method = command.kind === 'pause' ? 'proactive.pause' : 'proactive.resume';
  const result = await client.rpc<{ paused?: number; resumed?: number }>(method, {
    ...(command.category === undefined ? {} : { category: command.category }),
    ...(command.channel === undefined ? {} : { channel: command.channel }),
    ...(command.until === undefined ? {} : { until: command.until }),
  });
  if (command.kind === 'pause') {
    io.out(`paused ${result.paused ?? 0} authorization(s)`);
  } else {
    io.out(`resumed ${result.resumed ?? 0} authorization(s)`);
  }
  return 0;
}

async function auth(client: GatewayClient, json: boolean, io: CommandIo): Promise<number> {
  const result = await client.rpc<{ authorizations: readonly AuthorizationRecord[] }>(
    'proactive.list',
  );
  if (json) {
    io.out(JSON.stringify(result, null, 2));
    return 0;
  }
  if (result.authorizations.length === 0) {
    io.out('no authorizations');
    return 0;
  }
  for (const authorization of result.authorizations) {
    const paused =
      authorization.status === 'paused' && authorization.paused_until !== null
        ? ` until ${formatTime(authorization.paused_until)}`
        : '';
    io.out(
      `${authorization.channel.padEnd(3)} ${authorization.category.padEnd(15)} ${authorization.status}${paused}  [${authorization.id}]`,
    );
  }
  return 0;
}

function parseList(args: readonly string[]): InboxCommand | string {
  let limit: number | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--limit') {
      const value = Number(args[index + 1]);
      if (!Number.isSafeInteger(value) || value < 1 || value > 200) {
        return 'invalid value for --limit: expected an integer between 1 and 200';
      }
      limit = value;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  return {
    kind: 'list',
    ...(limit === undefined ? {} : { limit }),
    ...(json ? { json: true } : {}),
  };
}

function parseId(
  kind: 'read' | 'answer' | 'confirm',
  args: readonly string[],
): InboxCommand | string {
  if (args.length !== 1 || args[0] === undefined) {
    return `usage: marvis inbox ${kind} <id>`;
  }
  return { kind, id: args[0] };
}

function parseBadcase(args: readonly string[]): InboxCommand | string {
  const [id, type, ...rest] = args;
  if (id === undefined || type === undefined) {
    return 'usage: marvis inbox badcase <id> <too_early|too_late|too_frequent|irrelevant|good> [--note <text>]';
  }
  if (!(FEEDBACK_TYPES as readonly string[]).includes(type)) {
    return `invalid badcase type: ${type}`;
  }
  let note: string | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    if (rest[index] === '--note') {
      const value = rest[index + 1];
      if (value === undefined) {
        return 'missing value for --note';
      }
      note = value;
      index += 1;
      continue;
    }
    return `unknown option: ${rest[index]}`;
  }
  return { kind: 'badcase', id, type, ...(note === undefined ? {} : { note }) };
}

function parseStats(args: readonly string[]): InboxCommand | string {
  let days: number | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--days') {
      const value = Number(args[index + 1]);
      if (!Number.isSafeInteger(value) || value < 1 || value > 90) {
        return 'invalid value for --days: expected an integer between 1 and 90';
      }
      days = value;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  return {
    kind: 'stats',
    ...(days === undefined ? {} : { days }),
    ...(json ? { json: true } : {}),
  };
}

function parsePause(kind: 'pause' | 'resume', args: readonly string[]): InboxCommand | string {
  let category: string | undefined;
  let channel: string | undefined;
  let until: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === '--category') {
      if (value === undefined) return 'missing value for --category';
      if (!(CATEGORIES as readonly string[]).includes(value)) {
        return `invalid value for --category: expected ${CATEGORIES.join('|')}`;
      }
      category = value;
      index += 1;
      continue;
    }
    if (arg === '--channel') {
      if (value !== 'cli' && value !== 'web') {
        return 'invalid value for --channel: expected cli or web';
      }
      channel = value;
      index += 1;
      continue;
    }
    if (arg === '--until') {
      if (kind === 'resume') {
        return '--until only applies to pause';
      }
      if (value === undefined || Number.isNaN(Date.parse(value))) {
        return 'invalid value for --until: expected an ISO timestamp';
      }
      until = value;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  return {
    kind,
    ...(category === undefined ? {} : { category }),
    ...(channel === undefined ? {} : { channel }),
    ...(until === undefined ? {} : { until }),
  };
}

function parseJsonOnly(args: readonly string[]): boolean | null {
  if (args.length === 0) return false;
  if (args.length === 1 && args[0] === '--json') return true;
  return null;
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function inboxUsage(): string {
  return `usage:
  marvis inbox [--limit <n>] [--json]      list queued messages
  marvis inbox read <id>                   mark a message read
  marvis inbox answer <id>                 mark a message answered
  marvis inbox confirm <id>                confirm a sensitive message
  marvis inbox badcase <id> <type> [--note <text>]
  marvis inbox stats [--days <n>] [--json]
  marvis inbox pause [--category <cat>] [--channel cli|web] [--until <iso>]
  marvis inbox resume [--category <cat>] [--channel cli|web]
  marvis inbox auth [--json]               list delivery authorizations`;
}
