import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-session-projection';
import type {} from '@deepseek-ai/dsh-token-meter';
import { readBudgetDirective, readCancelDirective } from './directive.js';
import { BudgetGuard } from './guard.js';

export const name = 'budget-guard';
export const inject = ['agents', 'sessionProjections'];

export interface Config {
  readonly directivesDir?: string;
  readonly cancelDir?: string;
}

/**
 * Mount the per-turn budget guard on the dsh event bus.
 *
 * The `agent/pre-step` listener is prepended so the budget gate runs before
 * `dsh-compaction-basic`'s own pre-step listener, which may spend an extra
 * summarization request under context pressure.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const directivesDir = readDirectivesDir(config, 'directivesDir');
  const cancelDir = readDirectivesDir(config, 'cancelDir');
  const guard = new BudgetGuard({
    now: () => Date.now(),
    readDirective: (sessionId) => readBudgetDirective(directivesDir, sessionId),
    ...(cancelDir === undefined
      ? {}
      : { readCancel: (sessionId: string) => readCancelDirective(cancelDir, sessionId) }),
    projectedNextPromptTokens: (session) =>
      ctx.sessionProjections.snapshot(session, ['contextPressure']).values.contextPressure
        ?.projectedTokens ?? 0,
    getAgent: (session) => ctx.agents.get(session.id),
    logger: { warn: (message) => ctx.logger.warn(message) },
  });

  ctx.on('session/event', (session, event) => {
    guard.onSessionEvent(session, event);
  });
  ctx.on('session/disposed', (session) => {
    guard.onSessionDisposed(session);
  });
  ctx.on('agent/pre-step', (payload, next) => guard.onPreStep(payload, next), { prepend: true });
  ctx.effect(
    () => () => {
      guard.dispose();
    },
    'budget-guard: dispose turn timers',
  );
}

function readDirectivesDir(config: Config, key: 'directivesDir' | 'cancelDir'): string | undefined {
  const value = config[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`budget-guard: ${key} must be a non-empty string`);
  }
  return value;
}
