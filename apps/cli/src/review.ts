import { readFileSync } from 'node:fs';
import type { GatewayClient } from './client.js';
import type { CommandIo } from './commands.js';

interface ApiReview {
  readonly id: string;
  readonly week_start: string;
  readonly week_end: string;
  readonly status: string;
  readonly goal_snapshot: {
    readonly goals: readonly { readonly title: string }[];
  };
  readonly stats: {
    readonly dispatch: {
      readonly plans: number;
      readonly items: { readonly done: number; readonly partial: number; readonly missed: number };
    };
    readonly mistakes: { readonly open: number };
  };
  readonly threshold_check: {
    readonly checks: readonly { readonly status: string }[];
  };
  readonly errors: readonly unknown[];
  readonly solutions: readonly unknown[];
  readonly skip_reason: string | null;
  readonly closed_at: string | null;
}

interface ApiMistake {
  readonly id: string;
  readonly type: string;
  readonly description: string;
  readonly cause: string;
  readonly elimination_action: string | null;
  readonly occurrence_count: number;
  readonly status: string;
  readonly upgrade_suggested: boolean;
  readonly upgraded_rule_ref: string | null;
}

interface ApiDue {
  readonly review: ApiReview;
  readonly overdue: boolean;
}

interface ApiStats {
  readonly reviews: {
    readonly total: number;
    readonly draft: number;
    readonly sent: number;
    readonly in_progress: number;
    readonly closed: number;
    readonly skipped: number;
    readonly closed_rate: number | null;
  };
  readonly mistakes: {
    readonly total: number;
    readonly open: number;
    readonly eliminated: number;
    readonly upgraded: number;
    readonly high_occurrence: number;
  };
}

export type ReviewCommand =
  | { readonly kind: 'prepare'; readonly week?: string; readonly json?: boolean }
  | {
      readonly kind: 'get';
      readonly id?: string;
      readonly week?: string;
      readonly json?: boolean;
    }
  | { readonly kind: 'send'; readonly id: string; readonly json?: boolean }
  | {
      readonly kind: 'update';
      readonly id: string;
      readonly patch: Readonly<Record<string, unknown>>;
      readonly json?: boolean;
    }
  | { readonly kind: 'close'; readonly id: string; readonly json?: boolean }
  | {
      readonly kind: 'skip';
      readonly id: string;
      readonly reason: string;
      readonly json?: boolean;
    }
  | { readonly kind: 'due'; readonly date?: string; readonly json?: boolean }
  | {
      readonly kind: 'stats';
      readonly from: string;
      readonly to: string;
      readonly json?: boolean;
    }
  | {
      readonly kind: 'mistake-add';
      readonly type: string;
      readonly description: string;
      readonly cause: string;
      readonly action?: string;
      readonly label?: string;
      readonly json?: boolean;
    }
  | {
      readonly kind: 'mistake-list';
      readonly type?: string;
      readonly status?: string;
      readonly limit?: number;
      readonly json?: boolean;
    }
  | {
      readonly kind: 'mistake-update';
      readonly id: string;
      readonly patch: Readonly<Record<string, unknown>>;
      readonly json?: boolean;
    };

const MISTAKE_TYPES = ['careless', 'others_wrong', 'unknown', 'others_right'] as const;
const MISTAKE_STATUSES = ['open', 'eliminated', 'upgraded'] as const;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isValidDateKey(value: string): boolean {
  if (!DATE_PATTERN.test(value)) {
    return false;
  }
  const [year, month, day] = value.split('-').map(Number);
  if (year === undefined || month === undefined || day === undefined) {
    return false;
  }
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

/** Week keys always start on Saturday; catch it in the CLI so exit code is 2. */
function isSaturdayDateKey(value: string): boolean {
  if (!isValidDateKey(value)) {
    return false;
  }
  const [year, month, day] = value.split('-').map(Number);
  if (year === undefined || month === undefined || day === undefined) {
    return false;
  }
  return new Date(year, month - 1, day).getDay() === 6;
}

export function parseReviewArgs(args: readonly string[]): ReviewCommand | string {
  const [subcommand, ...rest] = args;
  switch (subcommand) {
    case 'prepare':
      return parsePrepare(rest);
    case 'get':
      return parseGet(rest);
    case 'send':
      return parseSingleId('send', rest);
    case 'update':
      return parseUpdate(rest);
    case 'close':
      return parseSingleId('close', rest);
    case 'skip':
      return parseSkip(rest);
    case 'due':
      return parseDue(rest);
    case 'stats':
      return parseStats(rest);
    case 'mistake-add':
      return parseMistakeAdd(rest);
    case 'mistake-list':
      return parseMistakeList(rest);
    case 'mistake-update':
      return parseMistakeUpdate(rest);
    default:
      return reviewUsage();
  }
}

export async function runReview(
  client: GatewayClient,
  command: ReviewCommand,
  io: CommandIo,
): Promise<number> {
  switch (command.kind) {
    case 'prepare': {
      const result = await client.rpc<{ review: ApiReview }>('review.prepare', {
        ...(command.week === undefined ? {} : { week_start: command.week }),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      printReview(result.review, io);
      return 0;
    }
    case 'get': {
      const result = await client.rpc<{ review: ApiReview | null }>('review.get', {
        ...(command.id === undefined ? {} : { id: command.id }),
        ...(command.week === undefined ? {} : { week_start: command.week }),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      if (result.review === null) {
        if (command.id !== undefined) {
          io.out(`no review with id ${command.id}`);
          return 1;
        }
        io.out('no review for that week');
        return 0;
      }
      printReview(result.review, io);
      return 0;
    }
    case 'send': {
      const result = await client.rpc<{ review: ApiReview }>('review.send', { id: command.id });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      printReview(result.review, io);
      return 0;
    }
    case 'update': {
      const result = await client.rpc<{ review: ApiReview }>('review.update', {
        ...command.patch,
        id: command.id,
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      printReview(result.review, io);
      return 0;
    }
    case 'close': {
      const result = await client.rpc<{ review: ApiReview }>('review.close', { id: command.id });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      printReview(result.review, io);
      return 0;
    }
    case 'skip': {
      const result = await client.rpc<{ review: ApiReview }>('review.skip', {
        id: command.id,
        reason: command.reason,
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      printReview(result.review, io);
      return 0;
    }
    case 'due': {
      const result = await client.rpc<{ reviews: readonly ApiDue[] }>('review.due', {
        ...(command.date === undefined ? {} : { date: command.date }),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      if (result.reviews.length === 0) {
        io.out('no open reviews');
        return 0;
      }
      for (const entry of result.reviews) {
        const marker = entry.overdue ? 'overdue' : 'open';
        io.out(
          `${marker.padEnd(7)} ${entry.review.week_start}..${entry.review.week_end} ${entry.review.status} [${entry.review.id}]`,
        );
      }
      return 0;
    }
    case 'stats': {
      const result = await client.rpc<ApiStats>('review.stats', {
        from: command.from,
        to: command.to,
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      io.out(`review stats ${command.from} .. ${command.to}`);
      io.out(
        `  reviews ${result.reviews.total}: closed ${result.reviews.closed} / skipped ${result.reviews.skipped} / open ${result.reviews.draft + result.reviews.sent + result.reviews.in_progress}`,
      );
      io.out(`  closed rate ${result.reviews.closed_rate ?? 'n/a'}`);
      io.out(
        `  mistakes ${result.mistakes.total}: open ${result.mistakes.open} / eliminated ${result.mistakes.eliminated} / upgraded ${result.mistakes.upgraded} / high occurrence ${result.mistakes.high_occurrence}`,
      );
      return 0;
    }
    case 'mistake-add': {
      const result = await client.rpc<{
        mistake: ApiMistake;
        deduplicated: boolean;
        upgrade_suggested: boolean;
      }>('review.mistake_add', {
        type: command.type,
        description: command.description,
        cause: command.cause,
        ...(command.action === undefined ? {} : { elimination_action: command.action }),
        ...(command.label === undefined ? {} : { category_label: command.label }),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      const prefix = result.deduplicated ? 'updated' : 'added';
      io.out(
        `${prefix} mistake ${result.mistake.id} (count ${result.mistake.occurrence_count}${result.upgrade_suggested ? ', upgrade suggested' : ''})`,
      );
      return 0;
    }
    case 'mistake-list': {
      const result = await client.rpc<{ mistakes: readonly ApiMistake[] }>('review.mistake_list', {
        ...(command.type === undefined ? {} : { type: command.type }),
        ...(command.status === undefined ? {} : { status: command.status }),
        ...(command.limit === undefined ? {} : { limit: command.limit }),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      if (result.mistakes.length === 0) {
        io.out('no mistakes');
        return 0;
      }
      for (const mistake of result.mistakes) {
        io.out(formatMistake(mistake));
      }
      return 0;
    }
    case 'mistake-update': {
      const result = await client.rpc<{ mistake: ApiMistake }>('review.mistake_update', {
        ...command.patch,
        id: command.id,
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      io.out(formatMistake(result.mistake));
      return 0;
    }
  }
}

function printReview(review: ApiReview, io: CommandIo): void {
  io.out(`review ${review.week_start}..${review.week_end} ${review.status} [${review.id}]`);
  io.out(`  goals ${review.goal_snapshot.goals.length}`);
  io.out(
    `  dispatch plans ${review.stats.dispatch.plans}, done ${review.stats.dispatch.items.done} / partial ${review.stats.dispatch.items.partial} / missed ${review.stats.dispatch.items.missed}`,
  );
  const due = review.threshold_check.checks.filter((check) => check.status === 'due').length;
  io.out(
    `  errors ${review.errors.length} / solutions ${review.solutions.length} / threshold due ${due} / mistakes open ${review.stats.mistakes.open}`,
  );
  if (review.skip_reason !== null) {
    io.out(`  skipped: ${review.skip_reason}`);
  }
}

function formatMistake(mistake: ApiMistake): string {
  const action = mistake.elimination_action === null ? '' : ` -> ${mistake.elimination_action}`;
  const upgrade = mistake.upgrade_suggested ? ' [upgrade?]' : '';
  const rule = mistake.upgraded_rule_ref === null ? '' : ` rule:${mistake.upgraded_rule_ref}`;
  return `${mistake.status.padEnd(9)} ${mistake.type.padEnd(12)} count:${mistake.occurrence_count} ${mistake.description}${action}  [${mistake.id}]${upgrade}${rule}`;
}

function parsePrepare(args: readonly string[]): ReviewCommand | string {
  let week: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--week') {
      if (value === undefined || !isSaturdayDateKey(value)) {
        return 'invalid value for --week: expected a Saturday (YYYY-MM-DD)';
      }
      week = value;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  return {
    kind: 'prepare',
    ...(week === undefined ? {} : { week }),
    ...(json ? { json: true } : {}),
  };
}

function parseGet(args: readonly string[]): ReviewCommand | string {
  let id: string | undefined;
  let week: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--id') {
      if (value === undefined) return 'missing value for --id';
      id = value;
      index += 1;
      continue;
    }
    if (arg === '--week') {
      if (value === undefined || !isSaturdayDateKey(value)) {
        return 'invalid value for --week: expected a Saturday (YYYY-MM-DD)';
      }
      week = value;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  if ((id === undefined) === (week === undefined)) {
    return 'usage: marvis review get [--id <review-id> | --week <YYYY-MM-DD>] [--json]';
  }
  return {
    kind: 'get',
    ...(id === undefined ? {} : { id }),
    ...(week === undefined ? {} : { week }),
    ...(json ? { json: true } : {}),
  };
}

function parseSingleId(kind: 'send' | 'close', args: readonly string[]): ReviewCommand | string {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith('--')) {
    return `usage: marvis review ${kind} <review-id> [--json]`;
  }
  const json = parseJsonOnly(rest);
  if (json === null) return `usage: marvis review ${kind} <review-id> [--json]`;
  return { kind, id, ...(json ? { json: true } : {}) };
}

function parseSkip(args: readonly string[]): ReviewCommand | string {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith('--')) {
    return 'usage: marvis review skip <review-id> --reason <text> [--json]';
  }
  let reason: string | undefined;
  let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const value = rest[index + 1];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--reason') {
      if (value === undefined) return 'missing value for --reason';
      reason = value;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  if (reason === undefined) {
    return 'usage: marvis review skip <review-id> --reason <text> [--json]';
  }
  return { kind: 'skip', id, reason, ...(json ? { json: true } : {}) };
}

function parseDue(args: readonly string[]): ReviewCommand | string {
  let date: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--date') {
      if (value === undefined || !isValidDateKey(value)) {
        return 'invalid value for --date: expected YYYY-MM-DD';
      }
      date = value;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  return {
    kind: 'due',
    ...(date === undefined ? {} : { date }),
    ...(json ? { json: true } : {}),
  };
}

function parseStats(args: readonly string[]): ReviewCommand | string {
  let from: string | undefined;
  let to: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--from') {
      if (value === undefined || !isValidDateKey(value)) {
        return 'invalid value for --from: expected YYYY-MM-DD';
      }
      from = value;
      index += 1;
      continue;
    }
    if (arg === '--to') {
      if (value === undefined || !isValidDateKey(value)) {
        return 'invalid value for --to: expected YYYY-MM-DD';
      }
      to = value;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  if (from === undefined || to === undefined) {
    return 'usage: marvis review stats --from <YYYY-MM-DD> --to <YYYY-MM-DD> [--json]';
  }
  return { kind: 'stats', from, to, ...(json ? { json: true } : {}) };
}

function parseUpdate(args: readonly string[]): ReviewCommand | string {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith('--')) {
    return 'usage: marvis review update <review-id> (--file <patch.json> | --patch <json>) [--json]';
  }
  const parsed = parsePatchFlags(rest);
  if (typeof parsed === 'string') return parsed;
  return { kind: 'update', id, patch: parsed.patch, ...(parsed.json ? { json: true } : {}) };
}

function parseMistakeUpdate(args: readonly string[]): ReviewCommand | string {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith('--')) {
    return 'usage: marvis review mistake-update <mistake-id> (--file <patch.json> | --patch <json>) [--json]';
  }
  const parsed = parsePatchFlags(rest);
  if (typeof parsed === 'string') return parsed;
  return {
    kind: 'mistake-update',
    id,
    patch: parsed.patch,
    ...(parsed.json ? { json: true } : {}),
  };
}

function parsePatchFlags(
  args: readonly string[],
): { readonly patch: Readonly<Record<string, unknown>>; readonly json: boolean } | string {
  let file: string | undefined;
  let inline: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--file') {
      if (value === undefined) return 'missing value for --file';
      file = value;
      index += 1;
      continue;
    }
    if (arg === '--patch') {
      if (value === undefined) return 'missing value for --patch';
      inline = value;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  if ((file === undefined) === (inline === undefined)) {
    return 'provide exactly one of --file or --patch';
  }
  let text: string;
  if (file !== undefined) {
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return `cannot read patch file: ${file}`;
    }
  } else {
    text = inline as string;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 'patch is not valid JSON';
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return 'patch must be a JSON object';
  }
  return { patch: value as Record<string, unknown>, json };
}

function parseMistakeAdd(args: readonly string[]): ReviewCommand | string {
  let type: string | undefined;
  let description: string | undefined;
  let cause: string | undefined;
  let action: string | undefined;
  let label: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--type') {
      if (value === undefined || !(MISTAKE_TYPES as readonly string[]).includes(value)) {
        return `invalid value for --type: expected ${MISTAKE_TYPES.join('|')}`;
      }
      type = value;
      index += 1;
      continue;
    }
    if (arg === '--description') {
      if (value === undefined) return 'missing value for --description';
      description = value;
      index += 1;
      continue;
    }
    if (arg === '--cause') {
      if (value === undefined) return 'missing value for --cause';
      cause = value;
      index += 1;
      continue;
    }
    if (arg === '--action') {
      if (value === undefined) return 'missing value for --action';
      action = value;
      index += 1;
      continue;
    }
    if (arg === '--label') {
      if (value === undefined) return 'missing value for --label';
      label = value;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  if (type === undefined || description === undefined || cause === undefined) {
    return 'usage: marvis review mistake-add --type <type> --description <text> --cause <text> [--action <text>] [--label <text>] [--json]';
  }
  return {
    kind: 'mistake-add',
    type,
    description,
    cause,
    ...(action === undefined ? {} : { action }),
    ...(label === undefined ? {} : { label }),
    ...(json ? { json: true } : {}),
  };
}

function parseMistakeList(args: readonly string[]): ReviewCommand | string {
  let type: string | undefined;
  let status: string | undefined;
  let limit: number | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--type') {
      if (value === undefined || !(MISTAKE_TYPES as readonly string[]).includes(value)) {
        return `invalid value for --type: expected ${MISTAKE_TYPES.join('|')}`;
      }
      type = value;
      index += 1;
      continue;
    }
    if (arg === '--status') {
      if (value === undefined || !(MISTAKE_STATUSES as readonly string[]).includes(value)) {
        return `invalid value for --status: expected ${MISTAKE_STATUSES.join('|')}`;
      }
      status = value;
      index += 1;
      continue;
    }
    if (arg === '--limit') {
      const number = Number(value);
      if (!Number.isSafeInteger(number) || number < 1 || number > 200) {
        return 'invalid value for --limit: expected an integer between 1 and 200';
      }
      limit = number;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  return {
    kind: 'mistake-list',
    ...(type === undefined ? {} : { type }),
    ...(status === undefined ? {} : { status }),
    ...(limit === undefined ? {} : { limit }),
    ...(json ? { json: true } : {}),
  };
}

function parseJsonOnly(args: readonly string[]): boolean | null {
  if (args.length === 0) return false;
  if (args.length === 1 && args[0] === '--json') return true;
  return null;
}

export function reviewUsage(): string {
  return `usage:
  marvis review prepare [--week <YYYY-MM-DD>] [--json]
  marvis review get (--id <review-id> | --week <YYYY-MM-DD>) [--json]
  marvis review send <review-id> [--json]
  marvis review update <review-id> (--file <patch.json> | --patch <json>) [--json]
  marvis review close <review-id> [--json]
  marvis review skip <review-id> --reason <text> [--json]
  marvis review due [--date <YYYY-MM-DD>] [--json]
  marvis review stats --from <YYYY-MM-DD> --to <YYYY-MM-DD> [--json]
  marvis review mistake-add --type <careless|others_wrong|unknown|others_right>
                           --description <text> --cause <text> [--action <text>] [--label <text>] [--json]
  marvis review mistake-list [--type <type>] [--status <status>] [--limit <n>] [--json]
  marvis review mistake-update <mistake-id> (--file <patch.json> | --patch <json>) [--json]`;
}
