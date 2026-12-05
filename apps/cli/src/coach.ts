import type { GatewayClient } from './client.js';
import type { CommandIo } from './commands.js';

export type CoachCommand =
  | {
      readonly action: 'goal-create';
      readonly title: string;
      readonly deadline: string;
      readonly targetMetric: string;
      readonly verifiableAction: string;
      readonly identity?: string;
      readonly antiVision?: string;
      readonly status?: 'draft' | 'active';
      readonly json?: boolean;
    }
  | {
      readonly action: 'goal-update';
      readonly goalId: string;
      readonly patch: Record<string, unknown>;
      readonly json?: boolean;
    }
  | {
      readonly action: 'goals';
      readonly status?: string;
      readonly json?: boolean;
    }
  | { readonly action: 'goal'; readonly goalId: string; readonly json?: boolean }
  | {
      readonly action: 'obstacle-add';
      readonly goalId: string;
      readonly description: string;
      readonly json?: boolean;
    }
  | {
      readonly action: 'obstacle-main';
      readonly obstacleId: string;
      readonly weekStart?: string;
      readonly json?: boolean;
    }
  | {
      readonly action: 'strategy-add';
      readonly goalId: string;
      readonly obstacleId: string;
      readonly description: string;
      readonly dose?: string;
      readonly startDate?: string;
      readonly reviewDate?: string;
      readonly json?: boolean;
    }
  | {
      readonly action: 'breakpoint-propose';
      readonly goalId: string;
      readonly title: string;
      readonly profileId: string;
      readonly obstacleId?: string;
      readonly json?: boolean;
    }
  | { readonly action: 'summary'; readonly goalId: string; readonly json?: boolean };

export function parseCoachArgs(args: readonly string[]): CoachCommand | string {
  const [subcommand, ...rest] = args;
  switch (subcommand) {
    case 'goal-create':
      return parseGoalCreate(rest);
    case 'goal-update':
      return parseGoalUpdate(rest);
    case 'goals':
      return parseGoals(rest);
    case 'goal':
      return parseGoal(rest);
    case 'obstacle-add':
      return parseObstacleAdd(rest);
    case 'obstacle-main':
      return parseObstacleMain(rest);
    case 'strategy-add':
      return parseStrategyAdd(rest);
    case 'breakpoint-propose':
      return parseBreakpointPropose(rest);
    case 'summary':
      return parseSummary(rest);
    default:
      return coachUsage();
  }
}

export async function runCoach(
  client: GatewayClient,
  command: CoachCommand,
  io: CommandIo,
): Promise<number> {
  switch (command.action) {
    case 'goal-create': {
      const goal = await client.rpc<GoalPayload>('coach.goal_create', {
        title: command.title,
        deadline: command.deadline,
        target_metric: command.targetMetric,
        verifiable_action: command.verifiableAction,
        ...(command.identity === undefined ? {} : { identity: command.identity }),
        ...(command.antiVision === undefined ? {} : { anti_vision: command.antiVision }),
        ...(command.status === undefined ? {} : { status: command.status }),
      });
      printGoal(goal, command.json, io);
      return 0;
    }
    case 'goal-update': {
      const goal = await client.rpc<GoalPayload>('coach.goal_update', {
        id: command.goalId,
        patch: command.patch,
      });
      printGoal(goal, command.json, io);
      return 0;
    }
    case 'goals': {
      const goals = await client.rpc<GoalPayload[]>('coach.goal_list', {
        ...(command.status === undefined ? {} : { status: command.status }),
      });
      if (command.json) {
        io.out(JSON.stringify(goals, null, 2));
      } else {
        for (const goal of goals) {
          io.out(`${goal.id}\t${goal.status}\t${goal.deadline}\t${goal.title}`);
        }
      }
      return 0;
    }
    case 'goal': {
      const detail = await client.rpc<GoalDetailPayload>('coach.goal_get', {
        id: command.goalId,
      });
      printGoalDetail(detail, command.json, io);
      return 0;
    }
    case 'obstacle-add': {
      const obstacle = await client.rpc<ObstaclePayload>('coach.obstacle_add', {
        goal_id: command.goalId,
        description: command.description,
      });
      printObstacle(obstacle, command.json, io);
      return 0;
    }
    case 'obstacle-main': {
      const obstacle = await client.rpc<ObstaclePayload>('coach.obstacle_select_main', {
        obstacle_id: command.obstacleId,
        ...(command.weekStart === undefined ? {} : { week_start: command.weekStart }),
      });
      printObstacle(obstacle, command.json, io);
      return 0;
    }
    case 'strategy-add': {
      const strategy = await client.rpc<StrategyPayload>('coach.strategy_add', {
        goal_id: command.goalId,
        obstacle_id: command.obstacleId,
        description: command.description,
        ...(command.dose === undefined ? {} : { dose: command.dose }),
        ...(command.startDate === undefined ? {} : { start_date: command.startDate }),
        ...(command.reviewDate === undefined ? {} : { review_date: command.reviewDate }),
      });
      printStrategy(strategy, command.json, io);
      return 0;
    }
    case 'breakpoint-propose': {
      const result = await client.rpc<{
        breakpoint: BreakpointPayload;
        obstacle_id: string | null;
      }>('coach.breakpoint_propose', {
        goal_id: command.goalId,
        title: command.title,
        profile_id: command.profileId,
        ...(command.obstacleId === undefined ? {} : { obstacle_id: command.obstacleId }),
      });
      if (command.json) {
        io.out(JSON.stringify(result, null, 2));
      } else {
        io.out(
          `${result.breakpoint.id}\t${result.breakpoint.current_stage}\t${result.breakpoint.status}`,
        );
      }
      return 0;
    }
    case 'summary': {
      const summary = await client.rpc<GoalSummaryPayload>('coach.summary', {
        goal_id: command.goalId,
      });
      if (command.json) {
        io.out(JSON.stringify(summary, null, 2));
      } else {
        io.out(
          `goal ${summary.goal.id}: ${summary.goal.status} ${summary.goal.title} (${summary.goal.deadline})`,
        );
        io.out(`obstacles\t${summary.obstacles.length}`);
        io.out(`strategies\t${summary.strategies.length}`);
        io.out(`breakpoints\t${summary.mastery?.total ?? 0}`);
      }
      return 0;
    }
  }
}

function parseGoalCreate(args: readonly string[]): CoachCommand | string {
  const flags = readFlags(args, [
    '--title',
    '--deadline',
    '--metric',
    '--action',
    '--identity',
    '--anti-vision',
    '--status',
  ]);
  if (typeof flags === 'string') return flags;
  const title = flags.values.get('--title');
  const deadline = flags.values.get('--deadline');
  const targetMetric = flags.values.get('--metric');
  const verifiableAction = flags.values.get('--action');
  if (
    title === undefined ||
    deadline === undefined ||
    targetMetric === undefined ||
    verifiableAction === undefined
  ) {
    return 'usage: marvis coach goal-create --title <t> --deadline <YYYY-MM-DD> --metric <m> --action <a> [--identity <text>] [--anti-vision <text>] [--status draft|active] [--json]';
  }
  const status = flags.values.get('--status');
  if (status !== undefined && status !== 'draft' && status !== 'active') {
    return 'invalid value for --status';
  }
  return {
    action: 'goal-create',
    title,
    deadline,
    targetMetric,
    verifiableAction,
    ...(flags.values.get('--identity') === undefined
      ? {}
      : { identity: flags.values.get('--identity') }),
    ...(flags.values.get('--anti-vision') === undefined
      ? {}
      : { antiVision: flags.values.get('--anti-vision') }),
    ...(status === undefined ? {} : { status }),
    ...(flags.json ? { json: true } : {}),
  };
}

function parseGoalUpdate(args: readonly string[]): CoachCommand | string {
  const positional: string[] = [];
  const patch: Record<string, unknown> = {};
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--title' || arg === '--deadline' || arg === '--metric' || arg === '--action') {
      const value = args[index + 1];
      if (value === undefined || value.length === 0) return `missing value for ${arg}`;
      patch[flagPatchKey(arg)] = value;
      index += 1;
      continue;
    }
    if (arg === '--identity' || arg === '--anti-vision') {
      const value = args[index + 1];
      if (value === undefined || value.length === 0) return `missing value for ${arg}`;
      patch[arg === '--identity' ? 'identity' : 'anti_vision'] = value;
      index += 1;
      continue;
    }
    if (arg === '--status') {
      const value = args[index + 1];
      if (value === undefined || value.length === 0) return 'missing value for --status';
      patch.status = value;
      index += 1;
      continue;
    }
    if (arg?.startsWith('--') === true) return `unknown option: ${arg}`;
    if (arg !== undefined) positional.push(arg);
  }
  const goalId = positional[0];
  if (positional.length !== 1 || goalId === undefined) {
    return 'usage: marvis coach goal-update <goal_id> [--title|--deadline|--metric|--action|--identity|--anti-vision|--status <value>] [--json]';
  }
  if (Object.keys(patch).length === 0) return 'goal-update requires at least one field';
  return { action: 'goal-update', goalId, patch, ...(json ? { json: true } : {}) };
}

function parseGoals(args: readonly string[]): CoachCommand | string {
  const flags = readFlags(args, ['--status']);
  if (typeof flags === 'string') return flags;
  if (flags.positional.length !== 0)
    return 'usage: marvis coach goals [--status <status>] [--json]';
  return {
    action: 'goals',
    ...(flags.values.get('--status') === undefined ? {} : { status: flags.values.get('--status') }),
    ...(flags.json ? { json: true } : {}),
  };
}

function parseGoal(args: readonly string[]): CoachCommand | string {
  const flags = readFlags(args, []);
  if (typeof flags === 'string') return flags;
  const goalId = flags.positional[0];
  if (flags.positional.length !== 1 || goalId === undefined) {
    return 'usage: marvis coach goal <goal_id> [--json]';
  }
  return { action: 'goal', goalId, ...(flags.json ? { json: true } : {}) };
}

function parseObstacleAdd(args: readonly string[]): CoachCommand | string {
  const flags = readFlags(args, []);
  if (typeof flags === 'string') return flags;
  const [goalId, description] = flags.positional;
  if (flags.positional.length !== 2 || goalId === undefined || description === undefined) {
    return 'usage: marvis coach obstacle-add <goal_id> <description> [--json]';
  }
  return { action: 'obstacle-add', goalId, description, ...(flags.json ? { json: true } : {}) };
}

function parseObstacleMain(args: readonly string[]): CoachCommand | string {
  const flags = readFlags(args, ['--week-start']);
  if (typeof flags === 'string') return flags;
  const obstacleId = flags.positional[0];
  if (flags.positional.length !== 1 || obstacleId === undefined) {
    return 'usage: marvis coach obstacle-main <obstacle_id> [--week-start <YYYY-MM-DD>] [--json]';
  }
  return {
    action: 'obstacle-main',
    obstacleId,
    ...(flags.values.get('--week-start') === undefined
      ? {}
      : { weekStart: flags.values.get('--week-start') }),
    ...(flags.json ? { json: true } : {}),
  };
}

function parseStrategyAdd(args: readonly string[]): CoachCommand | string {
  const flags = readFlags(args, ['--dose', '--start', '--review']);
  if (typeof flags === 'string') return flags;
  const [goalId, obstacleId, description] = flags.positional;
  if (
    flags.positional.length !== 3 ||
    goalId === undefined ||
    obstacleId === undefined ||
    description === undefined
  ) {
    return 'usage: marvis coach strategy-add <goal_id> <obstacle_id> <description> [--dose <text>] [--start <YYYY-MM-DD>] [--review <YYYY-MM-DD>] [--json]';
  }
  return {
    action: 'strategy-add',
    goalId,
    obstacleId,
    description,
    ...(flags.values.get('--dose') === undefined ? {} : { dose: flags.values.get('--dose') }),
    ...(flags.values.get('--start') === undefined
      ? {}
      : { startDate: flags.values.get('--start') }),
    ...(flags.values.get('--review') === undefined
      ? {}
      : { reviewDate: flags.values.get('--review') }),
    ...(flags.json ? { json: true } : {}),
  };
}

function parseBreakpointPropose(args: readonly string[]): CoachCommand | string {
  const flags = readFlags(args, ['--profile', '--obstacle']);
  if (typeof flags === 'string') return flags;
  const [goalId, title] = flags.positional;
  const profileId = flags.values.get('--profile');
  if (
    flags.positional.length !== 2 ||
    goalId === undefined ||
    title === undefined ||
    profileId === undefined
  ) {
    return 'usage: marvis coach breakpoint-propose <goal_id> <title> --profile <id> [--obstacle <id>] [--json]';
  }
  return {
    action: 'breakpoint-propose',
    goalId,
    title,
    profileId,
    ...(flags.values.get('--obstacle') === undefined
      ? {}
      : { obstacleId: flags.values.get('--obstacle') }),
    ...(flags.json ? { json: true } : {}),
  };
}

function parseSummary(args: readonly string[]): CoachCommand | string {
  const flags = readFlags(args, []);
  if (typeof flags === 'string') return flags;
  const goalId = flags.positional[0];
  if (flags.positional.length !== 1 || goalId === undefined) {
    return 'usage: marvis coach summary <goal_id> [--json]';
  }
  return { action: 'summary', goalId, ...(flags.json ? { json: true } : {}) };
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

function flagPatchKey(flag: string): string {
  switch (flag) {
    case '--title':
      return 'title';
    case '--deadline':
      return 'deadline';
    case '--metric':
      return 'target_metric';
    case '--action':
      return 'verifiable_action';
    default:
      return flag.slice(2);
  }
}

function printGoal(goal: GoalPayload, json: boolean | undefined, io: CommandIo): void {
  if (json) {
    io.out(JSON.stringify(goal, null, 2));
  } else {
    io.out(`${goal.id}\t${goal.status}\t${goal.deadline}\t${goal.title}`);
  }
}

function printGoalDetail(
  detail: GoalDetailPayload,
  json: boolean | undefined,
  io: CommandIo,
): void {
  if (json) {
    io.out(JSON.stringify(detail, null, 2));
    return;
  }
  printGoal(detail.goal, false, io);
  for (const obstacle of detail.obstacles) {
    io.out(
      `obstacle\t${obstacle.id}\t${obstacle.status}\tmain=${String(obstacle.is_main)}\t${obstacle.description}`,
    );
  }
  for (const strategy of detail.strategies) {
    io.out(`strategy\t${strategy.id}\t${strategy.status}\t${strategy.description}`);
  }
}

function printObstacle(obstacle: ObstaclePayload, json: boolean | undefined, io: CommandIo): void {
  if (json) {
    io.out(JSON.stringify(obstacle, null, 2));
  } else {
    io.out(`${obstacle.id}\t${obstacle.status}\tmain=${String(obstacle.is_main)}`);
  }
}

function printStrategy(strategy: StrategyPayload, json: boolean | undefined, io: CommandIo): void {
  if (json) {
    io.out(JSON.stringify(strategy, null, 2));
  } else {
    io.out(`${strategy.id}\t${strategy.status}\t${strategy.description}`);
  }
}

interface GoalPayload {
  readonly id: string;
  readonly title: string;
  readonly deadline: string;
  readonly status: string;
}

interface ObstaclePayload {
  readonly id: string;
  readonly status: string;
  readonly is_main: boolean;
  readonly description: string;
}

interface StrategyPayload {
  readonly id: string;
  readonly status: string;
  readonly description: string;
}

interface BreakpointPayload {
  readonly id: string;
  readonly current_stage: string;
  readonly status: string;
}

interface GoalDetailPayload {
  readonly goal: GoalPayload;
  readonly obstacles: ObstaclePayload[];
  readonly strategies: StrategyPayload[];
}

interface GoalSummaryPayload {
  readonly goal: GoalPayload;
  readonly obstacles: ObstaclePayload[];
  readonly strategies: StrategyPayload[];
  readonly mastery: { readonly total: number } | null;
}

export function coachUsage(): string {
  return `usage: marvis coach <command> [options]

commands:
  goal-create --title <t> --deadline <YYYY-MM-DD> --metric <m> --action <a>
              [--identity <text>] [--anti-vision <text>] [--status draft|active] [--json]
  goal-update <goal_id> [--title|--deadline|--metric|--action|--identity|--anti-vision|--status <value>] [--json]
  goals [--status <status>] [--json]
  goal <goal_id> [--json]
  obstacle-add <goal_id> <description> [--json]
  obstacle-main <obstacle_id> [--week-start <YYYY-MM-DD>] [--json]
  strategy-add <goal_id> <obstacle_id> <description>
               [--dose <text>] [--start <YYYY-MM-DD>] [--review <YYYY-MM-DD>] [--json]
  breakpoint-propose <goal_id> <title> --profile <id> [--obstacle <id>] [--json]
  summary <goal_id> [--json]

options:
  --json   print the raw RPC result`;
}
