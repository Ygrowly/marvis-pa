import type { Context } from '@deepseek-ai/cordis';
import { describe, expect, it, vi } from 'vitest';
import { apply } from './plugin.js';

function fakeContext() {
  const on = vi.fn();
  const warn = vi.fn();
  return { ctx: { on, logger: { warn } } as unknown as Context, on, warn };
}

describe('memory-inject plugin', () => {
  it('registers a prepended pre-step listener', () => {
    const { ctx, on } = fakeContext();

    apply(ctx, { directivesDir: '/tmp/directives' });

    expect(on).toHaveBeenCalledTimes(1);
    const [event, listener, options] = on.mock.calls[0] ?? [];
    expect(event).toBe('agent/pre-step');
    expect(typeof listener).toBe('function');
    expect(options).toEqual({ prepend: true });
  });

  it('rejects an empty directivesDir at load time', () => {
    const { ctx } = fakeContext();
    expect(() => apply(ctx, { directivesDir: '' })).toThrow(
      'memory-inject: directivesDir must be a non-empty string',
    );
  });
});
