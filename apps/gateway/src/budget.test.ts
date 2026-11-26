import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, HARD_CAPS } from '../../../plugins/budget-guard/src/policy.js';
import {
  BUDGET_HARD_CAPS,
  BudgetExtraError,
  BudgetLedger,
  billedTokens,
  budgetStop,
  buildBudgetDirective,
  DEFAULT_BUDGET_LIMITS,
  nextMidnight,
  resolveLimits,
  scanDailyUsage,
} from './budget.js';

const DAY = new Date(2026, 10, 26, 12, 0, 0, 0).getTime();
const DAY_MS = 24 * 60 * 60 * 1000;

type TestEvent = Record<string, unknown> & { type: string };

describe('gateway budget ledger', () => {
  let root: string;
  let dshHome: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'marvis-budget-'));
    dshHome = path.join(root, 'dsh');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeSession(
    workspace: string,
    sessionId: string,
    events: readonly TestEvent[],
    extraLines: readonly string[] = [],
  ): string {
    const dir = path.join(dshHome, 'sessions', workspace, sessionId);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'session.v4.jsonl');
    const header = {
      type: 'session',
      version: 4,
      id: sessionId,
      createdAt: DAY,
      cwd: 'E:\\code\\my\\marvis-pa',
      isSeeded: false,
      delegationDepth: 0,
    };
    const lines = [
      JSON.stringify(header),
      ...events.map((event) => JSON.stringify(event)),
      ...extraLines,
    ];
    writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    return file;
  }

  function message(seq: number, time: number, usage?: Record<string, number>): TestEvent {
    return {
      type: 'assistant/message',
      seq,
      time,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [] },
        stream: [],
        ...(usage === undefined ? {} : { usage }),
      },
    };
  }

  function attempt(
    seq: number,
    time: number,
    usages: readonly Record<string, number>[],
  ): TestEvent {
    return {
      type: 'assistant/attempt',
      seq,
      time,
      data: {
        turn: 1,
        step: 1,
        stream: usages.map((usage) => ({ type: 'chunk', time, chunk: { type: 'usage', usage } })),
      },
    };
  }

  it('counts message, attempt, and compaction usage once per billing event', () => {
    writeSession(
      'ws',
      's1',
      [
        message(1, DAY, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5 }),
        attempt(2, DAY, [
          { inputTokens: 50, outputTokens: 10 },
          { inputTokens: 70, outputTokens: 30 },
        ]),
        {
          type: 'compaction/summary',
          seq: 3,
          time: DAY,
          data: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
        },
        message(4, DAY),
        attempt(5, DAY, []),
        message(6, DAY - DAY_MS, { inputTokens: 999, outputTokens: 999 }),
        message(7, DAY, { inputTokens: 1 }),
      ],
      ['{not json}'],
    );

    const usage = scanDailyUsage(path.join(dshHome, 'sessions'), DAY);

    // 125 + last attempt chunk 100 + compaction 15.
    expect(usage.tokens).toBe(240);
    // Events 4, 5, and 7 carry no usable usage.
    expect(usage.usageMissing).toBe(3);
    expect(usage.invalidLines).toBe(1);
    expect(usage.unreadableFiles).toBe(0);
    expect(usage.countedKeys).toEqual(new Set(['s1:1', 's1:2', 's1:3']));
  });

  it('returns zero usage when the sessions directory does not exist', () => {
    const usage = scanDailyUsage(path.join(dshHome, 'sessions'), DAY);
    expect(usage.tokens).toBe(0);
    expect(usage.usageMissing).toBe(0);
  });

  it('writes the directive from the scanned day usage and clears it afterwards', () => {
    writeSession('ws', 's1', [message(1, DAY, { inputTokens: 100, outputTokens: 20 })]);
    const ledger = new BudgetLedger({ dshHome, now: () => DAY });

    const { directive, usage } = ledger.prepare('sess-a');

    expect(usage.tokens).toBe(120);
    expect(directive).toMatchObject({
      version: 1,
      sessionId: 'sess-a',
      issuedAt: DAY,
      expiresAt: DAY + DEFAULT_BUDGET_LIMITS.maxTurnMs + 60_000,
      maxSteps: DEFAULT_BUDGET_LIMITS.maxSteps,
      maxTurnMs: DEFAULT_BUDGET_LIMITS.maxTurnMs,
      dailyUsedTokens: 120,
      dailyLimitTokens: DEFAULT_BUDGET_LIMITS.dailyLimitTokens,
      dailyResetAt: nextMidnight(DAY),
    });

    const file = path.join(dshHome, 'budget', 'directives', 'sess-a.json');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(directive);
    ledger.clear('sess-a');
    expect(existsSync(file)).toBe(false);
  });

  it('adds unflushed result events and drops the overlay once the log has them', () => {
    const ledger = new BudgetLedger({ dshHome, now: () => DAY });
    const event = message(1, DAY, { inputTokens: 100, outputTokens: 20 });

    ledger.record('s1', [event]);
    expect(ledger.prepare('sess-a').directive.dailyUsedTokens).toBe(120);

    writeSession('ws', 's1', [event]);
    expect(ledger.prepare('sess-a').directive.dailyUsedTokens).toBe(120);
  });

  it('drops yesterday pending usage when the day rolls over', () => {
    let now = DAY;
    const ledger = new BudgetLedger({ dshHome, now: () => now });
    ledger.record('s1', [message(1, DAY, { inputTokens: 100, outputTokens: 20 })]);

    now = nextMidnight(DAY) + 1_000;

    expect(ledger.prepare('sess-a').directive.dailyUsedTokens).toBe(0);
  });

  it('returns the tokens added to the overlay and ignores duplicates', () => {
    const ledger = new BudgetLedger({ dshHome, now: () => DAY });
    const event = message(1, DAY, { inputTokens: 100, outputTokens: 20 });

    expect(ledger.record('s1', [event])).toBe(120);
    expect(ledger.record('s1', [event])).toBe(0);
  });

  it('warns once per local day at 80 percent of the daily token budget', () => {
    let now = DAY;
    const ledger = new BudgetLedger({ dshHome, now: () => now });
    writeSession('ws', 's1', [message(1, DAY, { inputTokens: 240_000, outputTokens: 0 })]);

    expect(ledger.prepare('sess-a').warning).toMatchObject({
      budget: 'tokens',
      used: 240_000,
      limit: 300_000,
      ratio: 0.8,
      resetsAt: nextMidnight(DAY),
    });
    expect(ledger.prepare('sess-a').warning).toBeNull();

    now = nextMidnight(DAY) + 1_000;
    writeSession('ws', 's2', [message(1, now, { inputTokens: 240_000, outputTokens: 0 })]);
    expect(ledger.prepare('sess-a').warning).toMatchObject({ budget: 'tokens' });
  });

  it('does not warn below 80 percent', () => {
    writeSession('ws', 's1', [message(1, DAY, { inputTokens: 239_999, outputTokens: 0 })]);
    const ledger = new BudgetLedger({ dshHome, now: () => DAY });
    expect(ledger.prepare('sess-a').warning).toBeNull();
  });

  it('applies extra budget on top of the base limits', () => {
    const ledger = new BudgetLedger({ dshHome, now: () => DAY });
    const { directive } = ledger.prepare('sess-a', { steps: 4, minutes: 5, tokens: 100_000 });

    expect(directive.maxSteps).toBe(12);
    expect(directive.maxTurnMs).toBe(DEFAULT_BUDGET_LIMITS.maxTurnMs + 5 * 60_000);
    expect(directive.dailyLimitTokens).toBe(400_000);
  });

  it('rejects extra budget above the hard cap without clamping', () => {
    const ledger = new BudgetLedger({ dshHome, now: () => DAY });
    expect(() => ledger.prepare('sess-a', { steps: 25 })).toThrow(BudgetExtraError);
    expect(existsSync(path.join(dshHome, 'budget', 'directives', 'sess-a.json'))).toBe(false);
  });

  it('validates extra budget values and accepts an empty object', () => {
    expect(resolveLimits(undefined)).toEqual(DEFAULT_BUDGET_LIMITS);
    expect(resolveLimits({})).toEqual(DEFAULT_BUDGET_LIMITS);
    expect(resolveLimits({ steps: 4 }).maxSteps).toBe(12);
    expect(() => resolveLimits({ minutes: 0 })).toThrow('positive integer');
    expect(() => resolveLimits({ tokens: 1.5 })).toThrow('positive integer');
    expect(() => resolveLimits({ minutes: 1_000 })).toThrow('hard cap');
  });

  it('extracts only budget hook aborts as budget stops', () => {
    const turnEnd = (reason: unknown) => [{ type: 'turn/end', data: { turn: 1, reason } }];

    expect(
      budgetStop(turnEnd({ kind: 'aborted', reason: { kind: 'hook', reason: 'budget:tokens' } })),
    ).toEqual({ budget: 'tokens', reason: 'budget:tokens' });
    expect(
      budgetStop(turnEnd({ kind: 'aborted', reason: { kind: 'hook', reason: 'other' } })),
    ).toBeNull();
    expect(budgetStop(turnEnd({ kind: 'blocked' }))).toBeNull();
    expect(budgetStop([])).toBeNull();
    expect(
      budgetStop([
        ...turnEnd({ kind: 'aborted', reason: { kind: 'hook', reason: 'budget:steps' } }),
        ...turnEnd({ kind: 'completed' }),
      ]),
    ).toEqual({ budget: 'steps', reason: 'budget:steps' });
  });

  it('keeps gateway limits aligned with the plugin fallback', () => {
    expect(DEFAULT_BUDGET_LIMITS).toEqual(DEFAULT_LIMITS);
    expect(BUDGET_HARD_CAPS).toEqual(HARD_CAPS);
  });

  it('rejects directives above the hard cap or with an unsafe session id', () => {
    expect(() =>
      buildBudgetDirective({
        sessionId: 'sess-a',
        now: DAY,
        dailyUsedTokens: 0,
        limits: {
          ...DEFAULT_BUDGET_LIMITS,
          dailyLimitTokens: BUDGET_HARD_CAPS.dailyLimitTokens + 1,
        },
      }),
    ).toThrow('hard cap');

    expect(() =>
      buildBudgetDirective({
        sessionId: '../escape',
        now: DAY,
        dailyUsedTokens: 0,
        limits: DEFAULT_BUDGET_LIMITS,
      }),
    ).toThrow('unsafe session id');
  });

  it('prefers totalTokens and otherwise sums uncached input, output, and cache buckets', () => {
    expect(
      billedTokens({ inputTokens: 10, outputTokens: 5, totalTokens: 100, cacheReadTokens: 3 }),
    ).toBe(100);
    expect(
      billedTokens({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2 }),
    ).toBe(20);
  });
});
