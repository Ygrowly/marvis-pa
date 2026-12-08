import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
import { MemoryInjector } from './injector.js';
import { createFileTraceSink } from './trace.js';
import './events.js';

export const name = 'memory-inject';

export interface Config {
  readonly directivesDir?: string;
}

/**
 * Mount the per-turn memory injector on the dsh event bus.
 *
 * Runs before the step's request is assembled; prepending to
 * `agent/pre-step`'s decision is the only plugin seam that lands in the
 * current request. The companion gateway (apps/gateway) owns the decision and
 * `markRetrieved`; this plugin only delivers the block and records the trace.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const directivesDir = readDirectivesDir(config);
  // Trace records are plugin-owned sidecar JSONL beside the directives:
  // `appendPluginRecord` is experimental and brand-checks the session against
  // the harness's own module instance, which a linked plugin never shares.
  const trace =
    directivesDir === undefined
      ? undefined
      : createFileTraceSink({
          dir: path.join(path.dirname(directivesDir), 'inject-traces'),
          now: () => Date.now(),
        });
  const injector = new MemoryInjector({
    now: () => Date.now(),
    ...(directivesDir === undefined ? {} : { directivesDir }),
    ...(trace === undefined ? {} : { trace }),
    logger: { warn: (message) => ctx.logger.warn(message) },
  });

  // Prepended so `next()` resolves the whole downstream chain first: another
  // pre-step listener (e.g. budget-guard) may still reject the step, and a
  // rejected step must not consume the directive or record an injection.
  ctx.on('agent/pre-step', (payload, next) => injector.onPreStep(payload, next), {
    prepend: true,
  });
}

function readDirectivesDir(config: Config): string | undefined {
  const value = config.directivesDir;
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('memory-inject: directivesDir must be a non-empty string');
  }
  return value;
}
