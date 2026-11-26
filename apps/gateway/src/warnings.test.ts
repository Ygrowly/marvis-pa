import { afterEach, describe, expect, it, vi } from 'vitest';
import { type BudgetWarning, TurnWarnings } from './warnings.js';

function collect(): { warnings: BudgetWarning[]; emit: (warning: BudgetWarning) => void } {
  const warnings: BudgetWarning[] = [];
  return { warnings, emit: (warning) => warnings.push(warning) };
}

describe('TurnWarnings', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('emits one step warning at 80 percent of the step budget', () => {
    const { warnings, emit } = collect();
    const watcher = new TurnWarnings({ maxSteps: 8, maxTurnMs: 600_000 }, emit);

    for (let step = 0; step < 6; step += 1) {
      watcher.onEvent({ type: 'step/start' });
    }
    expect(warnings).toEqual([]);

    watcher.onEvent({ type: 'step/start' });
    expect(warnings).toEqual([{ budget: 'steps', used: 7, limit: 8, ratio: 7 / 8 }]);

    watcher.onEvent({ type: 'step/start' });
    expect(warnings).toHaveLength(1);
    watcher.dispose();
  });

  it('ignores non-step events', () => {
    const { warnings, emit } = collect();
    const watcher = new TurnWarnings({ maxSteps: 8, maxTurnMs: 600_000 }, emit);

    watcher.onEvent({ type: 'assistant/message' });
    watcher.onEvent({});
    expect(warnings).toEqual([]);
    expect(watcher.stepCount).toBe(0);
  });

  it('emits one time warning at 80 percent of the turn budget', () => {
    vi.useFakeTimers();
    const { warnings, emit } = collect();
    const watcher = new TurnWarnings({ maxSteps: 8, maxTurnMs: 1_000 }, emit);

    watcher.start();
    vi.advanceTimersByTime(799);
    expect(warnings).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(warnings).toEqual([{ budget: 'time', used: 800, limit: 1_000, ratio: 0.8 }]);

    vi.advanceTimersByTime(500);
    expect(warnings).toHaveLength(1);
    watcher.dispose();
  });

  it('stops warning after dispose', () => {
    vi.useFakeTimers();
    const { warnings, emit } = collect();
    const watcher = new TurnWarnings({ maxSteps: 8, maxTurnMs: 1_000 }, emit);

    watcher.start();
    watcher.dispose();
    vi.advanceTimersByTime(10_000);
    expect(warnings).toEqual([]);
  });
});
