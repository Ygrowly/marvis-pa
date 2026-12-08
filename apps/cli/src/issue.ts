import { readFileSync } from 'node:fs';
import type { GatewayClient } from './client.js';
import type { CommandIo } from './commands.js';

interface ApiIssue {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly source_type: string;
  readonly occurrence_count: number;
  readonly is_complex: boolean;
  readonly is_stuck: boolean;
  readonly diagnosis: {
    readonly triage: string;
    readonly route: string | null;
    readonly procrastination_cause: string | null;
    readonly note: string | null;
  } | null;
  readonly success_condition: string | null;
  readonly current_solution_id: string | null;
  readonly follow_up_at: string | null;
  readonly resolution_note: string | null;
}

interface ApiSolution {
  readonly id: string;
  readonly status: string;
  readonly description: string;
  readonly dose: string | null;
  readonly follow_up_at: string | null;
  readonly result_note: string | null;
}

export type IssueCommand =
  | {
      readonly kind: 'create';
      readonly title: string;
      readonly source: string;
      readonly ref: string;
      readonly evidence: readonly string[];
      readonly json?: boolean;
    }
  | {
      readonly kind: 'list';
      readonly status?: string;
      readonly source?: string;
      readonly limit?: number;
      readonly json?: boolean;
    }
  | { readonly kind: 'get'; readonly id: string; readonly json?: boolean }
  | {
      readonly kind: 'diagnose';
      readonly id: string;
      readonly patch: Readonly<Record<string, unknown>>;
      readonly json?: boolean;
    }
  | {
      readonly kind: 'add-solutions';
      readonly id: string;
      readonly solutions: readonly Readonly<Record<string, unknown>>[];
      readonly json?: boolean;
    }
  | {
      readonly kind: 'select';
      readonly id: string;
      readonly solution: string;
      readonly success: string;
      readonly followUp: string;
      readonly dose: string;
      readonly json?: boolean;
    }
  | {
      readonly kind: 'schedule';
      readonly id: string;
      readonly minutes: number;
      readonly obstacle: string;
      readonly description?: string;
      readonly category?: string;
      readonly json?: boolean;
    }
  | {
      readonly kind: 'follow-up';
      readonly id: string;
      readonly outcome: string;
      readonly note: string;
      readonly evidence: readonly string[];
      readonly followUp?: string;
      readonly json?: boolean;
    }
  | {
      readonly kind: 'close';
      readonly id: string;
      readonly outcome: string;
      readonly note: string;
      readonly evidence: readonly string[];
      readonly json?: boolean;
    }
  | { readonly kind: 'due'; readonly date?: string; readonly json?: boolean }
  | {
      readonly kind: 'stats';
      readonly from: string;
      readonly to: string;
      readonly json?: boolean;
    };

const ISSUE_SOURCE_TYPES = ['review', 'dispatch', 'user', 'mastery'] as const;
const ISSUE_STATUSES = [
  'open',
  'diagnosing',
  'experimenting',
  'resolved',
  'escalated',
  'dropped',
] as const;
const FOLLOW_UP_OUTCOMES = ['resolved', 'continue', 'next_solution', 'escalate', 'drop'] as const;
const CLOSE_OUTCOMES = ['resolved', 'escalated', 'dropped'] as const;
const DISPATCH_CATEGORIES = ['work', 'life', 'project', 'learning', 'other'] as const;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function parseIssueArgs(args: readonly string[]): IssueCommand | string {
  const [subcommand, ...rest] = args;
  switch (subcommand) {
    case 'create':
      return parseCreate(rest);
    case 'list':
      return parseList(rest);
    case 'get':
      return parseGet(rest);
    case 'diagnose':
      return parseDiagnose(rest);
    case 'add-solutions':
      return parseAddSolutions(rest);
    case 'select':
      return parseSelect(rest);
    case 'schedule':
      return parseSchedule(rest);
    case 'follow-up':
      return parseFollowUp(rest);
    case 'close':
      return parseClose(rest);
    case 'due':
      return parseDue(rest);
    case 'stats':
      return parseStats(rest);
    default:
      return issueUsage();
  }
}

export async function runIssue(
  client: GatewayClient,
  command: IssueCommand,
  io: CommandIo,
): Promise<number> {
  switch (command.kind) {
    case 'create': {
      const result = await client.rpc<{ issue: ApiIssue; deduplicated: boolean }>('issue.create', {
        title: command.title,
        source_type: command.source,
        source_ref: command.ref,
        ...(command.evidence.length === 0 ? {} : { evidence_refs: command.evidence }),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      const prefix = result.deduplicated ? 'updated' : 'created';
      io.out(`${prefix} issue ${formatIssue(result.issue)}`);
      return 0;
    }
    case 'list': {
      const result = await client.rpc<{ issues: readonly ApiIssue[] }>('issue.list', {
        ...(command.status === undefined ? {} : { status: command.status }),
        ...(command.source === undefined ? {} : { source_type: command.source }),
        ...(command.limit === undefined ? {} : { limit: command.limit }),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      if (result.issues.length === 0) {
        io.out('no issues');
        return 0;
      }
      for (const issue of result.issues) {
        io.out(formatIssue(issue));
      }
      return 0;
    }
    case 'get': {
      const result = await client.rpc<{ issue: ApiIssue; solutions: readonly ApiSolution[] }>(
        'issue.get',
        { id: command.id },
      );
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      printIssue(result.issue, io);
      printSolutions(result.solutions, io);
      return 0;
    }
    case 'diagnose': {
      const result = await client.rpc<{ issue: ApiIssue }>('issue.diagnose', {
        ...command.patch,
        id: command.id,
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      printIssue(result.issue, io);
      return 0;
    }
    case 'add-solutions': {
      const result = await client.rpc<{ solutions: readonly ApiSolution[] }>(
        'issue.add_solutions',
        { id: command.id, solutions: command.solutions },
      );
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      io.out(`added ${result.solutions.length} solution(s)`);
      printSolutions(result.solutions, io);
      return 0;
    }
    case 'select': {
      const result = await client.rpc<{ issue: ApiIssue }>('issue.select_solution', {
        id: command.id,
        solution_id: command.solution,
        success_condition: command.success,
        follow_up_at: command.followUp,
        dose: command.dose,
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      io.out(
        `experimenting ${result.issue.id} until ${result.issue.follow_up_at ?? command.followUp}`,
      );
      printIssue(result.issue, io);
      return 0;
    }
    case 'schedule': {
      const result = await client.rpc<{ item: { id: string; issue_id: string | null } }>(
        'issue.schedule',
        {
          id: command.id,
          estimated_minutes: command.minutes,
          prewritten_obstacle: command.obstacle,
          ...(command.description === undefined ? {} : { description: command.description }),
          ...(command.category === undefined ? {} : { category: command.category }),
        },
      );
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      io.out(`scheduled dispatch item ${result.item.id} for issue ${result.item.issue_id}`);
      return 0;
    }
    case 'follow-up': {
      const result = await client.rpc<{ issue: ApiIssue }>('issue.follow_up', {
        id: command.id,
        outcome: command.outcome,
        note: command.note,
        ...(command.evidence.length === 0 ? {} : { evidence_refs: command.evidence }),
        ...(command.followUp === undefined ? {} : { follow_up_at: command.followUp }),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      printIssue(result.issue, io);
      return 0;
    }
    case 'close': {
      const result = await client.rpc<{ issue: ApiIssue }>('issue.close', {
        id: command.id,
        outcome: command.outcome,
        note: command.note,
        ...(command.evidence.length === 0 ? {} : { evidence_refs: command.evidence }),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      printIssue(result.issue, io);
      return 0;
    }
    case 'due': {
      const result = await client.rpc<{
        issues: readonly { issue: ApiIssue; overdue: boolean }[];
      }>('issue.due', {
        ...(command.date === undefined ? {} : { date: command.date }),
      });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      if (result.issues.length === 0) {
        io.out('no due issues');
        return 0;
      }
      for (const entry of result.issues) {
        const marker = entry.overdue ? 'overdue' : 'due';
        io.out(
          `${marker.padEnd(8)} ${entry.issue.follow_up_at ?? 'n/a'} ${formatIssue(entry.issue)}`,
        );
      }
      return 0;
    }
    case 'stats': {
      const result = await client.rpc<{
        issues: Record<string, number | null>;
        solutions: Record<string, number>;
        by_source: Record<string, number>;
      }>('issue.stats', { from: command.from, to: command.to });
      if (command.json === true) {
        io.out(JSON.stringify(result, null, 2));
        return 0;
      }
      io.out(`issue stats ${command.from} .. ${command.to}`);
      io.out(
        `  issues ${result.issues.total}: open ${result.issues.open} / diagnosing ${result.issues.diagnosing} / experimenting ${result.issues.experimenting} / resolved ${result.issues.resolved} / escalated ${result.issues.escalated} / dropped ${result.issues.dropped}`,
      );
      io.out(
        `  complex ${result.issues.complex} / stuck ${result.issues.stuck} / avg survival ${result.issues.average_survival_days ?? 'n/a'}d / avg open age ${result.issues.average_open_age_days ?? 'n/a'}d`,
      );
      io.out(
        `  solutions ${result.solutions.total}: proposed ${result.solutions.proposed} / trying ${result.solutions.trying} / worked ${result.solutions.worked} / ruled out ${result.solutions.ruled_out} / abandoned ${result.solutions.abandoned}`,
      );
      io.out(
        `  by source: review ${result.by_source.review} / dispatch ${result.by_source.dispatch} / user ${result.by_source.user} / mastery ${result.by_source.mastery}`,
      );
      return 0;
    }
  }
}

function printIssue(issue: ApiIssue, io: CommandIo): void {
  const flags = [issue.is_complex ? 'complex' : null, issue.is_stuck ? 'stuck' : null].filter(
    (flag): flag is string => flag !== null,
  );
  io.out(
    `issue ${issue.id} ${issue.status} repeats:${issue.occurrence_count} ${issue.title}${flags.length === 0 ? '' : ` [${flags.join(',')}]`}`,
  );
  io.out(`  source ${issue.source_type}`);
  if (issue.diagnosis !== null) {
    const route = issue.diagnosis.route === null ? '' : ` route:${issue.diagnosis.route}`;
    const cause =
      issue.diagnosis.procrastination_cause === null
        ? ''
        : `  procrastination:${issue.diagnosis.procrastination_cause}`;
    io.out(`  triage ${issue.diagnosis.triage}${route}${cause}`);
  }
  if (issue.success_condition !== null) {
    io.out(`  success: ${issue.success_condition}`);
  }
  if (issue.follow_up_at !== null) {
    io.out(`  follow-up: ${issue.follow_up_at}`);
  }
  if (issue.resolution_note !== null) {
    io.out(`  resolution: ${issue.resolution_note}`);
  }
}

function printSolutions(solutions: readonly ApiSolution[], io: CommandIo): void {
  if (solutions.length === 0) {
    io.out('no solutions');
    return;
  }
  io.out('solutions:');
  for (const solution of solutions) {
    const dose = solution.dose === null ? '' : ` dose:${solution.dose}`;
    const followUp = solution.follow_up_at === null ? '' : ` next:${solution.follow_up_at}`;
    const result = solution.result_note === null ? '' : ` -> ${solution.result_note}`;
    io.out(
      `  ${solution.status.padEnd(9)} ${solution.description}${dose}${followUp}  [${solution.id}]${result}`,
    );
  }
}

function formatIssue(issue: ApiIssue): string {
  const flags = [issue.is_complex ? 'complex' : null, issue.is_stuck ? 'stuck' : null].filter(
    (flag): flag is string => flag !== null,
  );
  const flagText = flags.length === 0 ? '' : ` [${flags.join(',')}]`;
  return `${issue.status.padEnd(13)} repeats:${issue.occurrence_count} ${issue.title}  [${issue.id}]${flagText}`;
}

function parseCreate(args: readonly string[]): IssueCommand | string {
  let title: string | undefined;
  let source = 'user';
  let ref = 'cli';
  const evidence: string[] = [];
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--source') {
      if (value === undefined || !isOneOf(value, ISSUE_SOURCE_TYPES)) {
        return `invalid value for --source: expected ${ISSUE_SOURCE_TYPES.join('|')}`;
      }
      source = value;
      index += 1;
      continue;
    }
    if (arg === '--ref') {
      if (value === undefined) return 'missing value for --ref';
      ref = value;
      index += 1;
      continue;
    }
    if (arg === '--evidence') {
      if (value === undefined) return 'missing value for --evidence';
      evidence.push(value);
      index += 1;
      continue;
    }
    if (arg?.startsWith('--') === true) {
      return `unknown option: ${arg}`;
    }
    if (title !== undefined) {
      return 'unexpected extra argument';
    }
    title = arg;
  }
  if (title === undefined || title.length === 0) {
    return issueUsage();
  }
  return {
    kind: 'create',
    title,
    source,
    ref,
    evidence,
    ...(json ? { json: true } : {}),
  };
}

function parseList(args: readonly string[]): IssueCommand | string {
  let status: string | undefined;
  let source: string | undefined;
  let limit: number | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--status') {
      if (value === undefined || !isOneOf(value, ISSUE_STATUSES)) {
        return `invalid value for --status: expected ${ISSUE_STATUSES.join('|')}`;
      }
      status = value;
      index += 1;
      continue;
    }
    if (arg === '--source') {
      if (value === undefined || !isOneOf(value, ISSUE_SOURCE_TYPES)) {
        return `invalid value for --source: expected ${ISSUE_SOURCE_TYPES.join('|')}`;
      }
      source = value;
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
    kind: 'list',
    ...(status === undefined ? {} : { status }),
    ...(source === undefined ? {} : { source }),
    ...(limit === undefined ? {} : { limit }),
    ...(json ? { json: true } : {}),
  };
}

function parseGet(args: readonly string[]): IssueCommand | string {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith('--')) {
    return 'usage: marvis issue get <issue-id> [--json]';
  }
  const json = parseJsonOnly(rest);
  if (json === null) return 'usage: marvis issue get <issue-id> [--json]';
  return { kind: 'get', id, ...(json ? { json: true } : {}) };
}

function parseDiagnose(args: readonly string[]): IssueCommand | string {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith('--')) {
    return 'usage: marvis issue diagnose <issue-id> (--file <patch.json> | --patch <json>) [--json]';
  }
  const parsed = parsePatchFlags(rest);
  if (typeof parsed === 'string') return parsed;
  if (Array.isArray(parsed.patch)) return 'patch must be a JSON object';
  return {
    kind: 'diagnose',
    id,
    patch: parsed.patch as Readonly<Record<string, unknown>>,
    ...(parsed.json ? { json: true } : {}),
  };
}

function parseAddSolutions(args: readonly string[]): IssueCommand | string {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith('--')) {
    return 'usage: marvis issue add-solutions <issue-id> (--file <solutions.json> | --patch <json>) [--json]';
  }
  const parsed = parsePatchFlags(rest, { allowArray: true });
  if (typeof parsed === 'string') return parsed;
  const raw = Array.isArray(parsed.patch)
    ? parsed.patch
    : (parsed.patch as { solutions?: unknown }).solutions;
  if (!Array.isArray(raw) || raw.length === 0) {
    return 'solutions must be a non-empty JSON array (or {"solutions": [...]})';
  }
  const solutions: Array<Readonly<Record<string, unknown>>> = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return 'each solution must be a JSON object';
    }
    solutions.push(entry as Record<string, unknown>);
  }
  return {
    kind: 'add-solutions',
    id,
    solutions,
    ...(parsed.json ? { json: true } : {}),
  };
}

function parseSelect(args: readonly string[]): IssueCommand | string {
  const [id, solution, ...rest] = args;
  if (
    id === undefined ||
    solution === undefined ||
    id.startsWith('--') ||
    solution.startsWith('--')
  ) {
    return selectUsage();
  }
  let success: string | undefined;
  let followUp: string | undefined;
  let dose: string | undefined;
  let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const value = rest[index + 1];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--success') {
      if (value === undefined) return 'missing value for --success';
      success = value;
      index += 1;
      continue;
    }
    if (arg === '--follow-up') {
      if (value === undefined || !isValidDateKey(value)) {
        return 'invalid value for --follow-up: expected YYYY-MM-DD';
      }
      followUp = value;
      index += 1;
      continue;
    }
    if (arg === '--dose') {
      if (value === undefined) return 'missing value for --dose';
      dose = value;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  if (success === undefined || followUp === undefined || dose === undefined) {
    return selectUsage();
  }
  return {
    kind: 'select',
    id,
    solution,
    success,
    followUp,
    dose,
    ...(json ? { json: true } : {}),
  };
}

function parseSchedule(args: readonly string[]): IssueCommand | string {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith('--')) {
    return scheduleUsage();
  }
  let minutes: number | undefined;
  let obstacle: string | undefined;
  let description: string | undefined;
  let category: string | undefined;
  let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const value = rest[index + 1];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--minutes') {
      const number = Number(value);
      if (!Number.isSafeInteger(number) || number < 1) {
        return 'invalid value for --minutes: expected a positive integer';
      }
      minutes = number;
      index += 1;
      continue;
    }
    if (arg === '--obstacle') {
      if (value === undefined) return 'missing value for --obstacle';
      obstacle = value;
      index += 1;
      continue;
    }
    if (arg === '--description') {
      if (value === undefined) return 'missing value for --description';
      description = value;
      index += 1;
      continue;
    }
    if (arg === '--category') {
      if (value === undefined || !isOneOf(value, DISPATCH_CATEGORIES)) {
        return `invalid value for --category: expected ${DISPATCH_CATEGORIES.join('|')}`;
      }
      category = value;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  if (minutes === undefined || obstacle === undefined) {
    return scheduleUsage();
  }
  return {
    kind: 'schedule',
    id,
    minutes,
    obstacle,
    ...(description === undefined ? {} : { description }),
    ...(category === undefined ? {} : { category }),
    ...(json ? { json: true } : {}),
  };
}

function parseFollowUp(args: readonly string[]): IssueCommand | string {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith('--')) {
    return followUpUsage();
  }
  let outcome: string | undefined;
  let note: string | undefined;
  let followUp: string | undefined;
  const evidence: string[] = [];
  let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const value = rest[index + 1];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--outcome') {
      if (value === undefined || !isOneOf(value, FOLLOW_UP_OUTCOMES)) {
        return `invalid value for --outcome: expected ${FOLLOW_UP_OUTCOMES.join('|')}`;
      }
      outcome = value;
      index += 1;
      continue;
    }
    if (arg === '--note') {
      if (value === undefined) return 'missing value for --note';
      note = value;
      index += 1;
      continue;
    }
    if (arg === '--follow-up') {
      if (value === undefined || !isValidDateKey(value)) {
        return 'invalid value for --follow-up: expected YYYY-MM-DD';
      }
      followUp = value;
      index += 1;
      continue;
    }
    if (arg === '--evidence') {
      if (value === undefined) return 'missing value for --evidence';
      evidence.push(value);
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  if (outcome === undefined || note === undefined) {
    return followUpUsage();
  }
  return {
    kind: 'follow-up',
    id,
    outcome,
    note,
    evidence,
    ...(followUp === undefined ? {} : { followUp }),
    ...(json ? { json: true } : {}),
  };
}

function parseClose(args: readonly string[]): IssueCommand | string {
  const [id, ...rest] = args;
  if (id === undefined || id.startsWith('--')) {
    return closeUsage();
  }
  let outcome: string | undefined;
  let note: string | undefined;
  const evidence: string[] = [];
  let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    const value = rest[index + 1];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--outcome') {
      if (value === undefined || !isOneOf(value, CLOSE_OUTCOMES)) {
        return `invalid value for --outcome: expected ${CLOSE_OUTCOMES.join('|')}`;
      }
      outcome = value;
      index += 1;
      continue;
    }
    if (arg === '--note') {
      if (value === undefined) return 'missing value for --note';
      note = value;
      index += 1;
      continue;
    }
    if (arg === '--evidence') {
      if (value === undefined) return 'missing value for --evidence';
      evidence.push(value);
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }
  if (outcome === undefined || note === undefined) {
    return closeUsage();
  }
  return {
    kind: 'close',
    id,
    outcome,
    note,
    evidence,
    ...(json ? { json: true } : {}),
  };
}

function parseDue(args: readonly string[]): IssueCommand | string {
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

function parseStats(args: readonly string[]): IssueCommand | string {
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
    return 'usage: marvis issue stats --from <YYYY-MM-DD> --to <YYYY-MM-DD> [--json]';
  }
  return { kind: 'stats', from, to, ...(json ? { json: true } : {}) };
}

function parsePatchFlags(
  args: readonly string[],
  options: { readonly allowArray?: boolean } = {},
):
  | {
      readonly patch: Readonly<Record<string, unknown>> | readonly unknown[];
      readonly json: boolean;
    }
  | string {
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
  if (Array.isArray(value)) {
    return options.allowArray === true ? { patch: value, json } : 'patch must be a JSON object';
  }
  if (typeof value !== 'object' || value === null) {
    return 'patch must be a JSON object';
  }
  return { patch: value as Record<string, unknown>, json };
}

function parseJsonOnly(args: readonly string[]): boolean | null {
  if (args.length === 0) return false;
  if (args.length === 1 && args[0] === '--json') return true;
  return null;
}

function isOneOf<T extends string>(value: string, values: readonly T[]): value is T {
  return (values as readonly string[]).includes(value);
}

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

function selectUsage(): string {
  return 'usage: marvis issue select <issue-id> <solution-id> --success <text> --follow-up <YYYY-MM-DD> --dose <text> [--json]';
}

function scheduleUsage(): string {
  return 'usage: marvis issue schedule <issue-id> --minutes <n> --obstacle <text> [--description <text>] [--category <work|life|project|learning|other>] [--json]';
}

function followUpUsage(): string {
  return 'usage: marvis issue follow-up <issue-id> --outcome <resolved|continue|next_solution|escalate|drop> --note <text> [--evidence <ref>]... [--follow-up <YYYY-MM-DD>] [--json]';
}

function closeUsage(): string {
  return 'usage: marvis issue close <issue-id> --outcome <resolved|escalated|dropped> --note <text> [--evidence <ref>]... [--json]';
}

export function issueUsage(): string {
  return `usage:
  marvis issue create <title> [--source <review|dispatch|user|mastery>] [--ref <text>] [--evidence <ref>]... [--json]
  marvis issue list [--status <status>] [--source <type>] [--limit <n>] [--json]
  marvis issue get <issue-id> [--json]
  marvis issue diagnose <issue-id> (--file <patch.json> | --patch <json>) [--json]
  marvis issue add-solutions <issue-id> (--file <solutions.json> | --patch <json-array>) [--json]
  ${selectUsage().replace(/^usage: /, '')}
  ${scheduleUsage().replace(/^usage: /, '')}
  ${followUpUsage().replace(/^usage: /, '')}
  ${closeUsage().replace(/^usage: /, '')}
  marvis issue due [--date <YYYY-MM-DD>] [--json]
  marvis issue stats --from <YYYY-MM-DD> --to <YYYY-MM-DD> [--json]`;
}
