/**
 * Gateway-side budget warnings. The plugin stops; the gateway warns.
 *
 * Step and wall-clock warnings are per turn and live here; the daily token
 * warning spans turns, so its dedupe state lives in `BudgetLedger`.
 */
export const WARN_RATIO = 0.8;

export type BudgetKind = 'steps' | 'time' | 'tokens';

export interface BudgetWarning {
  readonly budget: BudgetKind;
  readonly used: number;
  readonly limit: number;
  readonly ratio: number;
  readonly resetsAt?: number;
}

export interface TurnLimits {
  readonly maxSteps: number;
  readonly maxTurnMs: number;
}

/** Emits at most one `steps` warning and one `time` warning per turn. */
export class TurnWarnings {
  private readonly startedAt: number;
  private steps = 0;
  private warnedSteps = false;
  private warnedTime = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly limits: TurnLimits,
    private readonly emit: (warning: BudgetWarning) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
  }

  start(): void {
    if (this.timer !== null) {
      return;
    }
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.warnTime();
      },
      Math.ceil(this.limits.maxTurnMs * WARN_RATIO),
    );
    (this.timer as { unref?: () => void }).unref?.();
  }

  onEvent(event: { readonly type?: unknown }): void {
    if (event.type !== 'step/start') {
      return;
    }
    this.steps += 1;
    if (this.warnedSteps || this.steps < Math.ceil(this.limits.maxSteps * WARN_RATIO)) {
      return;
    }
    this.warnedSteps = true;
    const limit = this.limits.maxSteps;
    this.emit({ budget: 'steps', used: this.steps, limit, ratio: this.steps / limit });
  }

  get stepCount(): number {
    return this.steps;
  }

  dispose(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private warnTime(): void {
    if (this.warnedTime) {
      return;
    }
    this.warnedTime = true;
    const limit = this.limits.maxTurnMs;
    const used = Math.max(0, this.now() - this.startedAt);
    this.emit({ budget: 'time', used, limit, ratio: used / limit });
  }
}
