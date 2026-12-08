import type { GatewayClient } from './client.js';
import type { CommandIo } from './commands.js';

interface ApiItem {
  readonly id: string;
  readonly plan_id: string | null;
  readonly description: string;
  readonly category: string;
  readonly goal_id: string | null;
  readonly strategy_id: string | null;
  readonly breakpoint_id: string | null;
  readonly issue_id: string | null;
  readonly is_most_important: boolean;
  readonly most_important_reason: string | null;
  readonly estimated_minutes: number | null;
  readonly prewritten_obstacle: string | null;
  readonly status: string;
  readonly actual_minutes: number | null;
  readonly obstacle_hit: string | null;
  readonly carryover_count: number;
  readonly carryover_of: string | null;
}

interface ApiPlan {
  readonly id: string;
  readonly plan_date: string;
  readonly main_obstacle_id: string | null;
  readonly capacity: string;
  readonly capacity_minutes: number | null;
  readonly status: string;
}

interface PlanDetail {
  readonly plan: ApiPlan | null;
  readonly items: readonly ApiItem[];
}

interface ApiStats {
  readonly plans: number;
  readonly items: { readonly done: number; readonly partial: number; readonly missed: number };
  readonly estimate_total: number;
  readonly actual_total: number;
  readonly obstacle_hits: {
    readonly yes: number;
    readonly partial: number;
    readonly no: number;
  };
  readonly obstacle_hit_rate: number | null;
  readonly most_important: { readonly total: number; readonly done: number };
}

interface AssessmentInput {
  readonly item_id: string;
  readonly status: 'done' | 'partial' | 'missed';
  readonly actual_minutes: number;
  readonly obstacle_hit: 'yes' | 'partial' | 'no';
}

export type DispatchCommand =
  | ({ readonly kind: 'item-add'; readonly description: string } & ItemFields)
  | {
      readonly kind: 'item-list';
      readonly status?: string;
      readonly planId?: string;
      readonly limit?: number;
      readonly json?: boolean;
    }
  | ({ readonly kind: 'item-update'; readonly id: string } & ItemFields)
  | { readonly kind: 'item-drop'; readonly id: string }
  | { readonly kind: 'item-carryover'; readonly id: string; readonly json?: boolean }
  | {
      readonly kind: 'plan-generate';
      readonly date?: string;
      readonly capacity?: string;
      readonly minutes?: number;
      readonly json?: boolean;
    }
  | {
      readonly kind: 'plan-get';
      readonly id?: string;
      readonly date?: string;
      readonly json?: boolean;
    }
  | {
      readonly kind: 'plan-update';
      readonly id: string;
      readonly capacity?: string;
      readonly minutes?: number;
    }
  | { readonly kind: 'plan-confirm'; readonly id: string; readonly json?: boolean }
  | {
      readonly kind: 'plan-close';
      readonly id: string;
      readonly assessments: readonly AssessmentInput[];
      readonly json?: boolean;
    }
  | { readonly kind: 'overdue'; readonly date?: string; readonly json?: boolean }
  | { readonly kind: 'stats'; readonly from: string; readonly to: string; readonly json?: boolean };

interface ItemFields {
  readonly category?: string;
  readonly goal?: string;
  readonly strategy?: string;
  readonly breakpoint?: string;
  readonly issue?: string;
  readonly estimate?: number;
  readonly obstacle?: string;
  readonly source?: string;
  readonly note?: string;
}

const CATEGORIES = ['work', 'life', 'project', 'learning', 'other'] as const;
const CAPACITIES = ['low', 'normal', 'high'] as const;
const ITEM_STATUSES = ['pool', 'pending', 'done', 'partial', 'missed', 'dropped'] as const;
const ASSESSMENT_STATUSES = ['done', 'partial', 'missed'] as const;
const OBSTACLE_HITS = ['yes', 'partial', 'no'] as const;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Reject impossible calendar dates in the CLI so they exit 2, not 1. */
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

export function parseDispatchArgs(args: readonly string[]): DispatchCommand | string {
  const [subcommand, ...rest] = args;
  switch (subcommand) {
    case 'item-add':
      return parseItemAdd(rest);
    case 'item-list':
      return parseItemList(rest);
    case 'item-update':
      return parseItemUpdate(rest);
    case 'item-drop':
      return parseSingleId('item-drop', rest);
    case 'item-carryover':
    case 'carryover':
      return parseCarryover(rest);
    case 'plan-generate':
      return parsePlanGenerate(rest);
    case 'plan-get':
      return parsePlanGet(rest);
    case 'plan-update':
      return parsePlanUpdate(rest);
    case 'plan-confirm':
      return parseConfirm(rest);
    case 'plan-close':
      return parsePlanClose(rest);
    case 'overdue':
      return parseOverdue(rest);
    case 'stats':
      return parseStats(rest);
    default:
      return dispatchUsage();
  }
}

export async function runDispatch(
  client: GatewayClient,
  command: DispatchCommand,
  io: CommandIo,
): Promise<number> {
  switch (command.kind) {
    case 'item-add': {
      const result = await client.rpc<{ item: ApiItem }>('dispatch.item_add', {
        description: command.description,
        ...itemFields(command),
      });
      io.out(`added ${result.item.id} (${result.item.category}, ${result.item.status})`);
      return 0;
    }
    case 'item-list': {
      const result = await client.rpc<{ items: readonly ApiItem[] }>('dispatch.item_list', {
        ...(command.status === undefined ? {} : { status: command.status }),
        ...(command.planId === undefined ? {} : { plan_id: command.planId }),
        ...(command.limit === undefined ? {} : { limit: command.limit }),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      if (result.items.length === 0) {
        io.out('no dispatch items');
        return 0;
      }
      for (const item of result.items) {
        io.out(formatItem(item));
      }
      return 0;
    }
    case 'item-update': {
      const result = await client.rpc<{ item: ApiItem }>('dispatch.item_update', {
        id: command.id,
        ...itemFields(command),
      });
      io.out(`updated ${result.item.id} (${result.item.status})`);
      return 0;
    }
    case 'item-drop': {
      const result = await client.rpc<{ item: ApiItem }>('dispatch.item_drop', {
        id: command.id,
      });
      io.out(`dropped ${result.item.id}`);
      return 0;
    }
    case 'item-carryover': {
      const result = await client.rpc<{ item: ApiItem; flagged: boolean }>(
        'dispatch.item_carryover',
        { id: command.id },
      );
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      io.out(
        `carried over ${command.id} -> ${result.item.id} (count ${result.item.carryover_count}${result.flagged ? ', flagged' : ''})`,
      );
      return 0;
    }
    case 'plan-generate': {
      const result = await client.rpc<{ generated: boolean } & PlanDetail>(
        'dispatch.plan_generate',
        {
          ...(command.date === undefined ? {} : { date: command.date }),
          ...(command.capacity === undefined ? {} : { capacity: command.capacity }),
          ...(command.minutes === undefined ? {} : { capacity_minutes: command.minutes }),
        },
      );
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      if (!result.generated || result.plan === null) {
        io.out('no eligible items; no plan generated');
        return 0;
      }
      printPlan(result, io);
      return 0;
    }
    case 'plan-get': {
      const result = await client.rpc<PlanDetail>('dispatch.plan_get', {
        ...(command.id === undefined ? {} : { id: command.id }),
        ...(command.date === undefined ? {} : { date: command.date }),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      if (result.plan === null) {
        io.out('no plan for that date');
        return 0;
      }
      printPlan(result, io);
      return 0;
    }
    case 'plan-update': {
      const result = await client.rpc<PlanDetail>('dispatch.plan_update', {
        id: command.id,
        ...(command.capacity === undefined ? {} : { capacity: command.capacity }),
        ...(command.minutes === undefined ? {} : { capacity_minutes: command.minutes }),
      });
      io.out(
        `updated ${result.plan?.id ?? command.id} (capacity ${result.plan?.capacity ?? '?'}, ${result.plan?.capacity_minutes ?? '?'}m)`,
      );
      return 0;
    }
    case 'plan-confirm': {
      const result = await client.rpc<PlanDetail>('dispatch.plan_confirm', { id: command.id });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      printPlan(result, io);
      return 0;
    }
    case 'plan-close': {
      const result = await client.rpc<PlanDetail>('dispatch.plan_close', {
        id: command.id,
        items: command.assessments,
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      printPlan(result, io);
      return 0;
    }
    case 'overdue': {
      const result = await client.rpc<{ plans: readonly PlanDetail[] }>('dispatch.plan_overdue', {
        ...(command.date === undefined ? {} : { date: command.date }),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      if (result.plans.length === 0) {
        io.out('no overdue plans');
        return 0;
      }
      for (const detail of result.plans) {
        printPlan(detail, io);
      }
      return 0;
    }
    case 'stats': {
      const result = await client.rpc<ApiStats>('dispatch.stats', {
        from: command.from,
        to: command.to,
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      io.out(`dispatch stats ${command.from} .. ${command.to}`);
      io.out(`  plans ${result.plans}`);
      io.out(
        `  items done ${result.items.done} / partial ${result.items.partial} / missed ${result.items.missed}`,
      );
      io.out(`  minutes estimated ${result.estimate_total} / actual ${result.actual_total}`);
      io.out(
        `  obstacle hit ${result.obstacle_hit_rate ?? 'n/a'} (yes ${result.obstacle_hits.yes}, partial ${result.obstacle_hits.partial}, no ${result.obstacle_hits.no})`,
      );
      io.out(`  most important ${result.most_important.done}/${result.most_important.total} done`);
      return 0;
    }
  }
}

function printPlan(detail: PlanDetail, io: CommandIo): void {
  const plan = detail.plan;
  if (plan === null) {
    io.out('no plan');
    return;
  }
  io.out(
    `plan ${plan.plan_date} ${plan.status} (${plan.capacity}, ${plan.capacity_minutes ?? '?'}m) [${plan.id}]`,
  );
  for (const item of detail.items) {
    io.out(formatItem(item));
  }
}

function formatItem(item: ApiItem): string {
  const estimate = item.estimated_minutes === null ? '-' : `${item.estimated_minutes}m`;
  const star = item.is_most_important ? '*' : ' ';
  const carried = item.carryover_count > 0 ? ` carry:${item.carryover_count}` : '';
  const result = item.actual_minutes === null ? '' : ` actual:${item.actual_minutes}m`;
  const hit = item.obstacle_hit === null ? '' : ` hit:${item.obstacle_hit}`;
  return `${star}${item.status.padEnd(7)} ${item.category.padEnd(8)} ${estimate.padEnd(5)} ${item.description}  [${item.id}]${carried}${result}${hit}`;
}

function itemFields(fields: ItemFields): Record<string, string | number> {
  return {
    ...(fields.category === undefined ? {} : { category: fields.category }),
    ...(fields.goal === undefined ? {} : { goal_id: fields.goal }),
    ...(fields.strategy === undefined ? {} : { strategy_id: fields.strategy }),
    ...(fields.breakpoint === undefined ? {} : { breakpoint_id: fields.breakpoint }),
    ...(fields.issue === undefined ? {} : { issue_id: fields.issue }),
    ...(fields.estimate === undefined ? {} : { estimated_minutes: fields.estimate }),
    ...(fields.obstacle === undefined ? {} : { prewritten_obstacle: fields.obstacle }),
    ...(fields.source === undefined ? {} : { source: fields.source }),
    ...(fields.note === undefined ? {} : { note: fields.note }),
  };
}

function parseItemAdd(args: readonly string[]): DispatchCommand | string {
  const [description, ...rest] = args;
  if (description === undefined || description.startsWith('--')) {
    return 'usage: marvis dispatch item-add <description> [--category <cat>] [--estimate <minutes>] [--obstacle <text>] [--goal <id>] [--strategy <id>] [--breakpoint <id>] [--issue <id>] [--source <text>] [--note <text>]';
  }
  const fields = readItemFlags(rest, true);
  if (typeof fields === 'string') {
    return fields;
  }
  return { kind: 'item-add', description, ...fields };
}

function parseItemUpdate(args: readonly string[]): DispatchCommand | string {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith('--')) {
    return 'usage: marvis dispatch item-update <id> [--category <cat>] [--estimate <minutes>] [--obstacle <text>] ...';
  }
  const fields = readItemFlags(rest, false);
  if (typeof fields === 'string') {
    return fields;
  }
  if (Object.keys(fields).length === 0) {
    return 'item-update needs at least one field to change';
  }
  return { kind: 'item-update', id, ...fields };
}

function readItemFlags(args: readonly string[], allowSource: boolean): ItemFields | string {
  const result: {
    category?: string;
    goal?: string;
    strategy?: string;
    breakpoint?: string;
    issue?: string;
    estimate?: number;
    obstacle?: string;
    source?: string;
    note?: string;
  } = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    switch (arg) {
      case '--category': {
        if (value === undefined || !(CATEGORIES as readonly string[]).includes(value)) {
          return `invalid value for --category: expected ${CATEGORIES.join('|')}`;
        }
        result.category = value;
        index += 1;
        break;
      }
      case '--estimate': {
        const number = Number(value);
        if (!Number.isSafeInteger(number) || number < 1 || number > 1_440) {
          return 'invalid value for --estimate: expected an integer between 1 and 1440';
        }
        result.estimate = number;
        index += 1;
        break;
      }
      case '--obstacle': {
        if (value === undefined) return 'missing value for --obstacle';
        result.obstacle = value;
        index += 1;
        break;
      }
      case '--goal':
      case '--strategy':
      case '--breakpoint':
      case '--issue': {
        if (value === undefined) return `missing value for ${arg}`;
        if (arg === '--goal') result.goal = value;
        if (arg === '--strategy') result.strategy = value;
        if (arg === '--breakpoint') result.breakpoint = value;
        if (arg === '--issue') result.issue = value;
        index += 1;
        break;
      }
      case '--source': {
        if (!allowSource) return '--source only applies to item-add';
        if (value === undefined) return 'missing value for --source';
        result.source = value;
        index += 1;
        break;
      }
      case '--note': {
        if (value === undefined) return 'missing value for --note';
        result.note = value;
        index += 1;
        break;
      }
      default:
        return `unknown option: ${arg}`;
    }
  }
  return result;
}

function parseItemList(args: readonly string[]): DispatchCommand | string {
  let status: string | undefined;
  let planId: string | undefined;
  let limit: number | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    switch (arg) {
      case '--json':
        json = true;
        break;
      case '--status': {
        if (value === undefined || !(ITEM_STATUSES as readonly string[]).includes(value)) {
          return `invalid value for --status: expected ${ITEM_STATUSES.join('|')}`;
        }
        status = value;
        index += 1;
        break;
      }
      case '--plan': {
        if (value === undefined) return 'missing value for --plan';
        planId = value;
        index += 1;
        break;
      }
      case '--limit': {
        const number = Number(value);
        if (!Number.isSafeInteger(number) || number < 1 || number > 500) {
          return 'invalid value for --limit: expected an integer between 1 and 500';
        }
        limit = number;
        index += 1;
        break;
      }
      default:
        return `unknown option: ${arg}`;
    }
  }
  return {
    kind: 'item-list',
    ...(status === undefined ? {} : { status }),
    ...(planId === undefined ? {} : { planId }),
    ...(limit === undefined ? {} : { limit }),
    ...(json ? { json: true } : {}),
  };
}

function parseSingleId(kind: 'item-drop', args: readonly string[]): DispatchCommand | string {
  if (args.length !== 1 || args[0] === undefined) {
    return `usage: marvis dispatch ${kind} <id>`;
  }
  return { kind, id: args[0] };
}

function parseCarryover(args: readonly string[]): DispatchCommand | string {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith('--')) {
    return 'usage: marvis dispatch item-carryover <id> [--json]';
  }
  const json = parseJsonOnly(rest);
  if (json === null) return 'usage: marvis dispatch item-carryover <id> [--json]';
  return { kind: 'item-carryover', id, ...(json ? { json: true } : {}) };
}

function parsePlanGenerate(args: readonly string[]): DispatchCommand | string {
  let date: string | undefined;
  let capacity: string | undefined;
  let minutes: number | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    switch (arg) {
      case '--json':
        json = true;
        break;
      case '--date': {
        if (value === undefined || !isValidDateKey(value)) {
          return 'invalid value for --date: expected YYYY-MM-DD';
        }
        date = value;
        index += 1;
        break;
      }
      case '--capacity': {
        if (value === undefined || !(CAPACITIES as readonly string[]).includes(value)) {
          return `invalid value for --capacity: expected ${CAPACITIES.join('|')}`;
        }
        capacity = value;
        index += 1;
        break;
      }
      case '--minutes': {
        const number = Number(value);
        if (!Number.isSafeInteger(number) || number < 1 || number > 1_440) {
          return 'invalid value for --minutes: expected an integer between 1 and 1440';
        }
        minutes = number;
        index += 1;
        break;
      }
      default:
        return `unknown option: ${arg}`;
    }
  }
  return {
    kind: 'plan-generate',
    ...(date === undefined ? {} : { date }),
    ...(capacity === undefined ? {} : { capacity }),
    ...(minutes === undefined ? {} : { minutes }),
    ...(json ? { json: true } : {}),
  };
}

function parsePlanGet(args: readonly string[]): DispatchCommand | string {
  let id: string | undefined;
  let date: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    switch (arg) {
      case '--json':
        json = true;
        break;
      case '--id': {
        if (value === undefined) return 'missing value for --id';
        id = value;
        index += 1;
        break;
      }
      case '--date': {
        if (value === undefined || !isValidDateKey(value)) {
          return 'invalid value for --date: expected YYYY-MM-DD';
        }
        date = value;
        index += 1;
        break;
      }
      default:
        return `unknown option: ${arg}`;
    }
  }
  if ((id === undefined) === (date === undefined)) {
    return 'usage: marvis dispatch plan-get [--id <plan-id> | --date <YYYY-MM-DD>] [--json]';
  }
  return {
    kind: 'plan-get',
    ...(id === undefined ? {} : { id }),
    ...(date === undefined ? {} : { date }),
    ...(json ? { json: true } : {}),
  };
}

function parsePlanUpdate(args: readonly string[]): DispatchCommand | string {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith('--')) {
    return 'usage: marvis dispatch plan-update <id> [--capacity <c>] [--minutes <n>]';
  }
  let capacity: string | undefined;
  let minutes: number | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const value = rest[index + 1];
    if (arg === '--capacity') {
      if (value === undefined || !(CAPACITIES as readonly string[]).includes(value)) {
        return `invalid value for --capacity: expected ${CAPACITIES.join('|')}`;
      }
      capacity = value;
      index += 1;
      continue;
    }
    if (arg === '--minutes') {
      const number = Number(value);
      if (!Number.isSafeInteger(number) || number < 1 || number > 1_440) {
        return 'invalid value for --minutes: expected an integer between 1 and 1440';
      }
      minutes = number;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  if (capacity === undefined && minutes === undefined) {
    return 'plan-update needs --capacity or --minutes';
  }
  return {
    kind: 'plan-update',
    id,
    ...(capacity === undefined ? {} : { capacity }),
    ...(minutes === undefined ? {} : { minutes }),
  };
}

function parseConfirm(args: readonly string[]): DispatchCommand | string {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith('--')) {
    return 'usage: marvis dispatch plan-confirm <id> [--json]';
  }
  const json = parseJsonOnly(rest);
  if (json === null) return 'usage: marvis dispatch plan-confirm <id> [--json]';
  return { kind: 'plan-confirm', id, ...(json ? { json: true } : {}) };
}

function parsePlanClose(args: readonly string[]): DispatchCommand | string {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith('--')) {
    return 'usage: marvis dispatch plan-close <id> --assess <item_id>=<done|partial|missed>:<minutes>:<yes|partial|no> [--assess ...] [--json]';
  }
  const assessments: AssessmentInput[] = [];
  let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg !== '--assess') {
      return `unknown option: ${arg}`;
    }
    const value = rest[index + 1];
    if (value === undefined) {
      return 'missing value for --assess';
    }
    const parsed = parseAssessment(value);
    if (typeof parsed === 'string') {
      return parsed;
    }
    assessments.push(parsed);
    index += 1;
  }
  if (assessments.length === 0) {
    return 'plan-close needs at least one --assess';
  }
  return { kind: 'plan-close', id, assessments, ...(json ? { json: true } : {}) };
}

function parseAssessment(value: string): AssessmentInput | string {
  const match = /^([^=]+)=([a-z]+):(\d+):([a-z]+)$/.exec(value);
  if (match === null) {
    return 'invalid --assess: expected <item_id>=<done|partial|missed>:<minutes>:<yes|partial|no>';
  }
  const [, itemId, status, minutes, hit] = match;
  if (itemId === undefined || status === undefined || minutes === undefined || hit === undefined) {
    return 'invalid --assess';
  }
  if (!(ASSESSMENT_STATUSES as readonly string[]).includes(status)) {
    return `invalid assessment status: ${status}`;
  }
  if (!(OBSTACLE_HITS as readonly string[]).includes(hit)) {
    return `invalid obstacle hit: ${hit}`;
  }
  const actualMinutes = Number(minutes);
  if (!Number.isSafeInteger(actualMinutes) || actualMinutes < 0 || actualMinutes > 1_440) {
    return 'invalid assessment minutes: expected an integer between 0 and 1440';
  }
  return {
    item_id: itemId,
    status: status as AssessmentInput['status'],
    actual_minutes: actualMinutes,
    obstacle_hit: hit as AssessmentInput['obstacle_hit'],
  };
}

function parseOverdue(args: readonly string[]): DispatchCommand | string {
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
    kind: 'overdue',
    ...(date === undefined ? {} : { date }),
    ...(json ? { json: true } : {}),
  };
}

function parseStats(args: readonly string[]): DispatchCommand | string {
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
    return 'usage: marvis dispatch stats --from <YYYY-MM-DD> --to <YYYY-MM-DD> [--json]';
  }
  return { kind: 'stats', from, to, ...(json ? { json: true } : {}) };
}

function parseJsonOnly(args: readonly string[]): boolean | null {
  if (args.length === 0) return false;
  if (args.length === 1 && args[0] === '--json') return true;
  return null;
}

export function dispatchUsage(): string {
  return `usage:
  marvis dispatch item-add <description> [--category <cat>] [--estimate <minutes>] [--obstacle <text>]
                                       [--goal <id>] [--strategy <id>] [--breakpoint <id>] [--issue <id>]
                                       [--source <text>] [--note <text>]
  marvis dispatch item-list [--status <status>] [--plan <plan-id>] [--limit <n>] [--json]
  marvis dispatch item-update <id> [--category <cat>] [--estimate <minutes>] [--obstacle <text>] ...
  marvis dispatch item-drop <id>
  marvis dispatch item-carryover <id> [--json]
  marvis dispatch plan-generate [--date <YYYY-MM-DD>] [--capacity low|normal|high] [--minutes <n>] [--json]
  marvis dispatch plan-get (--id <plan-id> | --date <YYYY-MM-DD>) [--json]
  marvis dispatch plan-update <id> [--capacity <c>] [--minutes <n>]
  marvis dispatch plan-confirm <id> [--json]
  marvis dispatch plan-close <id> --assess <item_id>=<done|partial|missed>:<minutes>:<yes|partial|no> [--assess ...] [--json]
  marvis dispatch overdue [--date <YYYY-MM-DD>] [--json]
  marvis dispatch stats --from <YYYY-MM-DD> --to <YYYY-MM-DD> [--json]`;
}
