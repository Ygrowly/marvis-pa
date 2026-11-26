export type BudgetKind = 'steps' | 'time' | 'tokens';

export type BudgetStopReason = `budget:${BudgetKind}`;

export interface BudgetLimits {
  readonly maxSteps: number;
  readonly maxTurnMs: number;
  readonly dailyLimitTokens: number;
}

export interface DailyTokenCheckInput {
  /** Tokens billed today before this turn. */
  readonly dailyUsedTokens: number;
  /** Tokens billed in this turn so far, including retries. */
  readonly turnTokens: number;
  /** Prompt projection for the next request; omit for a post-attempt actual check. */
  readonly projectedNextPromptTokens?: number;
}

export interface BudgetCheckInput {
  /** 1-based step the loop is about to enter. */
  readonly step: number;
  /** Epoch milliseconds when the turn started. */
  readonly turnStartedAt: number;
  /** Epoch milliseconds now. */
  readonly now: number;
  /** Tokens billed today before this turn. */
  readonly dailyUsedTokens: number;
  /** Tokens billed in this turn so far, including retries. */
  readonly turnTokens: number;
  /** Prompt projection for the next request; output is unknown before dispatch. */
  readonly projectedNextPromptTokens: number;
}

export interface BudgetStop {
  readonly budget: BudgetKind;
  readonly reason: BudgetStopReason;
  readonly used: number;
  readonly limit: number;
}

export interface BudgetExtra {
  readonly steps?: number;
  readonly minutes?: number;
  readonly tokens?: number;
}

export interface BudgetHardCaps {
  readonly maxSteps: number;
  readonly maxTurnMs: number;
  readonly dailyLimitTokens: number;
}

export interface BudgetLimitsAccepted {
  readonly ok: true;
  readonly limits: BudgetLimits;
}

export interface BudgetLimitsRejected {
  readonly ok: false;
  readonly code: 'budget_extra_exceeds_hard_cap';
  readonly budget: BudgetKind;
  readonly requested: number;
  readonly hardCap: number;
}

export type BudgetLimitsResolution = BudgetLimitsAccepted | BudgetLimitsRejected;

export const HARD_CAPS: BudgetHardCaps = {
  maxSteps: 32,
  maxTurnMs: 3_600_000,
  dailyLimitTokens: 1_000_000,
};

export const DEFAULT_LIMITS: BudgetLimits = {
  maxSteps: 8,
  maxTurnMs: 600_000,
  dailyLimitTokens: 300_000,
};

/**
 * Applies this run's extra budget to the base limits.
 *
 * The result never exceeds the hard caps. When base + extra would exceed one,
 * the request is rejected instead of silently clamped, so the caller can tell
 * the user their --extra-* value did not take effect.
 *
 * Callers must validate that extra values are non-negative integers.
 */
export function resolveBudgetLimits(
  base: BudgetLimits,
  extra: BudgetExtra,
  hardCaps: BudgetHardCaps = HARD_CAPS,
): BudgetLimitsResolution {
  const requested: BudgetLimits = {
    maxSteps: base.maxSteps + (extra.steps ?? 0),
    maxTurnMs: base.maxTurnMs + (extra.minutes ?? 0) * 60_000,
    dailyLimitTokens: base.dailyLimitTokens + (extra.tokens ?? 0),
  };

  if (requested.maxTurnMs > hardCaps.maxTurnMs) {
    return rejectExtra('time', requested.maxTurnMs, hardCaps.maxTurnMs);
  }

  if (requested.maxSteps > hardCaps.maxSteps) {
    return rejectExtra('steps', requested.maxSteps, hardCaps.maxSteps);
  }

  if (requested.dailyLimitTokens > hardCaps.dailyLimitTokens) {
    return rejectExtra('tokens', requested.dailyLimitTokens, hardCaps.dailyLimitTokens);
  }

  return { ok: true, limits: requested };
}

function rejectExtra(budget: BudgetKind, requested: number, hardCap: number): BudgetLimitsRejected {
  return {
    ok: false,
    code: 'budget_extra_exceeds_hard_cap',
    budget,
    requested,
    hardCap,
  };
}

/**
 * Checks the actual daily total plus an optional projection. Pre-step passes the
 * next request's prompt projection; post-attempt passes nothing, because the
 * output has already been billed and is included in turnTokens.
 */
export function checkDailyTokens(
  input: DailyTokenCheckInput,
  dailyLimitTokens: number,
): BudgetStop | null {
  const projectedDailyTokens =
    input.dailyUsedTokens + input.turnTokens + (input.projectedNextPromptTokens ?? 0);

  if (projectedDailyTokens >= dailyLimitTokens) {
    return {
      budget: 'tokens',
      reason: 'budget:tokens',
      used: projectedDailyTokens,
      limit: dailyLimitTokens,
    };
  }

  return null;
}

/**
 * Returns the first budget that must stop the turn, or null when the next step
 * may enter. Order is intentional: wall-clock time, then steps, then tokens.
 *
 * Token pre-check only includes the next request's prompt. Output is unknown
 * before dispatch, so a response that pushes the daily total over the limit is
 * handled after it arrives via checkDailyTokens.
 */
export function checkBudget(input: BudgetCheckInput, limits: BudgetLimits): BudgetStop | null {
  const elapsedMs = input.now - input.turnStartedAt;
  if (elapsedMs >= limits.maxTurnMs) {
    return {
      budget: 'time',
      reason: 'budget:time',
      used: elapsedMs,
      limit: limits.maxTurnMs,
    };
  }

  if (input.step > limits.maxSteps) {
    return {
      budget: 'steps',
      reason: 'budget:steps',
      used: input.step,
      limit: limits.maxSteps,
    };
  }

  return checkDailyTokens(
    {
      dailyUsedTokens: input.dailyUsedTokens,
      turnTokens: input.turnTokens,
      projectedNextPromptTokens: input.projectedNextPromptTokens,
    },
    limits.dailyLimitTokens,
  );
}
