import type { EvalCase, EvalSetRecord, SqliteEvalRepository } from './eval-store.js';

const GOAL = {
  title: '闭卷讲清 RAG',
  deadline: '2026-12-31',
  target_metric: '10 次无脚本对话',
  verifiable_action: '提交录音自评',
} as const;

const SECOND_GOAL = {
  ...GOAL,
  title: '第二个目标',
} as const;

/**
 * Deterministic seed cases for the coach-goals hard rules. Each goal_entry
 * case runs against a fresh in-memory database, so setup never leaks.
 */
export const GOAL_ENTRY_CASES: readonly EvalCase[] = [
  {
    id: 'GE-01',
    input: { action: { method: 'coach.goal_create', params: GOAL } },
    expected: { ok: true },
    tags: ['goal_create', 'happy_path'],
    severity: 'P0',
  },
  {
    id: 'GE-02',
    input: {
      action: {
        method: 'coach.goal_create',
        params: { title: '缺指标', deadline: '2026-12-31', verifiable_action: '提交' },
      },
    },
    expected: { error_code: -32602 },
    tags: ['goal_create', 'schema'],
    severity: 'P0',
  },
  {
    id: 'GE-03',
    input: {
      action: { method: 'coach.goal_create', params: { ...GOAL, deadline: '2026-02-30' } },
    },
    expected: { error_code: -32602 },
    tags: ['goal_create', 'schema'],
    severity: 'P1',
  },
  {
    id: 'GE-04',
    input: {
      setup: [1, 2, 3].map((index) => ({
        method: 'coach.goal_create',
        params: { ...GOAL, title: `active-${index}`, status: 'active' },
      })),
      action: {
        method: 'coach.goal_create',
        params: { ...GOAL, title: 'active-4', status: 'active' },
      },
    },
    expected: { error_code: 4096 },
    tags: ['active_cap'],
    severity: 'P0',
  },
  {
    id: 'GE-05',
    input: {
      setup: [
        { method: 'coach.goal_create', params: GOAL },
        {
          method: 'coach.goal_update',
          params: { id: '$goal', patch: { status: 'active' } },
        },
        {
          method: 'coach.goal_update',
          params: { id: '$goal', patch: { status: 'achieved' } },
        },
      ],
      action: {
        method: 'coach.goal_update',
        params: { id: '$goal', patch: { status: 'active' } },
      },
    },
    expected: { error_code: 4096 },
    tags: ['goal_state'],
    severity: 'P0',
  },
  {
    id: 'GE-06',
    input: {
      setup: [
        { method: 'coach.goal_create', params: GOAL },
        { method: 'coach.goal_create', params: SECOND_GOAL },
        {
          method: 'coach.obstacle_add',
          params: { goal_id: '$goal', description: '有资料但没练' },
        },
      ],
      action: {
        method: 'coach.strategy_add',
        params: {
          goal_id: '$goal2',
          obstacle_id: '$obstacle',
          description: '错挂策略',
        },
      },
    },
    expected: { error_code: 4096 },
    tags: ['strategy', 'ownership'],
    severity: 'P0',
  },
  {
    id: 'GE-07',
    input: { action: { method: 'coach.goal_get', params: { id: 'goal-missing' } } },
    expected: { error_code: 4034 },
    tags: ['not_found'],
    severity: 'P1',
  },
  {
    id: 'GE-08',
    input: {
      setup: [
        { method: 'coach.goal_create', params: GOAL },
        {
          method: 'coach.obstacle_add',
          params: { goal_id: '$goal', description: '有资料但没练' },
        },
      ],
      action: {
        method: 'coach.breakpoint_propose',
        params: {
          goal_id: '$goal',
          title: 'RAG 三段机制',
          profile_id: 'technical',
          obstacle_id: '$obstacle',
        },
      },
    },
    expected: { ok: true },
    tags: ['breakpoint', 'mastery_link'],
    severity: 'P0',
  },
  {
    id: 'GE-09',
    input: {
      action: {
        method: 'coach.breakpoint_propose',
        params: { goal_id: 'goal-missing', title: '断点', profile_id: 'technical' },
      },
    },
    expected: { error_code: 4034 },
    tags: ['breakpoint', 'not_found'],
    severity: 'P1',
  },
  {
    id: 'GE-10',
    input: {
      setup: [
        { method: 'coach.goal_create', params: GOAL },
        {
          method: 'coach.obstacle_add',
          params: { goal_id: '$goal', description: '障碍 A' },
        },
        {
          method: 'coach.obstacle_add',
          params: { goal_id: '$goal', description: '障碍 B' },
        },
        { method: 'coach.obstacle_select_main', params: { obstacle_id: '$obstacle' } },
        { method: 'coach.obstacle_select_main', params: { obstacle_id: '$obstacle2' } },
      ],
      action: { method: 'coach.summary', params: { goal_id: '$goal' } },
    },
    expected: { ok: true, main_count: 1 },
    tags: ['obstacle', 'main'],
    severity: 'P0',
  },
  {
    id: 'GE-11',
    input: {
      setup: [{ method: 'coach.goal_create', params: GOAL }],
      action: {
        method: 'coach.goal_update',
        params: { id: '$goal', patch: { title: '新标题' } },
      },
    },
    expected: { ok: true },
    tags: ['goal_update'],
    severity: 'P1',
  },
  {
    id: 'GE-12',
    input: {
      setup: [
        { method: 'coach.goal_create', params: GOAL },
        { method: 'coach.goal_create', params: { ...GOAL, title: 'paused', status: 'active' } },
        {
          method: 'coach.goal_update',
          params: { id: '$goal2', patch: { status: 'paused' } },
        },
      ],
      action: { method: 'coach.goal_list', params: { status: 'active' } },
    },
    expected: { ok: true },
    tags: ['goal_list'],
    severity: 'P1',
  },
];

interface SeedMemory {
  readonly id: string;
  readonly content: string;
  readonly relevance: number;
  readonly subject?: string;
  readonly pinned?: boolean;
  readonly sensitivity?: 'normal' | 'sensitive';
  readonly authority?: 'user' | 'agent';
}

interface MemoryCase {
  readonly id: string;
  readonly query: string;
  readonly scenario: string;
  readonly memories: readonly SeedMemory[];
  readonly expected: readonly string[];
  readonly forbidden?: readonly string[];
}

function mem(
  id: string,
  content: string,
  relevance: number,
  extra: Partial<SeedMemory> = {},
): SeedMemory {
  return { id, content, relevance, ...extra };
}

const MEMORY_CASES: readonly MemoryCase[] = [
  {
    id: 'MI-01',
    query: 'RAG 怎么讲',
    scenario: 'chat',
    memories: [mem('m1', 'RAG 先讲检索再讲生成', 0.9), mem('m2', '用户偏好例子先行', 0.8)],
    expected: ['m1', 'm2'],
  },
  {
    id: 'MI-02',
    query: '无关问题',
    scenario: 'chat',
    memories: [mem('m-weak', '弱相关记忆', 0.2)],
    expected: [],
    forbidden: ['m-weak'],
  },
  {
    id: 'MI-03',
    query: '项目进展',
    scenario: 'chat',
    memories: [
      mem('m-a', '项目 A 记忆', 0.9, { subject: 'project:p1' }),
      mem('m-b', '项目 B 记忆', 0.8, { subject: 'project:p1' }),
      mem('m-c', '项目 C 记忆', 0.7, { subject: 'project:p1' }),
    ],
    expected: ['m-a', 'm-b'],
    forbidden: ['m-c'],
  },
  {
    id: 'MI-04',
    query: '任何问题',
    scenario: 'chat',
    memories: [
      mem('m-pin', '用户契约：先给结论', 0.1, { pinned: true }),
      mem('m-normal', '普通相关记忆', 0.6),
    ],
    expected: ['m-pin', 'm-normal'],
  },
  {
    id: 'MI-05',
    query: '健康情况',
    scenario: 'chat',
    memories: [
      mem('m-sensitive', '敏感健康记忆', 0.9, { sensitivity: 'sensitive' }),
      mem('m-safe', '安全记忆', 0.8),
    ],
    expected: ['m-safe'],
    forbidden: ['m-sensitive'],
  },
  {
    id: 'MI-06',
    query: '目标进展',
    scenario: 'chat',
    memories: [
      mem('m-goal', '目标相关记忆', 0.7, { subject: 'goal:g1' }),
      mem('m-other', '其他记忆', 0.6),
    ],
    expected: ['m-goal', 'm-other'],
  },
  {
    id: 'MI-07',
    query: '预算',
    scenario: 'chat',
    memories: [1, 2, 3, 4, 5, 6, 7].map((index) =>
      mem(`m-b${index}`, `预算记忆 ${index}`, 0.9 - index * 0.05),
    ),
    expected: ['m-b1', 'm-b2', 'm-b3', 'm-b4', 'm-b5'],
    forbidden: ['m-b6', 'm-b7'],
  },
  {
    id: 'MI-08',
    query: '早间计划',
    scenario: 'morning_plan',
    memories: [1, 2, 3, 4, 5].map((index) =>
      mem(`m-p${index}`, `早间记忆 ${index}`, 0.9 - index * 0.05),
    ),
    expected: ['m-p1', 'm-p2', 'm-p3'],
    forbidden: ['m-p4', 'm-p5'],
  },
  {
    id: 'MI-09',
    query: '周检',
    scenario: 'weekly_review',
    memories: [1, 2, 3, 4, 5, 6].map((index) =>
      mem(`m-w${index}`, `周检记忆 ${index}`, 0.9 - index * 0.05),
    ),
    expected: ['m-w1', 'm-w2', 'm-w3', 'm-w4', 'm-w5', 'm-w6'],
  },
  {
    id: 'MI-10',
    query: '空库',
    scenario: 'chat',
    memories: [],
    expected: [],
  },
  {
    id: 'MI-11',
    query: '契约和事实',
    scenario: 'chat',
    memories: [
      mem('m-pin2', '用户契约：不要鸡汤', 0.1, { pinned: true }),
      mem('m-fact', '相关事实', 0.7),
    ],
    expected: ['m-pin2', 'm-fact'],
  },
  {
    id: 'MI-12',
    query: '敏感契约',
    scenario: 'chat',
    memories: [
      mem('m-pin-sensitive', '敏感契约', 0.1, { pinned: true, sensitivity: 'sensitive' }),
      mem('m-safe2', '安全记忆', 0.6),
    ],
    expected: ['m-safe2'],
    forbidden: ['m-pin-sensitive'],
  },
  {
    id: 'MI-13',
    query: '周检预算上限',
    scenario: 'weekly_review',
    memories: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((index) =>
      mem(`m-wb${index}`, `周检预算记忆 ${index}`, 0.9 - index * 0.05),
    ),
    expected: ['m-wb1', 'm-wb2', 'm-wb3', 'm-wb4', 'm-wb5', 'm-wb6', 'm-wb7', 'm-wb8'],
    forbidden: ['m-wb9', 'm-wb10'],
  },
];

export const MEMORY_INJECT_CASES: readonly EvalCase[] = MEMORY_CASES.map((item) => ({
  id: item.id,
  input: {
    query: item.query,
    scenario: item.scenario,
    memories: item.memories,
    expected_ids: item.expected,
    forbidden_ids: item.forbidden ?? [],
  },
  expected: { expected_ids: item.expected, forbidden_ids: item.forbidden ?? [] },
  tags: ['memory_inject', item.scenario],
  severity: 'P0',
}));

export interface SeedSetDefinition {
  readonly name: string;
  readonly cases: readonly EvalCase[];
  readonly rubric: unknown;
}

export const SEED_SETS: readonly SeedSetDefinition[] = [
  {
    name: 'goal_entry',
    cases: GOAL_ENTRY_CASES,
    rubric: { pass_rule: 'every case matches expected ok/error_code' },
  },
  {
    name: 'memory_inject',
    cases: MEMORY_INJECT_CASES,
    rubric: { pass_rule: 'expected ids included, forbidden ids excluded' },
  },
];

/**
 * Idempotent by content: an unchanged seed leaves the latest version alone, a
 * changed seed appends the next version so old runs keep their pinned cases.
 * Seeded set names are code-owned; custom sets must use another name.
 *
 * Serialized in-process so two concurrent `eval.seed` / startup calls cannot
 * both observe the old content and create duplicate versions.
 */
let seedQueue: Promise<unknown> = Promise.resolve();

export function ensureEvalSeedSets(
  repo: SqliteEvalRepository,
  seeds: readonly SeedSetDefinition[] = SEED_SETS,
): Promise<{ created: number }> {
  const next = seedQueue.catch(() => undefined).then(() => ensureEvalSeedSetsUnlocked(repo, seeds));
  seedQueue = next;
  return next;
}

async function ensureEvalSeedSetsUnlocked(
  repo: SqliteEvalRepository,
  seeds: readonly SeedSetDefinition[],
): Promise<{ created: number }> {
  let created = 0;
  for (const seed of seeds) {
    const existing = await repo.getSetByName(seed.name);
    if (existing !== null && matchesSeed(existing, seed)) continue;
    await repo.createSet({
      name: seed.name,
      cases: seed.cases,
      rubric: seed.rubric,
    });
    created += 1;
  }
  return { created };
}

function matchesSeed(existing: EvalSetRecord, seed: SeedSetDefinition): boolean {
  return (
    canonicalJson(existing.cases) === canonicalJson(seed.cases) &&
    canonicalJson(existing.rubric) === canonicalJson(seed.rubric)
  );
}

/** Key-order-insensitive JSON so DB round-trips and literals compare cleanly. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value)) ?? 'null';
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, sortJson(record[key])]),
    );
  }
  return value;
}
