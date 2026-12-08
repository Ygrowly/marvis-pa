import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { type ChatClient, type ChatIo, type ChatOptions, parseChatArgs, runChat } from './chat.js';
import { type FetchLike, GatewayClient } from './client.js';
import { coachUsage, parseCoachArgs, runCoach } from './coach.js';
import {
  reportCliError,
  runCancel,
  runConfig,
  runHealth,
  runHistory,
  runLogin,
  runLogout,
  runSessions,
  type SessionsOptions,
} from './commands.js';
import {
  DEFAULT_GATEWAY_URL,
  loadConfig,
  resolveConfigPath,
  resolveEffectiveConfig,
} from './config.js';
import { dispatchUsage, parseDispatchArgs, runDispatch } from './dispatch.js';
import { evalUsage, parseEvalArgs, runEval } from './eval.js';
import { inboxUsage, parseInboxArgs, runInbox } from './inbox.js';
import { issueUsage, parseIssueArgs, runIssue } from './issue.js';
import { masteryUsage, parseMasteryArgs, runMastery } from './mastery.js';
import { memoryUsage, parseMemoryArgs, runMemory } from './memory.js';
import { formatReplaySummary, replaySession } from './replay.js';
import { parseReviewArgs, reviewUsage, runReview } from './review.js';
import { promptPassword } from './secret.js';

export interface RunDeps {
  readonly out?: (text: string) => void;
  readonly err?: (text: string) => void;
  readonly fetchImpl?: FetchLike;
  readonly env?: NodeJS.ProcessEnv;
  readonly readPassword?: (label?: string) => Promise<string>;
  readonly signal?: AbortSignal;
  readonly reconnectDelayMs?: number;
}

export interface GlobalOptions {
  readonly url?: string;
  readonly configPath?: string;
}

interface ParsedGlobal {
  readonly options: GlobalOptions;
  readonly args: string[];
  /** True when `--` ended option parsing; later `-h` / `--help` are literals. */
  readonly terminated: boolean;
}

export function extractGlobalOptions(argv: readonly string[]): ParsedGlobal | string {
  const args: string[] = [];
  let url: string | undefined;
  let configPath: string | undefined;
  let terminated = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) {
      continue;
    }
    if (arg === '--') {
      terminated = true;
      args.push(...argv.slice(index + 1));
      break;
    }
    if (arg === '--url' || arg.startsWith('--url=')) {
      const value = arg === '--url' ? argv[index + 1] : arg.slice('--url='.length);
      if (
        value === undefined ||
        value.length === 0 ||
        (arg === '--url' && value.startsWith('--'))
      ) {
        return 'missing value for --url';
      }
      url = value;
      if (arg === '--url') {
        index += 1;
      }
      continue;
    }
    if (arg === '--config' || arg.startsWith('--config=')) {
      const value = arg === '--config' ? argv[index + 1] : arg.slice('--config='.length);
      if (
        value === undefined ||
        value.length === 0 ||
        (arg === '--config' && value.startsWith('--'))
      ) {
        return 'missing value for --config';
      }
      configPath = value;
      if (arg === '--config') {
        index += 1;
      }
      continue;
    }
    args.push(arg);
  }

  return {
    options: {
      ...(url === undefined ? {} : { url }),
      ...(configPath === undefined ? {} : { configPath }),
    },
    args,
    terminated,
  };
}

export async function run(argv: string[], deps: RunDeps = {}): Promise<number> {
  const io = {
    out: deps.out ?? ((text: string) => console.log(text)),
    err: deps.err ?? ((text: string) => console.error(text)),
  };
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;

  try {
    return await dispatch(argv, deps, io, env, fetchImpl);
  } catch (error) {
    return reportCliError(error, io);
  }
}

async function dispatch(
  argv: string[],
  deps: RunDeps,
  io: { out(text: string): void; err(text: string): void },
  env: NodeJS.ProcessEnv,
  fetchImpl: FetchLike,
): Promise<number> {
  const parsed = extractGlobalOptions(argv);
  if (typeof parsed === 'string') {
    io.err(parsed);
    return 2;
  }
  const [command, ...rest] = parsed.args;

  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    io.out(usage());
    return 0;
  }

  if (!parsed.terminated && hasHelp(rest)) {
    io.out(commandUsage(command));
    return 0;
  }

  if (command === 'replay') {
    const file = rest[0];
    if (file === undefined || rest.length > 1) {
      io.err('usage: marvis replay <session.jsonl>');
      return 2;
    }
    const text = await readFile(file, 'utf8');
    io.out(formatReplaySummary(replaySession(text)));
    return 0;
  }

  const configPath = parsed.options.configPath ?? resolveConfigPath(env);
  const stored = await loadConfig(configPath);
  const effective = resolveEffectiveConfig(stored, configPath, {
    ...(parsed.options.url === undefined ? {} : { url: parsed.options.url }),
    env,
  });
  const client = new GatewayClient({
    baseUrl: effective.url,
    ...(effective.token === undefined ? {} : { token: effective.token }),
    fetchImpl,
  });

  switch (command) {
    case 'login': {
      if (rest.length > 0) {
        io.err('usage: marvis login');
        return 2;
      }
      const password = env.MARVIS_PASSWORD;
      return runLogin(
        {
          url: effective.url,
          configPath,
          readPassword: deps.readPassword ?? promptPassword,
          ...(password === undefined ? {} : { password }),
          fetchImpl,
        },
        io,
      );
    }
    case 'logout': {
      if (rest.length > 0) {
        io.err('usage: marvis logout');
        return 2;
      }
      return runLogout(configPath, io);
    }
    case 'config': {
      const json = parseJsonOnly(rest);
      if (json === null) {
        io.err('usage: marvis config [--json]');
        return 2;
      }
      return runConfig(effective, io, json);
    }
    case 'sessions': {
      const options = parseSessionsArgs(rest);
      if (typeof options === 'string') {
        io.err(options);
        return 2;
      }
      return runSessions(client, options, io);
    }
    case 'history': {
      const parsedHistory = parseHistoryArgs(rest);
      if (typeof parsedHistory === 'string') {
        io.err(parsedHistory);
        return 2;
      }
      return runHistory(client, parsedHistory.sessionId, parsedHistory, io);
    }
    case 'cancel': {
      if (rest.length !== 1 || rest[0] === undefined) {
        io.err('usage: marvis cancel <turn_id>');
        return 2;
      }
      return runCancel(client, rest[0], io);
    }
    case 'memory': {
      const command = parseMemoryArgs(rest);
      if (typeof command === 'string') {
        io.err(command);
        return 2;
      }
      return runMemory(client, command, io);
    }
    case 'mastery': {
      const command = parseMasteryArgs(rest);
      if (typeof command === 'string') {
        io.err(command);
        return 2;
      }
      return runMastery(client, command, io);
    }
    case 'coach': {
      const command = parseCoachArgs(rest);
      if (typeof command === 'string') {
        io.err(command);
        return 2;
      }
      return runCoach(client, command, io);
    }
    case 'eval': {
      const command = parseEvalArgs(rest);
      if (typeof command === 'string') {
        io.err(command);
        return 2;
      }
      return runEval(client, command, io);
    }
    case 'inbox': {
      const command = parseInboxArgs(rest);
      if (typeof command === 'string') {
        io.err(command);
        return 2;
      }
      return runInbox(client, command, io);
    }
    case 'dispatch': {
      const command = parseDispatchArgs(rest);
      if (typeof command === 'string') {
        io.err(command);
        return 2;
      }
      return runDispatch(client, command, io);
    }
    case 'review': {
      const command = parseReviewArgs(rest);
      if (typeof command === 'string') {
        io.err(command);
        return 2;
      }
      return runReview(client, command, io);
    }
    case 'issue': {
      const command = parseIssueArgs(rest);
      if (typeof command === 'string') {
        io.err(command);
        return 2;
      }
      return runIssue(client, command, io);
    }
    case 'health': {
      if (rest.length > 0) {
        io.err('usage: marvis health');
        return 2;
      }
      return runHealth(client, io);
    }
    case 'chat': {
      const options = parseChatArgs(rest);
      if (typeof options === 'string') {
        io.err(options);
        return 2;
      }
      return await chatWithInterrupt(client, options, deps, io);
    }
    default:
      io.err(`unknown command: ${command}`);
      io.err(usage());
      return 2;
  }
}

async function chatWithInterrupt(
  client: ChatClient,
  options: ChatOptions,
  deps: RunDeps,
  io: { out(text: string): void; err(text: string): void },
): Promise<number> {
  let controller: AbortController | undefined;
  let signal = deps.signal;
  if (signal === undefined) {
    controller = new AbortController();
    signal = controller.signal;
  }

  const onSigint = () => {
    if (controller === undefined) {
      return;
    }
    if (controller.signal.aborted) {
      process.exit(130);
    }
    controller.abort();
  };
  if (controller !== undefined) {
    process.on('SIGINT', onSigint);
  }

  const chatIo: ChatIo = {
    out: io.out,
    err: io.err,
    signal,
    ...(deps.reconnectDelayMs === undefined ? {} : { reconnectDelayMs: deps.reconnectDelayMs }),
  };

  try {
    return await runChat(client, options, chatIo);
  } finally {
    if (controller !== undefined) {
      process.removeListener('SIGINT', onSigint);
    }
  }
}

function parseSessionsArgs(args: readonly string[]): SessionsOptions | string {
  let status: 'active' | 'archived' | undefined;
  let limit: number | undefined;
  let json = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--status') {
      const value = args[index + 1];
      if (value !== 'active' && value !== 'archived') {
        return 'invalid value for --status: expected active or archived';
      }
      status = value;
      index += 1;
      continue;
    }
    if (arg === '--limit') {
      const value = Number(args[index + 1]);
      if (!Number.isSafeInteger(value) || value < 1 || value > 500) {
        return 'invalid value for --limit: expected an integer between 1 and 500';
      }
      limit = value;
      index += 1;
      continue;
    }
    return `unknown option: ${arg}`;
  }

  return {
    ...(status === undefined ? {} : { status }),
    ...(limit === undefined ? {} : { limit }),
    ...(json ? { json: true } : {}),
  };
}

function parseHistoryArgs(
  args: readonly string[],
): { readonly sessionId: string; readonly limit?: number; readonly json?: boolean } | string {
  let sessionId: string | undefined;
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
    if (arg?.startsWith('--') === true) {
      return `unknown option: ${arg}`;
    }
    if (sessionId !== undefined) {
      return 'unexpected extra argument';
    }
    sessionId = arg;
  }

  if (sessionId === undefined || sessionId.length === 0) {
    return 'usage: marvis history <session_id> [--limit <n>] [--json]';
  }
  return {
    sessionId,
    ...(limit === undefined ? {} : { limit }),
    ...(json ? { json: true } : {}),
  };
}

function parseJsonOnly(args: readonly string[]): boolean | null {
  if (args.length === 0) {
    return false;
  }
  if (args.length === 1 && args[0] === '--json') {
    return true;
  }
  return null;
}

function hasHelp(args: readonly string[]): boolean {
  return args.includes('--help') || args.includes('-h');
}

function commandUsage(command: string): string {
  switch (command) {
    case 'chat':
      return 'usage: marvis chat [--session <id>] [--client-msg-id <id>] [--extra-steps <n>] [--extra-minutes <n>] [--extra-tokens <n>] <text>';
    case 'sessions':
      return 'usage: marvis sessions [--status active|archived] [--limit <n>] [--json]';
    case 'history':
      return 'usage: marvis history <session_id> [--limit <n>] [--json]';
    case 'cancel':
      return 'usage: marvis cancel <turn_id>';
    case 'memory':
      return memoryUsage();
    case 'mastery':
      return masteryUsage();
    case 'coach':
      return coachUsage();
    case 'eval':
      return evalUsage();
    case 'inbox':
      return inboxUsage();
    case 'dispatch':
      return dispatchUsage();
    case 'review':
      return reviewUsage();
    case 'issue':
      return issueUsage();
    case 'login':
      return 'usage: marvis login';
    case 'logout':
      return 'usage: marvis logout';
    case 'config':
      return 'usage: marvis config [--json]';
    case 'health':
      return 'usage: marvis health';
    case 'replay':
      return 'usage: marvis replay <session.jsonl>';
    default:
      return usage();
  }
}

export function usage(): string {
  return `marvis — CLI for Marvis PA

usage:
  marvis [--url <url>] [--config <path>] <command> [options]

commands:
  login                      authenticate and save the CLI token
  logout                     remove the saved token
  config [--json]            show gateway URL and token status
  chat [options] <text>      send one turn and render its events
  sessions [options]         list sessions
  history <session_id>       show a session transcript
  cancel <turn_id>           request cancellation of a running turn
  memory <command>           inspect or review memories
  mastery <command>          manage breakpoints, evidence, and due checks
  coach <command>            manage goals, obstacles, and strategies
  eval <command>             run deterministic eval sets and A/B comparisons
  inbox [command]            read and answer proactive messages
  dispatch <command>         manage the task pool and daily dispatch plans
  review <command>           run the weekly review and mistake book
  issue <command>            diagnose recurring problems and track experiments
  health                     gateway health
  replay <session.jsonl>     summarize a dsh session log
  help                       show this help

chat options:
  --session <id>             continue an existing session
  --client-msg-id <id>       idempotency key (default: random)
  --extra-steps <n>          raise this turn's step budget
  --extra-minutes <n>        raise this turn's time budget
  --extra-tokens <n>         raise this turn's token budget

sessions options:
  --status active|archived
  --limit <n>                default 100, max 500
  --json

history options:
  --limit <n>                default 50, max 200
  --json

exit codes:
  0    ok
  1    error
  2    bad usage
  3    budget exceeded
  130  interrupted / cancelled

env:
  MARVIS_GATEWAY_URL         gateway base URL (default ${DEFAULT_GATEWAY_URL})
  MARVIS_CONFIG              config file (default ~/.config/marvis/config.json)
  MARVIS_PASSWORD            password for non-interactive login (never stored)`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
