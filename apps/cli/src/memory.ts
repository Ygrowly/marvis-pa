import type { MemoryDetail, MemorySearchHit, MemorySummary } from '@marvis/shared';
import type { GatewayClient } from './client.js';
import type { CommandIo } from './commands.js';

export type MemoryStatusFilter = MemorySummary['status'] | 'all';

interface MemoryFilterOptions {
  readonly status?: MemoryStatusFilter;
  readonly kind?: MemorySummary['kind'];
  readonly scopeType?: MemorySummary['scope_type'];
  readonly scopeId?: string;
}

interface MemoryOutputOptions {
  readonly json?: boolean;
  readonly includeSensitive?: boolean;
}

interface MemoryListCommand extends MemoryFilterOptions, MemoryOutputOptions {
  readonly action: 'list';
  readonly limit?: number;
  readonly offset?: number;
}

interface MemorySearchCommand extends MemoryFilterOptions, MemoryOutputOptions {
  readonly action: 'search';
  readonly query: string;
  readonly limit?: number;
}

interface MemoryShowCommand extends MemoryOutputOptions {
  readonly action: 'show';
  readonly id: string;
}

interface MemoryActionCommand extends MemoryOutputOptions {
  readonly action: 'confirm' | 'reject' | 'archive' | 'forget' | 'pin' | 'unpin';
  readonly id: string;
  readonly reason?: string;
}

interface MemorySupersedeCommand extends MemoryOutputOptions {
  readonly action: 'supersede';
  readonly oldId: string;
  readonly newId: string;
  readonly reason?: string;
}

interface MemoryUpdateCommand extends MemoryOutputOptions {
  readonly action: 'update';
  readonly id: string;
  readonly content?: string;
  readonly importance?: number;
  readonly sensitivity?: MemorySummary['sensitivity'];
  readonly reason?: string;
}

interface MemoryExtractCommand {
  readonly action: 'extract';
  readonly sessionId: string;
  readonly fromSeq?: number;
  readonly toSeq?: number;
  readonly scopeType?: MemorySummary['scope_type'];
  readonly scopeId?: string;
  readonly json?: boolean;
}

interface ExtractRunSummary {
  readonly id: string;
  readonly session_id: string;
  readonly from_event_id: string;
  readonly to_event_id: string;
  readonly trigger: string;
  readonly status: 'running' | 'completed' | 'failed' | 'skipped';
  readonly counts: {
    readonly candidates_created: number;
    readonly candidates_merged: number;
    readonly conflicts_proposed: number;
    readonly skipped_count: number;
  };
  readonly model: string | null;
  readonly cost_usd: number | null;
  readonly error: string | null;
  readonly skip_reason: string | null;
  readonly started_at: string;
  readonly finished_at: string | null;
}

export type MemoryCommand =
  | MemoryListCommand
  | MemorySearchCommand
  | MemoryShowCommand
  | MemoryActionCommand
  | MemorySupersedeCommand
  | MemoryUpdateCommand
  | MemoryExtractCommand;

const MEMORY_STATUSES = ['candidate', 'active', 'contested', 'superseded', 'archived'] as const;
const MEMORY_KINDS = ['preference', 'fact', 'event', 'procedure'] as const;
const MEMORY_SCOPE_TYPES = ['user', 'project', 'agent'] as const;
const MEMORY_SENSITIVITIES = ['normal', 'sensitive'] as const;

export function parseMemoryArgs(args: readonly string[]): MemoryCommand | string {
  const [subcommand, ...rest] = args;
  switch (subcommand) {
    case 'list':
      return parseList(rest);
    case 'search':
      return parseSearch(rest);
    case 'show':
      return parseShow(rest);
    case 'confirm':
    case 'reject':
    case 'archive':
    case 'forget':
    case 'pin':
    case 'unpin':
      return parseAction(subcommand, rest);
    case 'supersede':
      return parseSupersede(rest);
    case 'update':
      return parseUpdate(rest);
    case 'extract':
      return parseExtract(rest);
    default:
      return memoryUsage();
  }
}

export async function runMemory(
  client: GatewayClient,
  command: MemoryCommand,
  io: CommandIo,
): Promise<number> {
  switch (command.action) {
    case 'list': {
      const result = await client.rpc<{ memories: readonly MemorySummary[] }>('memory.list', {
        ...(command.status === undefined || command.status === 'all'
          ? {}
          : { status: command.status }),
        ...(command.kind === undefined ? {} : { kind: command.kind }),
        ...(command.scopeType === undefined ? {} : { scope_type: command.scopeType }),
        ...(command.scopeId === undefined ? {} : { scope_id: command.scopeId }),
        ...(command.limit === undefined ? {} : { limit: command.limit }),
        ...(command.offset === undefined ? {} : { offset: command.offset }),
        ...(command.includeSensitive === true ? { include_sensitive: true } : {}),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      printMemoryTable(result.memories, io);
      return 0;
    }
    case 'search': {
      const result = await client.rpc<{ results: readonly MemorySearchHit[] }>('memory.search', {
        query: command.query,
        ...(command.status === undefined || command.status === 'all'
          ? {}
          : { status: command.status }),
        ...(command.kind === undefined ? {} : { kind: command.kind }),
        ...(command.scopeType === undefined ? {} : { scope_type: command.scopeType }),
        ...(command.scopeId === undefined ? {} : { scope_id: command.scopeId }),
        ...(command.limit === undefined ? {} : { limit: command.limit }),
        ...(command.includeSensitive === true ? { include_sensitive: true } : {}),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      printSearchTable(result.results, io);
      return 0;
    }
    case 'show': {
      const result = await client.rpc<MemoryDetail>('memory.get', {
        id: command.id,
        ...(command.includeSensitive === true ? { include_sensitive: true } : {}),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      printMemoryDetail(result, io);
      return 0;
    }
    case 'confirm':
    case 'reject':
    case 'archive':
    case 'forget':
    case 'pin':
    case 'unpin': {
      const result = await client.rpc<MemoryDetail>(memoryActionMethod(command.action), {
        id: command.id,
        ...(command.reason === undefined ? {} : { reason: command.reason }),
        ...(command.includeSensitive === true ? { include_sensitive: true } : {}),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      io.out(`${pastTense(command.action)} ${command.id} (${result.memory.status})`);
      return 0;
    }
    case 'supersede': {
      const result = await client.rpc<{
        superseded: MemoryDetail;
        active: MemoryDetail;
      }>('memory.supersede', {
        old_id: command.oldId,
        new_id: command.newId,
        ...(command.reason === undefined ? {} : { reason: command.reason }),
        ...(command.includeSensitive === true ? { include_sensitive: true } : {}),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      io.out(`superseded ${command.oldId} -> ${command.newId} (${result.active.memory.status})`);
      return 0;
    }
    case 'update': {
      const result = await client.rpc<MemoryDetail>('memory.update', {
        id: command.id,
        ...(command.content === undefined ? {} : { content: command.content }),
        ...(command.importance === undefined ? {} : { importance: command.importance }),
        ...(command.sensitivity === undefined ? {} : { sensitivity: command.sensitivity }),
        ...(command.reason === undefined ? {} : { reason: command.reason }),
        ...(command.includeSensitive === true ? { include_sensitive: true } : {}),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      io.out(`updated ${command.id} (${result.memory.status})`);
      return 0;
    }
    case 'extract': {
      const result = await client.rpc<ExtractRunSummary>('memory.extract', {
        session_id: command.sessionId,
        ...(command.fromSeq === undefined ? {} : { from_seq: command.fromSeq }),
        ...(command.toSeq === undefined ? {} : { to_seq: command.toSeq }),
        ...(command.scopeType === undefined
          ? {}
          : { scope_type: command.scopeType, scope_id: command.scopeId }),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
      } else {
        const counts = result.counts;
        io.out(
          `extract ${result.id} ${result.status} created=${counts.candidates_created} merged=${counts.candidates_merged} conflicts=${counts.conflicts_proposed} skipped=${counts.skipped_count} (${result.from_event_id} -> ${result.to_event_id})`,
        );
        if (result.error !== null) {
          io.out(`error: ${result.error}`);
        }
        if (result.skip_reason !== null) {
          io.out(`skip: ${result.skip_reason}`);
        }
      }
      return result.status === 'failed' ? 1 : 0;
    }
  }
}

export function memoryUsage(): string {
  return `usage: marvis memory <command> [options]

commands:
  list [options]                 list memories (default: candidate)
  search <query> [options]       search memories
  show <id> [options]            show one memory and its evidence
  confirm <id>                   activate a candidate
  reject <id> [--reason <text>]  reject a candidate (writes a tombstone)
  archive <id> [--reason <text>] archive without a tombstone
  forget <id> [--reason <text>]  archive and write a tombstone
  supersede <old_id> <new_id>    confirm a replacement candidate
  pin <id>                       pin an active memory as a user contract
  unpin <id>                     remove a pinned contract
  update <id> [options]          edit content, importance, or sensitivity
  extract <session_id> [options] run memory extraction for one session

list options:
  --status candidate|active|contested|superseded|archived|all
  --kind preference|fact|event|procedure
  --scope user|project|agent --scope-id <id>
  --limit <n>                    default 50, max 500
  --offset <n>
  --json
  --include-sensitive

search options:
  --status ... --kind ... --scope ... --scope-id ...
  --limit <n>                    default 20, max 100
  --json
  --include-sensitive

show / action options:
  --json
  --include-sensitive            return sensitive content (authenticated RPC only)

update options:
  --content <text>
  --importance <1-10>
  --sensitivity normal|sensitive
  --reason <text>
  --json

extract options:
  --from <seq> --to <seq>        event range (default: whole log)
  --scope user|project|agent --scope-id <id>
  --json`;
}

function parseList(args: readonly string[]): MemoryListCommand | string {
  const parsed = parseFilters(args, { allowOffset: true, maxLimit: 500 });
  if (typeof parsed === 'string') {
    return parsed;
  }
  return {
    action: 'list',
    status: parsed.status ?? 'candidate',
    ...(parsed.kind === undefined ? {} : { kind: parsed.kind }),
    ...(parsed.scopeType === undefined ? {} : { scopeType: parsed.scopeType }),
    ...(parsed.scopeId === undefined ? {} : { scopeId: parsed.scopeId }),
    ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
    ...(parsed.offset === undefined ? {} : { offset: parsed.offset }),
    ...(parsed.json ? { json: true } : {}),
    ...(parsed.includeSensitive ? { includeSensitive: true } : {}),
  };
}

function parseSearch(args: readonly string[]): MemorySearchCommand | string {
  if (args.length === 0) {
    return 'usage: marvis memory search <query> [options]';
  }
  const query = args[0];
  if (query === undefined || query.length === 0 || query.startsWith('--')) {
    return 'usage: marvis memory search <query> [options]';
  }
  const parsed = parseFilters(args.slice(1), { allowOffset: false, maxLimit: 100 });
  if (typeof parsed === 'string') {
    return parsed;
  }
  return {
    action: 'search',
    query,
    ...(parsed.status === undefined ? {} : { status: parsed.status }),
    ...(parsed.kind === undefined ? {} : { kind: parsed.kind }),
    ...(parsed.scopeType === undefined ? {} : { scopeType: parsed.scopeType }),
    ...(parsed.scopeId === undefined ? {} : { scopeId: parsed.scopeId }),
    ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
    ...(parsed.json ? { json: true } : {}),
    ...(parsed.includeSensitive ? { includeSensitive: true } : {}),
  };
}

function parseShow(args: readonly string[]): MemoryShowCommand | string {
  let id: string | undefined;
  let json = false;
  let includeSensitive = false;

  for (const arg of args) {
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--include-sensitive') {
      includeSensitive = true;
      continue;
    }
    if (arg.startsWith('--')) {
      return `unknown option: ${arg}`;
    }
    if (id !== undefined) {
      return 'unexpected extra argument';
    }
    id = arg;
  }

  if (id === undefined || id.length === 0) {
    return 'usage: marvis memory show <id> [--json] [--include-sensitive]';
  }
  return {
    action: 'show',
    id,
    ...(json ? { json: true } : {}),
    ...(includeSensitive ? { includeSensitive: true } : {}),
  };
}

function parseAction(
  action: MemoryActionCommand['action'],
  args: readonly string[],
): MemoryActionCommand | string {
  const parsed = parseIdAndOptions(args);
  if (typeof parsed === 'string') {
    return parsed;
  }
  return {
    action,
    id: parsed.id,
    ...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
    ...(parsed.includeSensitive ? { includeSensitive: true } : {}),
    ...(parsed.json ? { json: true } : {}),
  };
}

function parseSupersede(args: readonly string[]): MemorySupersedeCommand | string {
  const ids: string[] = [];
  let reason: string | undefined;
  let json = false;
  let includeSensitive = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--include-sensitive') {
      includeSensitive = true;
      continue;
    }
    if (arg === '--reason') {
      const value = args[index + 1];
      if (value === undefined) {
        return 'missing value for --reason';
      }
      reason = value;
      index += 1;
      continue;
    }
    if (arg?.startsWith('--') === true) {
      return `unknown option: ${arg}`;
    }
    if (arg === undefined || arg.length === 0) {
      return 'unexpected empty argument';
    }
    ids.push(arg);
  }

  if (ids.length !== 2) {
    return 'usage: marvis memory supersede <old_id> <new_id> [--reason <text>] [--json]';
  }
  return {
    action: 'supersede',
    oldId: ids[0] as string,
    newId: ids[1] as string,
    ...(reason === undefined ? {} : { reason }),
    ...(includeSensitive ? { includeSensitive: true } : {}),
    ...(json ? { json: true } : {}),
  };
}

function parseUpdate(args: readonly string[]): MemoryUpdateCommand | string {
  let id: string | undefined;
  let content: string | undefined;
  let importance: number | undefined;
  let sensitivity: MemorySummary['sensitivity'] | undefined;
  let reason: string | undefined;
  let json = false;
  let includeSensitive = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--include-sensitive') {
      includeSensitive = true;
      continue;
    }
    if (arg === '--content' || arg === '--importance' || arg === '--sensitivity') {
      const value = args[index + 1];
      if (value === undefined) {
        return `missing value for ${arg}`;
      }
      if (arg === '--content') {
        content = value;
      } else if (arg === '--importance') {
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 10) {
          return 'invalid value for --importance: expected an integer between 1 and 10';
        }
        importance = parsed;
      } else {
        if (!MEMORY_SENSITIVITIES.includes(value as (typeof MEMORY_SENSITIVITIES)[number])) {
          return 'invalid value for --sensitivity: expected normal or sensitive';
        }
        sensitivity = value as MemorySummary['sensitivity'];
      }
      index += 1;
      continue;
    }
    if (arg === '--reason') {
      const value = args[index + 1];
      if (value === undefined) {
        return 'missing value for --reason';
      }
      reason = value;
      index += 1;
      continue;
    }
    if (arg?.startsWith('--') === true) {
      return `unknown option: ${arg}`;
    }
    if (id !== undefined) {
      return 'unexpected extra argument';
    }
    id = arg;
  }

  if (id === undefined || id.length === 0) {
    return 'usage: marvis memory update <id> [--content <text>] [--importance <1-10>] [--sensitivity normal|sensitive]';
  }
  if (content === undefined && importance === undefined && sensitivity === undefined) {
    return 'update requires at least one of --content, --importance, --sensitivity';
  }
  return {
    action: 'update',
    id,
    ...(content === undefined ? {} : { content }),
    ...(importance === undefined ? {} : { importance }),
    ...(sensitivity === undefined ? {} : { sensitivity }),
    ...(reason === undefined ? {} : { reason }),
    ...(includeSensitive ? { includeSensitive: true } : {}),
    ...(json ? { json: true } : {}),
  };
}

function parseIdAndOptions(args: readonly string[]):
  | {
      id: string;
      reason?: string;
      includeSensitive?: boolean;
      json?: boolean;
    }
  | string {
  let id: string | undefined;
  let reason: string | undefined;
  let json = false;
  let includeSensitive = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--include-sensitive') {
      includeSensitive = true;
      continue;
    }
    if (arg === '--reason') {
      const value = args[index + 1];
      if (value === undefined) {
        return 'missing value for --reason';
      }
      reason = value;
      index += 1;
      continue;
    }
    if (arg?.startsWith('--') === true) {
      return `unknown option: ${arg}`;
    }
    if (arg === undefined || arg.length === 0) {
      return 'unexpected empty argument';
    }
    if (id !== undefined) {
      return 'unexpected extra argument';
    }
    id = arg;
  }

  if (id === undefined) {
    return 'usage: marvis memory <command> <id> [--reason <text>] [--json]';
  }
  return {
    id,
    ...(reason === undefined ? {} : { reason }),
    ...(includeSensitive ? { includeSensitive: true } : {}),
    ...(json ? { json: true } : {}),
  };
}

function parseExtract(args: readonly string[]): MemoryExtractCommand | string {
  let sessionId: string | undefined;
  let fromSeq: number | undefined;
  let toSeq: number | undefined;
  let scopeType: MemorySummary['scope_type'] | undefined;
  let scopeId: string | undefined;
  let json = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--from' || arg === '--to') {
      const raw = args[index + 1];
      const parsed = Number(raw);
      if (raw === undefined || !Number.isSafeInteger(parsed) || parsed < 0) {
        return `invalid value for ${arg}: expected a non-negative integer`;
      }
      if (arg === '--from') {
        fromSeq = parsed;
      } else {
        toSeq = parsed;
      }
      index += 1;
      continue;
    }
    if (arg === '--scope') {
      const value = args[index + 1];
      if (!MEMORY_SCOPE_TYPES.includes(value as (typeof MEMORY_SCOPE_TYPES)[number])) {
        return 'invalid value for --scope';
      }
      scopeType = value as MemorySummary['scope_type'];
      index += 1;
      continue;
    }
    if (arg === '--scope-id') {
      const value = args[index + 1];
      if (value === undefined || value.length === 0) {
        return 'missing value for --scope-id';
      }
      scopeId = value;
      index += 1;
      continue;
    }
    if (arg?.startsWith('--') === true) {
      return `unknown option: ${arg}`;
    }
    if (arg === undefined || arg.length === 0) {
      return 'unexpected empty argument';
    }
    if (sessionId !== undefined) {
      return 'unexpected extra argument';
    }
    sessionId = arg;
  }

  if (sessionId === undefined) {
    return 'usage: marvis memory extract <session_id> [options]';
  }
  if ((scopeType === undefined) !== (scopeId === undefined)) {
    return '--scope and --scope-id must be provided together';
  }
  if (fromSeq !== undefined && toSeq !== undefined && fromSeq > toSeq) {
    return '--from must be less than or equal to --to';
  }
  return {
    action: 'extract',
    sessionId,
    ...(fromSeq === undefined ? {} : { fromSeq }),
    ...(toSeq === undefined ? {} : { toSeq }),
    ...(scopeType === undefined ? {} : { scopeType }),
    ...(scopeId === undefined ? {} : { scopeId }),
    ...(json ? { json: true } : {}),
  };
}

function parseFilters(
  args: readonly string[],
  options: { readonly allowOffset: boolean; readonly maxLimit: number },
):
  | {
      status?: MemoryStatusFilter;
      kind?: MemorySummary['kind'];
      scopeType?: MemorySummary['scope_type'];
      scopeId?: string;
      limit?: number;
      offset?: number;
      json?: boolean;
      includeSensitive?: boolean;
    }
  | string {
  let status: MemoryStatusFilter | undefined;
  let kind: MemorySummary['kind'] | undefined;
  let scopeType: MemorySummary['scope_type'] | undefined;
  let scopeId: string | undefined;
  let limit: number | undefined;
  let offset: number | undefined;
  let json = false;
  let includeSensitive = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--include-sensitive') {
      includeSensitive = true;
      continue;
    }
    if (arg === '--status') {
      const value = args[index + 1];
      if (value !== 'all' && !MEMORY_STATUSES.includes(value as (typeof MEMORY_STATUSES)[number])) {
        return 'invalid value for --status';
      }
      status = value as MemoryStatusFilter;
      index += 1;
      continue;
    }
    if (arg === '--kind') {
      const value = args[index + 1];
      if (!MEMORY_KINDS.includes(value as (typeof MEMORY_KINDS)[number])) {
        return 'invalid value for --kind';
      }
      kind = value as MemorySummary['kind'];
      index += 1;
      continue;
    }
    if (arg === '--scope') {
      const value = args[index + 1];
      if (!MEMORY_SCOPE_TYPES.includes(value as (typeof MEMORY_SCOPE_TYPES)[number])) {
        return 'invalid value for --scope';
      }
      scopeType = value as MemorySummary['scope_type'];
      index += 1;
      continue;
    }
    if (arg === '--scope-id') {
      const value = args[index + 1];
      if (value === undefined || value.length === 0) {
        return 'missing value for --scope-id';
      }
      scopeId = value;
      index += 1;
      continue;
    }
    if (arg === '--limit') {
      const parsed = Number(args[index + 1]);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > options.maxLimit) {
        return `invalid value for --limit: expected an integer between 1 and ${options.maxLimit}`;
      }
      limit = parsed;
      index += 1;
      continue;
    }
    if (arg === '--offset') {
      if (!options.allowOffset) {
        return 'unknown option: --offset';
      }
      const parsed = Number(args[index + 1]);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 100_000) {
        return 'invalid value for --offset: expected an integer between 0 and 100000';
      }
      offset = parsed;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }

  if ((scopeType === undefined) !== (scopeId === undefined)) {
    return '--scope and --scope-id must be provided together';
  }

  return {
    ...(status === undefined ? {} : { status }),
    ...(kind === undefined ? {} : { kind }),
    ...(scopeType === undefined ? {} : { scopeType }),
    ...(scopeId === undefined ? {} : { scopeId }),
    ...(limit === undefined ? {} : { limit }),
    ...(offset === undefined ? {} : { offset }),
    ...(json ? { json: true } : {}),
    ...(includeSensitive ? { includeSensitive: true } : {}),
  };
}

function printMemoryTable(memories: readonly MemorySummary[], io: CommandIo): void {
  if (memories.length === 0) {
    io.out('no memories');
    return;
  }
  const rows = memories.map((memory) => memoryRow(memory));
  const headers = [
    'ID',
    'KIND',
    'STATUS',
    'ORIGIN',
    'AUTH',
    'CONF',
    'IMP',
    'PIN',
    'SCOPE',
    'CONTENT',
  ];
  printTable(headers, rows, io);
}

function printSearchTable(results: readonly MemorySearchHit[], io: CommandIo): void {
  if (results.length === 0) {
    io.out('no memories');
    return;
  }
  const rows = results.map((result) => [result.score.toFixed(3), ...memoryRow(result.memory)]);
  const headers = [
    'SCORE',
    'ID',
    'KIND',
    'STATUS',
    'ORIGIN',
    'AUTH',
    'CONF',
    'IMP',
    'PIN',
    'SCOPE',
    'CONTENT',
  ];
  printTable(headers, rows, io);
}

function memoryRow(memory: MemorySummary): string[] {
  return [
    memory.id,
    memory.kind,
    memory.status,
    memory.origin,
    memory.authority,
    memory.confidence.toFixed(2),
    String(memory.importance),
    memory.pinned ? 'yes' : 'no',
    `${memory.scope_type}:${memory.scope_id}`,
    preview(memory.content),
  ];
}

function printMemoryDetail(detail: MemoryDetail, io: CommandIo): void {
  const memory = detail.memory;
  const lines = [
    `id          ${memory.id}`,
    `kind        ${memory.kind}`,
    `status      ${memory.status}`,
    `origin      ${memory.origin}`,
    `authority   ${memory.authority}`,
    `confidence  ${memory.confidence.toFixed(2)}`,
    `importance  ${memory.importance}`,
    `scope       ${memory.scope_type}:${memory.scope_id}`,
    `subject     ${formatSubject(memory)}`,
    `pinned      ${memory.pinned ? 'yes' : 'no'}`,
    `created     ${memory.created_at}`,
    `updated     ${memory.updated_at}`,
    `sensitivity ${memory.sensitivity}`,
    `content     ${memory.content}`,
    `evidence    ${detail.evidence.length}`,
  ];
  for (const evidence of detail.evidence) {
    lines.push(
      `  - ${evidence.source_ref}  ${evidence.observed_at}  ${evidence.session_ref ?? '-'}  ${evidence.excerpt ?? '-'}`,
    );
  }
  io.out(lines.join('\n'));
}

function formatSubject(memory: MemorySummary): string {
  if (memory.subject_type === null && memory.subject_id === null) {
    return '-';
  }
  return `${memory.subject_type ?? '-'}:${memory.subject_id ?? '-'}`;
}

function printTable(headers: readonly string[], rows: readonly string[][], io: CommandIo): void {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => row[column]?.length ?? 0)),
  );
  io.out(formatRow(headers, widths));
  for (const row of rows) {
    io.out(formatRow(row, widths));
  }
}

function formatRow(cells: readonly string[], widths: readonly number[]): string {
  return cells
    .map((cell, index) => cell.padEnd(widths[index] ?? cell.length))
    .join('  ')
    .trimEnd();
}

function preview(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > 40 ? `${normalized.slice(0, 37)}...` : normalized;
}

function memoryActionMethod(action: MemoryActionCommand['action']): string {
  return `memory.${action}`;
}

function pastTense(action: MemoryActionCommand['action']): string {
  switch (action) {
    case 'confirm':
      return 'confirmed';
    case 'reject':
      return 'rejected';
    case 'archive':
      return 'archived';
    case 'forget':
      return 'forgotten';
    case 'pin':
      return 'pinned';
    case 'unpin':
      return 'unpinned';
  }
}
