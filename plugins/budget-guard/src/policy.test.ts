import { describe, expect, it } from 'vitest';
import {
  type BudgetCheckInput,
  type BudgetHardCaps,
  type BudgetLimits,
  checkBudget,
  checkDailyTokens,
  DEFAULT_LIMITS,
  HARD_CAPS,
  resolveBudgetLimits,
} from './policy.js';

const limits: BudgetLimits = {
  maxSteps: 8,
  maxTurnMs: 600_000,
  dailyLimitTokens: 300_000,
};

const base: BudgetCheckInput = {
  step: 1,
  turnStartedAt: 1_000,
  now: 1_000,
  dailyUsedTokens: 0,
  turnTokens: 0,
  projectedNextPromptTokens: 1_000,
};

describe('checkBudget', () => {
  it('allows steps 1 through maxSteps', () => {
    expect(checkBudget({ ...base, step: 8 }, limits)).toBeNull();
  });

  it('stops before step maxSteps + 1', () => {
    expect(checkBudget({ ...base, step: 9 }, limits)).toEqual({
      budget: 'steps',
      reason: 'budget:steps',
      used: 9,
      limit: 8,
    });
  });

  it('stops exactly at the wall-clock deadline', () => {
    expect(checkBudget({ ...base, now: base.turnStartedAt + 599_999 }, limits)).toBeNull();
    expect(checkBudget({ ...base, now: base.turnStartedAt + 600_000 }, limits)).toEqual({
      budget: 'time',
      reason: 'budget:time',
      used: 600_000,
      limit: 600_000,
    });
  });

  it('stops when actual usage plus the next prompt reaches the limit', () => {
    expect(
      checkBudget(
        {
          ...base,
          dailyUsedTokens: 240_000,
          turnTokens: 50_000,
          projectedNextPromptTokens: 9_999,
        },
        limits,
      ),
    ).toBeNull();

    expect(
      checkBudget(
        {
          ...base,
          dailyUsedTokens: 240_000,
          turnTokens: 50_000,
          projectedNextPromptTokens: 10_000,
        },
        limits,
      ),
    ).toEqual({
      budget: 'tokens',
      reason: 'budget:tokens',
      used: 300_000,
      limit: 300_000,
    });
  });

  it('stops when the next prompt alone cannot fit in the remaining budget', () => {
    const stop = checkBudget(
      {
        ...base,
        dailyUsedTokens: 298_000,
        projectedNextPromptTokens: 2_500,
      },
      limits,
    );

    expect(stop?.budget).toBe('tokens');
    expect(stop?.used).toBe(300_500);
  });

  it('allows a request when only its unknown output might push the total over', () => {
    expect(
      checkBudget(
        {
          ...base,
          dailyUsedTokens: 298_000,
          projectedNextPromptTokens: 1_500,
        },
        limits,
      ),
    ).toBeNull();
  });

  it('prefers time over steps and tokens when several budgets are exhausted', () => {
    const stop = checkBudget(
      {
        ...base,
        step: 99,
        now: base.turnStartedAt + 600_000,
        dailyUsedTokens: 300_000,
        projectedNextPromptTokens: 1,
      },
      limits,
    );

    expect(stop?.budget).toBe('time');
  });

  it('prefers steps over tokens when both are exhausted', () => {
    const stop = checkBudget(
      {
        ...base,
        step: 9,
        dailyUsedTokens: 300_000,
        projectedNextPromptTokens: 1,
      },
      limits,
    );

    expect(stop?.budget).toBe('steps');
  });
});

describe('checkDailyTokens', () => {
  it('stops on actual post-attempt usage at the limit', () => {
    expect(
      checkDailyTokens({ dailyUsedTokens: 290_000, turnTokens: 9_999 }, limits.dailyLimitTokens),
    ).toBeNull();

    expect(
      checkDailyTokens({ dailyUsedTokens: 290_000, turnTokens: 10_000 }, limits.dailyLimitTokens),
    ).toEqual({
      budget: 'tokens',
      reason: 'budget:tokens',
      used: 300_000,
      limit: 300_000,
    });
  });

  it('includes the next prompt projection when the caller provides it', () => {
    expect(
      checkDailyTokens(
        {
          dailyUsedTokens: 290_000,
          turnTokens: 5_000,
          projectedNextPromptTokens: 5_000,
        },
        limits.dailyLimitTokens,
      ),
    ).toEqual({
      budget: 'tokens',
      reason: 'budget:tokens',
      used: 300_000,
      limit: 300_000,
    });
  });
});

const hardCaps: BudgetHardCaps = {
  maxSteps: 12,
  maxTurnMs: 900_000,
  dailyLimitTokens: 400_000,
};

describe('resolveBudgetLimits', () => {
  it('returns the base limits when no extra is requested', () => {
    expect(resolveBudgetLimits(limits, {}, hardCaps)).toEqual({
      ok: true,
      limits,
    });
  });

  it('adds steps up to the hard cap', () => {
    expect(resolveBudgetLimits(limits, { steps: 4 }, hardCaps)).toEqual({
      ok: true,
      limits: { ...limits, maxSteps: 12 },
    });
  });

  it('rejects steps one over the hard cap', () => {
    expect(resolveBudgetLimits(limits, { steps: 5 }, hardCaps)).toEqual({
      ok: false,
      code: 'budget_extra_exceeds_hard_cap',
      budget: 'steps',
      requested: 13,
      hardCap: 12,
    });
  });

  it('converts extra minutes to milliseconds up to the hard cap', () => {
    expect(resolveBudgetLimits(limits, { minutes: 5 }, hardCaps)).toEqual({
      ok: true,
      limits: { ...limits, maxTurnMs: 900_000 },
    });
  });

  it('rejects time one minute over the hard cap', () => {
    expect(resolveBudgetLimits(limits, { minutes: 6 }, hardCaps)).toEqual({
      ok: false,
      code: 'budget_extra_exceeds_hard_cap',
      budget: 'time',
      requested: 960_000,
      hardCap: 900_000,
    });
  });

  it('adds daily tokens up to the hard cap', () => {
    expect(resolveBudgetLimits(limits, { tokens: 100_000 }, hardCaps)).toEqual({
      ok: true,
      limits: { ...limits, dailyLimitTokens: 400_000 },
    });
  });

  it('rejects tokens one over the hard cap', () => {
    expect(resolveBudgetLimits(limits, { tokens: 100_001 }, hardCaps)).toEqual({
      ok: false,
      code: 'budget_extra_exceeds_hard_cap',
      budget: 'tokens',
      requested: 400_001,
      hardCap: 400_000,
    });
  });

  it('reports time first when several extras exceed their caps', () => {
    const result = resolveBudgetLimits(limits, { steps: 5, minutes: 6, tokens: 100_001 }, hardCaps);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.budget).toBe('time');
    }
  });

  it('reports steps before tokens when both exceed their caps', () => {
    const result = resolveBudgetLimits(limits, { steps: 5, tokens: 100_001 }, hardCaps);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.budget).toBe('steps');
    }
  });

  it('pins the documented hard caps', () => {
    expect(HARD_CAPS).toEqual({
      maxSteps: 32,
      maxTurnMs: 3_600_000,
      dailyLimitTokens: 1_000_000,
    });
  });

  it('pins the documented default limits', () => {
    expect(DEFAULT_LIMITS).toEqual({
      maxSteps: 8,
      maxTurnMs: 600_000,
      dailyLimitTokens: 300_000,
    });
  });
});
