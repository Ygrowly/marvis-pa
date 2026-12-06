import type { GatewayClient } from './client.js';
import type { CommandIo } from './commands.js';

export type EvalCommand =
  | { readonly action: 'sets'; readonly name?: string; readonly json?: boolean }
  | {
      readonly action: 'set';
      readonly name: string;
      readonly version?: number;
      readonly json?: boolean;
    }
  | {
      readonly action: 'run';
      readonly name: string;
      readonly version?: number;
      readonly agentVersion: string;
      readonly scenario?: string;
      readonly json?: boolean;
    }
  | { readonly action: 'runs'; readonly setId?: string; readonly json?: boolean }
  | {
      readonly action: 'ab';
      readonly name?: string;
      readonly version?: number;
      readonly agentVersion: string;
      readonly scenarioA?: string;
      readonly scenarioB?: string;
      readonly json?: boolean;
    }
  | { readonly action: 'seed'; readonly json?: boolean };

export function parseEvalArgs(args: readonly string[]): EvalCommand | string {
  const [subcommand, ...rest] = args;
  switch (subcommand) {
    case 'sets':
      return parseSets(rest);
    case 'set':
      return parseSet(rest);
    case 'run':
      return parseRun(rest);
    case 'runs':
      return parseRuns(rest);
    case 'ab':
      return parseAb(rest);
    case 'seed':
      return parseSeed(rest);
    default:
      return evalUsage();
  }
}

export async function runEval(
  client: GatewayClient,
  command: EvalCommand,
  io: CommandIo,
): Promise<number> {
  switch (command.action) {
    case 'sets': {
      const sets = await client.rpc<EvalSetSummaryPayload[]>('eval.set_list', {
        ...(command.name === undefined ? {} : { name: command.name }),
      });
      if (command.json) {
        io.out(JSON.stringify(sets, null, 2));
      } else {
        for (const set of sets) {
          io.out(`${set.id}\t${set.name}\tv${set.version}\t${set.case_count} cases`);
        }
      }
      return 0;
    }
    case 'set': {
      const set = await client.rpc<EvalSetDetailPayload>('eval.set_get', {
        name: command.name,
        ...(command.version === undefined ? {} : { version: command.version }),
      });
      if (command.json) {
        io.out(JSON.stringify(set, null, 2));
      } else {
        io.out(`${set.id}\t${set.name}\tv${set.version}\t${set.case_count} cases`);
        for (const item of set.cases) {
          io.out(
            `case\t${item.id}\t${item.severity ?? '-'}\t${(item.tags ?? []).join(',') || '-'}`,
          );
        }
      }
      return 0;
    }
    case 'run': {
      const run = await client.rpc<EvalRunPayload>('eval.run', {
        name: command.name,
        ...(command.version === undefined ? {} : { version: command.version }),
        agent_version: command.agentVersion,
        ...(command.scenario === undefined ? {} : { scenario: command.scenario }),
      });
      printRun(run, command.json, io);
      return run.pass_rate === 1 ? 0 : 1;
    }
    case 'runs': {
      const runs = await client.rpc<EvalRunPayload[]>('eval.run_list', {
        ...(command.setId === undefined ? {} : { set_id: command.setId }),
      });
      if (command.json) {
        io.out(JSON.stringify(runs, null, 2));
      } else {
        for (const run of runs) {
          io.out(
            `${run.id}\t${run.set_id}@v${run.set_version}\tpass=${percent(run.pass_rate)}\tscore=${run.score ?? '-'}\t${run.agent_version}`,
          );
        }
      }
      return 0;
    }
    case 'ab': {
      const result = await client.rpc<EvalAbPayload>('eval.ab', {
        ...(command.name === undefined ? {} : { name: command.name }),
        ...(command.version === undefined ? {} : { version: command.version }),
        agent_version: command.agentVersion,
        ...(command.scenarioA === undefined ? {} : { scenario_a: command.scenarioA }),
        ...(command.scenarioB === undefined ? {} : { scenario_b: command.scenarioB }),
      });
      if (command.json) {
        io.out(JSON.stringify(result, null, 2));
      } else {
        const comparison = result.comparison;
        io.out(
          `a\t${comparison.scenarioA}\tmean=${comparison.meanA.toFixed(3)}\tpass=${percent(result.run_a.pass_rate)}`,
        );
        io.out(
          `b\t${comparison.scenarioB}\tmean=${comparison.meanB.toFixed(3)}\tpass=${percent(result.run_b.pass_rate)}`,
        );
        io.out(
          `delta\t${comparison.delta.toFixed(3)}\twins a=${comparison.winsA} b=${comparison.winsB} tie=${comparison.ties}`,
        );
        for (const item of comparison.cases) {
          if (item.winner !== 'tie') {
            io.out(
              `case\t${item.caseId}\ta=${item.scoreA.toFixed(3)}\tb=${item.scoreB.toFixed(3)}\twinner=${item.winner}`,
            );
          }
        }
      }
      return 0;
    }
    case 'seed': {
      const result = await client.rpc<{ created: number }>('eval.seed', {});
      if (command.json) {
        io.out(JSON.stringify(result, null, 2));
      } else {
        io.out(`created\t${result.created}`);
      }
      return 0;
    }
  }
}

function parseSets(args: readonly string[]): EvalCommand | string {
  const flags = readFlags(args, ['--name']);
  if (typeof flags === 'string') return flags;
  if (flags.positional.length !== 0) return 'usage: marvis eval sets [--name <name>] [--json]';
  return {
    action: 'sets',
    ...(flags.values.get('--name') === undefined ? {} : { name: flags.values.get('--name') }),
    ...(flags.json ? { json: true } : {}),
  };
}

function parseSet(args: readonly string[]): EvalCommand | string {
  const flags = readFlags(args, ['--version']);
  if (typeof flags === 'string') return flags;
  const name = flags.positional[0];
  if (flags.positional.length !== 1 || name === undefined) {
    return 'usage: marvis eval set <name> [--version <n>] [--json]';
  }
  const version = readVersion(flags.values.get('--version'));
  if (version === undefined) return 'invalid value for --version';
  return {
    action: 'set',
    name,
    ...(version === null ? {} : { version }),
    ...(flags.json ? { json: true } : {}),
  };
}

function parseRun(args: readonly string[]): EvalCommand | string {
  const flags = readFlags(args, ['--version', '--agent-version', '--scenario']);
  if (typeof flags === 'string') return flags;
  const name = flags.positional[0];
  if (flags.positional.length !== 1 || name === undefined) {
    return 'usage: marvis eval run <name> [--version <n>] [--agent-version <v>] [--scenario <s>] [--json]';
  }
  const version = readVersion(flags.values.get('--version'));
  if (version === undefined) return 'invalid value for --version';
  return {
    action: 'run',
    name,
    ...(version === null ? {} : { version }),
    agentVersion: flags.values.get('--agent-version') ?? 'local',
    ...(flags.values.get('--scenario') === undefined
      ? {}
      : { scenario: flags.values.get('--scenario') }),
    ...(flags.json ? { json: true } : {}),
  };
}

function parseRuns(args: readonly string[]): EvalCommand | string {
  const flags = readFlags(args, ['--set']);
  if (typeof flags === 'string') return flags;
  if (flags.positional.length !== 0) return 'usage: marvis eval runs [--set <set_id>] [--json]';
  return {
    action: 'runs',
    ...(flags.values.get('--set') === undefined ? {} : { setId: flags.values.get('--set') }),
    ...(flags.json ? { json: true } : {}),
  };
}

function parseAb(args: readonly string[]): EvalCommand | string {
  const flags = readFlags(args, ['--version', '--agent-version', '--a', '--b']);
  if (typeof flags === 'string') return flags;
  if (flags.positional.length > 1) {
    return 'usage: marvis eval ab [name] [--version <n>] [--agent-version <v>] [--a <scenario>] [--b <scenario>] [--json]';
  }
  const version = readVersion(flags.values.get('--version'));
  if (version === undefined) return 'invalid value for --version';
  return {
    action: 'ab',
    ...(flags.positional[0] === undefined ? {} : { name: flags.positional[0] }),
    ...(version === null ? {} : { version }),
    agentVersion: flags.values.get('--agent-version') ?? 'local',
    ...(flags.values.get('--a') === undefined ? {} : { scenarioA: flags.values.get('--a') }),
    ...(flags.values.get('--b') === undefined ? {} : { scenarioB: flags.values.get('--b') }),
    ...(flags.json ? { json: true } : {}),
  };
}

function parseSeed(args: readonly string[]): EvalCommand | string {
  const flags = readFlags(args, []);
  if (typeof flags === 'string') return flags;
  if (flags.positional.length !== 0) return 'usage: marvis eval seed [--json]';
  return { action: 'seed', ...(flags.json ? { json: true } : {}) };
}

function printRun(run: EvalRunPayload, json: boolean | undefined, io: CommandIo): void {
  if (json) {
    io.out(JSON.stringify(run, null, 2));
    return;
  }
  io.out(
    `${run.id}\t${run.set_id}@v${run.set_version}\tpass=${percent(run.pass_rate)}\tscore=${run.score ?? '-'}`,
  );
  for (const result of run.results) {
    if (result.passed) continue;
    io.out(`FAIL\t${result.caseId}\t${result.rationale ?? ''}`);
  }
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/** `null` means "latest"; `undefined` means the flag value was invalid. */
function readVersion(value: string | undefined): number | null | undefined {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

interface ParsedFlags {
  readonly positional: string[];
  readonly values: Map<string, string>;
  readonly json: boolean;
}

function readFlags(args: readonly string[], allowedValueFlags: readonly string[]) {
  const positional: string[] = [];
  const values = new Map<string, string>();
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg.startsWith('--')) {
      if (!allowedValueFlags.includes(arg)) return `unknown option: ${arg}`;
      const value = args[index + 1];
      if (value === undefined || value.length === 0) return `missing value for ${arg}`;
      values.set(arg, value);
      index += 1;
      continue;
    }
    positional.push(arg);
  }
  return { positional, values, json } satisfies ParsedFlags;
}

interface EvalSetSummaryPayload {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly case_count: number;
  readonly created_at: string;
}

interface EvalCasePayload {
  readonly id: string;
  readonly severity?: string;
  readonly tags?: readonly string[];
}

interface EvalSetDetailPayload extends EvalSetSummaryPayload {
  readonly cases: readonly EvalCasePayload[];
  readonly rubric: unknown;
  readonly judge_config: unknown;
}

interface EvalResultPayload {
  readonly caseId: string;
  readonly passed: boolean;
  readonly score?: number;
  readonly rationale?: string;
  readonly metrics?: Readonly<Record<string, number>>;
}

interface EvalRunPayload {
  readonly id: string;
  readonly set_id: string;
  readonly set_version: number;
  readonly agent_version: string;
  readonly model: string;
  readonly prompt_versions: Record<string, string>;
  readonly results: readonly EvalResultPayload[];
  readonly pass_rate: number;
  readonly score: number | null;
  readonly latency_ms: number | null;
  readonly gate_status: string;
  readonly started_at: string;
  readonly finished_at: string | null;
}

interface EvalAbComparisonPayload {
  readonly scenarioA: string;
  readonly scenarioB: string;
  readonly meanA: number;
  readonly meanB: number;
  readonly delta: number;
  readonly winsA: number;
  readonly winsB: number;
  readonly ties: number;
  readonly cases: readonly {
    readonly caseId: string;
    readonly scoreA: number;
    readonly scoreB: number;
    readonly winner: 'a' | 'b' | 'tie';
  }[];
}

interface EvalAbPayload {
  readonly run_a: EvalRunPayload;
  readonly run_b: EvalRunPayload;
  readonly comparison: EvalAbComparisonPayload;
}

export function evalUsage(): string {
  return `usage: marvis eval <command> [options]

commands:
  sets [--name <name>] [--json]
  set <name> [--version <n>] [--json]
  run <name> [--version <n>] [--agent-version <v>] [--scenario <s>] [--json]
  runs [--set <set_id>] [--json]
  ab [name] [--version <n>] [--agent-version <v>] [--a <scenario>] [--b <scenario>] [--json]
  seed [--json]

notes:
  run --scenario only applies to memory_inject; it scores against the
  budget-independent ground truth (same as ab), not each case's expected ids.

options:
  --json   print the raw RPC result`;
}
