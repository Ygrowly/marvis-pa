import { readFile } from 'node:fs/promises';
import type { GatewayClient } from './client.js';
import type { CommandIo } from './commands.js';

export type MasteryCommand =
  | { readonly action: 'profiles'; readonly json?: boolean }
  | {
      readonly action: 'clone';
      readonly templateId: string;
      readonly newId: string;
      readonly name?: string;
      readonly json?: boolean;
    }
  | {
      readonly action: 'create';
      readonly goalId: string;
      readonly title: string;
      readonly profileId: string;
      readonly json?: boolean;
    }
  | { readonly action: 'show'; readonly breakpointId: string; readonly json?: boolean }
  | {
      readonly action: 'keypoints';
      readonly breakpointId: string;
      readonly file: string;
      readonly json?: boolean;
    }
  | {
      readonly action: 'questions';
      readonly breakpointId: string;
      readonly file: string;
      readonly json?: boolean;
    }
  | {
      readonly action: 'attach';
      readonly breakpointId: string;
      readonly file: string;
      readonly json?: boolean;
    }
  | {
      readonly action: 'propose';
      readonly breakpointId: string;
      readonly file: string;
      readonly sourceRef: string;
      readonly json?: boolean;
    }
  | { readonly action: 'gen-questions'; readonly breakpointId: string; readonly json?: boolean }
  | {
      readonly action: 'check';
      readonly breakpointId: string;
      readonly file: string;
      readonly json?: boolean;
    }
  | { readonly action: 'due'; readonly withinDays: number; readonly json?: boolean }
  | { readonly action: 'summary'; readonly goalId: string; readonly json?: boolean }
  | {
      readonly action: 'contest';
      readonly evidenceId: string;
      readonly reason: string;
      readonly json?: boolean;
    };

export function parseMasteryArgs(args: readonly string[]): MasteryCommand | string {
  const [subcommand, ...rest] = args;
  switch (subcommand) {
    case 'profiles':
      return parseProfiles(rest);
    case 'clone':
      return parseClone(rest);
    case 'create':
      return parseCreate(rest);
    case 'show':
      return parseShow(rest);
    case 'keypoints':
      return parseFileCommand('keypoints', rest);
    case 'questions':
      return parseFileCommand('questions', rest);
    case 'attach':
      return parseFileCommand('attach', rest);
    case 'propose':
      return parsePropose(rest);
    case 'gen-questions':
      return parseGenQuestions(rest);
    case 'check':
      return parseFileCommand('check', rest);
    case 'due':
      return parseDue(rest);
    case 'summary':
      return parseSummary(rest);
    case 'contest':
      return parseContest(rest);
    default:
      return masteryUsage();
  }
}

export async function runMastery(
  client: GatewayClient,
  command: MasteryCommand,
  io: CommandIo,
): Promise<number> {
  switch (command.action) {
    case 'profiles': {
      const profiles =
        await client.rpc<
          Array<{ id: string; name: string; version: number; is_template: boolean }>
        >('mastery.profile_list');
      if (command.json) {
        io.out(JSON.stringify(profiles, null, 2));
      } else {
        for (const profile of profiles) {
          io.out(
            `${profile.id}\t${profile.name}\tv${profile.version}${profile.is_template ? '\ttemplate' : ''}`,
          );
        }
      }
      return 0;
    }
    case 'clone': {
      const profile = await client.rpc<Record<string, unknown>>('mastery.profile_clone', {
        template_id: command.templateId,
        new_id: command.newId,
        ...(command.name === undefined ? {} : { name: command.name }),
      });
      io.out(command.json ? JSON.stringify(profile, null, 2) : `created profile ${command.newId}`);
      return 0;
    }
    case 'create': {
      const breakpoint = await client.rpc<BreakpointPayload>('mastery.create_breakpoint', {
        goal_id: command.goalId,
        title: command.title,
        profile_id: command.profileId,
      });
      if (command.json) {
        io.out(JSON.stringify(breakpoint, null, 2));
      } else {
        io.out(`${breakpoint.id}\t${breakpoint.current_stage}\t${breakpoint.status}`);
      }
      return 0;
    }
    case 'show': {
      const detail = await client.rpc<unknown>('mastery.get', { id: command.breakpointId });
      if (command.json) {
        io.out(JSON.stringify(detail, null, 2));
      } else {
        printBreakpointDetail(detail, io);
      }
      return 0;
    }
    case 'keypoints':
    case 'questions':
    case 'attach': {
      const payload = await readPayload(command.file, io);
      if (payload === null) return 1;
      const result =
        command.action === 'attach'
          ? await client.rpc<unknown>('mastery.attach_evidence', {
              ...requireObject(payload),
              breakpoint_id: command.breakpointId,
            })
          : command.action === 'keypoints'
            ? await client.rpc<unknown>('mastery.confirm_key_points', {
                breakpoint_id: command.breakpointId,
                key_points: unwrapList(payload, 'key_points'),
              })
            : await client.rpc<unknown>('mastery.save_questions', {
                breakpoint_id: command.breakpointId,
                questions: unwrapList(payload, 'questions'),
              });
      io.out(command.json ? JSON.stringify(result, null, 2) : `${command.action} ok`);
      return 0;
    }
    case 'propose': {
      let source: string;
      try {
        source = await readFile(command.file, 'utf8');
      } catch (error) {
        io.err(
          `failed to read ${command.file}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return 1;
      }
      const result = await client.rpc<{ key_points: KeyPointPayload[] }>(
        'mastery.propose_key_points',
        {
          breakpoint_id: command.breakpointId,
          source,
          source_ref: command.sourceRef,
        },
      );
      if (command.json) {
        io.out(JSON.stringify(result, null, 2));
      } else {
        for (const keyPoint of result.key_points) {
          io.out(
            `${keyPoint.target_stage}\t${keyPoint.importance}\t${keyPoint.title}\t${keyPoint.expected_points}`,
          );
        }
      }
      return 0;
    }
    case 'gen-questions': {
      const result = await client.rpc<{ questions: QuestionPayload[] }>(
        'mastery.generate_questions',
        { breakpoint_id: command.breakpointId },
      );
      if (command.json) {
        io.out(JSON.stringify(result, null, 2));
      } else {
        for (const question of result.questions) {
          io.out(
            `${question.target_stage}\t${question.mode}\t${question.key_point_id}\t${question.question}`,
          );
        }
      }
      return 0;
    }
    case 'check': {
      const payload = await readPayload(command.file, io);
      if (payload === null) return 1;
      const result = await client.rpc<{
        breakpoint?: BreakpointPayload;
        judge?: { model?: string; score?: number; passed?: boolean; stage?: string };
      }>('mastery.check', { ...requireObject(payload), breakpoint_id: command.breakpointId });
      if (command.json) {
        io.out(JSON.stringify(result, null, 2));
      } else {
        const judge = result.judge ?? {};
        io.out(
          `check\tstage=${judge.stage ?? '-'}\tpassed=${String(judge.passed ?? false)}\tscore=${String(judge.score ?? '-')}\tjudge=${judge.model ?? '-'}`,
        );
        if (result.breakpoint !== undefined) {
          io.out(
            `breakpoint\t${result.breakpoint.id}\t${result.breakpoint.current_stage}\t${result.breakpoint.status}`,
          );
        }
      }
      return 0;
    }
    case 'due': {
      const due = await client.rpc<BreakpointPayload[]>('mastery.due', {
        within_days: command.withinDays,
      });
      if (command.json) {
        io.out(JSON.stringify(due, null, 2));
      } else if (due.length === 0) {
        io.out('no breakpoints due');
      } else {
        for (const breakpoint of due) {
          io.out(
            `${breakpoint.id}\t${breakpoint.current_stage}\t${breakpoint.status}\t${breakpoint.next_check_at ?? '-'}`,
          );
        }
      }
      return 0;
    }
    case 'summary': {
      const summary = await client.rpc<unknown>('mastery.summary', { goal_id: command.goalId });
      if (command.json) {
        io.out(JSON.stringify(summary, null, 2));
      } else {
        printSummary(summary, io);
      }
      return 0;
    }
    case 'contest': {
      const result = await client.rpc<{ breakpoint: BreakpointPayload }>('mastery.contest', {
        evidence_id: command.evidenceId,
        reason: command.reason,
      });
      io.out(
        command.json
          ? JSON.stringify(result, null, 2)
          : `contested ${command.evidenceId} (${result.breakpoint.status})`,
      );
      return 0;
    }
  }
}

interface BreakpointPayload {
  readonly id: string;
  readonly title?: string;
  readonly current_stage: string;
  readonly status: string;
  readonly next_check_at: string | null;
}

interface KeyPointPayload {
  readonly title: string;
  readonly expected_points: string;
  readonly importance: string;
  readonly target_stage: string;
}

interface QuestionPayload {
  readonly key_point_id: string;
  readonly question: string;
  readonly mode: string;
  readonly target_stage: string;
}

function printBreakpointDetail(value: unknown, io: CommandIo): void {
  if (!isRecord(value) || !isRecord(value.breakpoint)) {
    io.out(JSON.stringify(value, null, 2));
    return;
  }
  const breakpoint = value.breakpoint as unknown as BreakpointPayload;
  io.out(
    `${breakpoint.id}\t${breakpoint.title ?? ''}\t${breakpoint.current_stage}\t${breakpoint.status}`,
  );
  io.out(`next_check_at: ${breakpoint.next_check_at ?? '-'}`);
  const keyPoints = Array.isArray(value.key_points) ? value.key_points : [];
  io.out(`key_points: ${keyPoints.length}`);
  const questions = Array.isArray(value.questions) ? value.questions : [];
  io.out(`questions: ${questions.length}`);
  const evidence = Array.isArray(value.evidence) ? value.evidence : [];
  for (const item of evidence) {
    if (!isRecord(item)) continue;
    io.out(
      `evidence\t${String(item.id)}\t${String(item.stage)}\t${String(item.evidence_type)}\tpassed=${String(item.passed)}\tcontested=${String(item.contested)}`,
    );
  }
}

function printSummary(value: unknown, io: CommandIo): void {
  if (!isRecord(value)) {
    io.out(JSON.stringify(value, null, 2));
    return;
  }
  io.out(
    `goal ${String(value.goal_id)}: total=${String(value.total)} due=${String(value.due_now)}`,
  );
  if (isRecord(value.by_status)) {
    for (const [status, count] of Object.entries(value.by_status)) {
      io.out(`status\t${status}\t${String(count)}`);
    }
  }
  if (isRecord(value.by_stage)) {
    for (const [stage, count] of Object.entries(value.by_stage)) {
      io.out(`stage\t${stage}\t${String(count)}`);
    }
  }
}

async function readPayload(file: string, io: CommandIo): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as unknown;
  } catch (error) {
    io.err(`failed to read ${file}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function requireObject(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** Accept both a bare array and the `--json` wrapper from propose / gen-questions. */
function unwrapList(value: unknown, key: 'key_points' | 'questions'): unknown {
  if (Array.isArray(value)) return value;
  if (isRecord(value) && Array.isArray(value[key])) return value[key];
  return value;
}

function parseProfiles(args: readonly string[]): MasteryCommand | string {
  if (args.length === 0) return { action: 'profiles' };
  if (args.length === 1 && args[0] === '--json') return { action: 'profiles', json: true };
  return 'usage: marvis mastery profiles [--json]';
}

function parseClone(args: readonly string[]): MasteryCommand | string {
  const positional: string[] = [];
  let name: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--name') {
      name = args[index + 1];
      if (name === undefined || name.length === 0) return 'missing value for --name';
      index += 1;
      continue;
    }
    if (arg?.startsWith('--') === true) return `unknown option: ${arg}`;
    if (arg !== undefined) positional.push(arg);
  }
  if (positional.length !== 2) {
    return 'usage: marvis mastery clone <template_id> <new_id> [--name <name>] [--json]';
  }
  const [templateId, newId] = positional;
  if (templateId === undefined || newId === undefined) {
    return 'usage: marvis mastery clone <template_id> <new_id> [--name <name>] [--json]';
  }
  return {
    action: 'clone',
    templateId,
    newId,
    ...(name === undefined ? {} : { name }),
    ...(json ? { json: true } : {}),
  };
}

function parseCreate(args: readonly string[]): MasteryCommand | string {
  const positional: string[] = [];
  let profileId = 'technical';
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--profile') {
      const value = args[index + 1];
      if (value === undefined || value.length === 0) return 'missing value for --profile';
      profileId = value;
      index += 1;
      continue;
    }
    if (arg?.startsWith('--') === true) return `unknown option: ${arg}`;
    if (arg !== undefined) positional.push(arg);
  }
  const [goalId, title] = positional;
  if (positional.length !== 2 || goalId === undefined || title === undefined) {
    return 'usage: marvis mastery create <goal_id> <title> [--profile <id>] [--json]';
  }
  return {
    action: 'create',
    goalId,
    title,
    profileId,
    ...(json ? { json: true } : {}),
  };
}

function parseShow(args: readonly string[]): MasteryCommand | string {
  const first = args[0];
  if (args.length === 1 && first !== undefined && !first.startsWith('--')) {
    return { action: 'show', breakpointId: first };
  }
  if (args.length === 2 && first !== undefined && !first.startsWith('--') && args[1] === '--json') {
    return { action: 'show', breakpointId: first, json: true };
  }
  return 'usage: marvis mastery show <breakpoint_id> [--json]';
}

function parseFileCommand(
  action: 'keypoints' | 'questions' | 'attach' | 'check',
  args: readonly string[],
): MasteryCommand | string {
  const positional: string[] = [];
  let file: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--file') {
      file = args[index + 1];
      if (file === undefined || file.length === 0) return 'missing value for --file';
      index += 1;
      continue;
    }
    if (arg?.startsWith('--') === true) return `unknown option: ${arg}`;
    if (arg !== undefined) positional.push(arg);
  }
  if (positional.length !== 1 || file === undefined) {
    return `usage: marvis mastery ${action} <breakpoint_id> --file <path> [--json]`;
  }
  const breakpointId = positional[0];
  if (breakpointId === undefined) {
    return `usage: marvis mastery ${action} <breakpoint_id> --file <path> [--json]`;
  }
  return {
    action,
    breakpointId,
    file,
    ...(json ? { json: true } : {}),
  };
}

function parsePropose(args: readonly string[]): MasteryCommand | string {
  const positional: string[] = [];
  let file: string | undefined;
  let sourceRef: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--file') {
      file = args[index + 1];
      if (file === undefined || file.length === 0) return 'missing value for --file';
      index += 1;
      continue;
    }
    if (arg === '--source-ref') {
      sourceRef = args[index + 1];
      if (sourceRef === undefined || sourceRef.length === 0)
        return 'missing value for --source-ref';
      index += 1;
      continue;
    }
    if (arg?.startsWith('--') === true) return `unknown option: ${arg}`;
    if (arg !== undefined) positional.push(arg);
  }
  if (positional.length !== 1 || file === undefined || sourceRef === undefined) {
    return 'usage: marvis mastery propose <breakpoint_id> --file <path> --source-ref <ref> [--json]';
  }
  const breakpointId = positional[0];
  if (breakpointId === undefined) {
    return 'usage: marvis mastery propose <breakpoint_id> --file <path> --source-ref <ref> [--json]';
  }
  return {
    action: 'propose',
    breakpointId,
    file,
    sourceRef,
    ...(json ? { json: true } : {}),
  };
}

function parseGenQuestions(args: readonly string[]): MasteryCommand | string {
  const positional: string[] = [];
  let json = false;
  for (const arg of args) {
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg.startsWith('--')) return `unknown option: ${arg}`;
    positional.push(arg);
  }
  if (positional.length !== 1) {
    return 'usage: marvis mastery gen-questions <breakpoint_id> [--json]';
  }
  const breakpointId = positional[0];
  if (breakpointId === undefined) {
    return 'usage: marvis mastery gen-questions <breakpoint_id> [--json]';
  }
  return { action: 'gen-questions', breakpointId, ...(json ? { json: true } : {}) };
}

function parseDue(args: readonly string[]): MasteryCommand | string {
  let withinDays = 7;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--days') {
      const raw = args[index + 1];
      const parsed = Number(raw);
      if (raw === undefined || !Number.isSafeInteger(parsed) || parsed < 0) {
        return 'invalid value for --days';
      }
      withinDays = parsed;
      index += 1;
      continue;
    }
    return `unknown option: ${String(arg)}`;
  }
  return { action: 'due', withinDays, ...(json ? { json: true } : {}) };
}

function parseSummary(args: readonly string[]): MasteryCommand | string {
  const first = args[0];
  if (args.length === 1 && first !== undefined && !first.startsWith('--')) {
    return { action: 'summary', goalId: first };
  }
  if (args.length === 2 && first !== undefined && !first.startsWith('--') && args[1] === '--json') {
    return { action: 'summary', goalId: first, json: true };
  }
  return 'usage: marvis mastery summary <goal_id> [--json]';
}

function parseContest(args: readonly string[]): MasteryCommand | string {
  const positional: string[] = [];
  let reason: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--reason') {
      reason = args[index + 1];
      if (reason === undefined || reason.length === 0) return 'missing value for --reason';
      index += 1;
      continue;
    }
    if (arg?.startsWith('--') === true) return `unknown option: ${arg}`;
    if (arg !== undefined) positional.push(arg);
  }
  const evidenceId = positional[0];
  if (positional.length !== 1 || evidenceId === undefined || reason === undefined) {
    return 'usage: marvis mastery contest <evidence_id> --reason <text> [--json]';
  }
  return { action: 'contest', evidenceId, reason, ...(json ? { json: true } : {}) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function masteryUsage(): string {
  return `usage: marvis mastery <command> [options]

commands:
  profiles [--json]                    list profile templates and clones
  clone <template_id> <new_id>         clone a template into an editable profile
  create <goal_id> <title>             create a breakpoint (default profile: technical)
  show <breakpoint_id> [--json]        show a breakpoint with key points, questions, evidence
  keypoints <breakpoint_id> --file <path>  confirm key points from a JSON array
  questions <breakpoint_id> --file <path>  save a question sheet from a JSON array
  attach <breakpoint_id> --file <path>     attach evidence from a JSON object
  propose <breakpoint_id> --file <path> --source-ref <ref>
                                            propose key points from a source text
  gen-questions <breakpoint_id> [--json]   generate a closed-book question sheet
  check <breakpoint_id> --file <path>      judge answers and write closed-book evidence
  due [--days <n>] [--json]            list breakpoints due within n days (default 7)
  summary <goal_id> [--json]           aggregate a goal's breakpoints
  contest <evidence_id> --reason <text>    contest an evidence row

options:
  --profile <id>                       profile for create (technical|reading|interview|generic)
  --json                               print the raw RPC result

file formats:
  keypoints: [{"title","expected_points","importance","target_stage","source_ref"}]
             or {"key_points":[...]} (propose --json output)
  questions: [{"key_point_id","question","mode","target_stage","expected_points"}]
             or {"questions":[...]} (gen-questions --json output)
  attach:    {"evidence_type":"artifact|external|closed_book", ...}
  propose:   plain text source material
  check:     {"closed_book":true,"answers":[{"question_id","answer"}],"source_refs":["..."]}`;
}
