import { describe, expect, it } from 'vitest';
import { FixedWindowRateLimiter } from './rate-limit.js';

describe('FixedWindowRateLimiter', () => {
  it('allows up to the limit and reports a retry delay', () => {
    const limiter = new FixedWindowRateLimiter();
    expect(limiter.take('k', 2, 1_000, 0)).toMatchObject({ allowed: true, remaining: 1 });
    expect(limiter.take('k', 2, 1_000, 100)).toMatchObject({ allowed: true, remaining: 0 });
    expect(limiter.take('k', 2, 1_000, 200)).toMatchObject({
      allowed: false,
      remaining: 0,
      retryAfterSeconds: 1,
    });
  });

  it('uses independent keys and resets after the window', () => {
    const limiter = new FixedWindowRateLimiter();
    expect(limiter.take('a', 1, 1_000, 0).allowed).toBe(true);
    expect(limiter.take('a', 1, 1_000, 1).allowed).toBe(false);
    expect(limiter.take('b', 1, 1_000, 1).allowed).toBe(true);
    expect(limiter.take('a', 1, 1_000, 1_001).allowed).toBe(true);
  });
});
