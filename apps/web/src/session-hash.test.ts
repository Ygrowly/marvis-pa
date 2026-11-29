import { describe, expect, it } from 'vitest';
import { readSessionHash, sessionHash } from './session-hash';

describe('session hash', () => {
  it('round-trips a session id', () => {
    expect(sessionHash('session-abc')).toBe('#session=session-abc');
    expect(readSessionHash(sessionHash('session-abc'))).toBe('session-abc');

    expect(sessionHash('sess 1')).toBe('#session=sess%201');
    expect(readSessionHash('#session=sess%201')).toBe('sess 1');
  });

  it('ignores empty, malformed, or unrelated hashes', () => {
    expect(sessionHash(null)).toBe('');
    expect(readSessionHash('')).toBeNull();
    expect(readSessionHash('#session=')).toBeNull();
    expect(readSessionHash('#other=1')).toBeNull();
    expect(readSessionHash('#session=%E0%A4%A')).toBeNull();
  });
});
