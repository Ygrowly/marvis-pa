import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CANCEL_VERSION,
  DIRECTIVE_VERSION,
  limitsFromDirective,
  nextMidnight,
  parseBudgetDirective,
  parseCancelDirective,
  readBudgetDirective,
  readCancelDirective,
} from './directive.js';
import { DEFAULT_LIMITS, HARD_CAPS } from './policy.js';

const now = new Date(2026, 10, 25, 12, 0, 0, 0).getTime();

const valid = {
  version: DIRECTIVE_VERSION,
  sessionId: 'session-1',
  issuedAt: now,
  expiresAt: now + 660_000,
  maxSteps: 8,
  maxTurnMs: 600_000,
  dailyUsedTokens: 12_000,
  dailyLimitTokens: 300_000,
  dailyResetAt: nextMidnight(now),
};

describe('parseBudgetDirective', () => {
  it('accepts a valid directive', () => {
    expect(parseBudgetDirective(valid, 'session-1', now)).toEqual(valid);
  });

  it('accepts limits exactly at the hard caps', () => {
    const atCaps = {
      ...valid,
      maxSteps: HARD_CAPS.maxSteps,
      maxTurnMs: HARD_CAPS.maxTurnMs,
      dailyLimitTokens: HARD_CAPS.dailyLimitTokens,
    };

    expect(parseBudgetDirective(atCaps, 'session-1', now)).toEqual(atCaps);
  });

  it('rejects a directive at its exact expiry', () => {
    expect(parseBudgetDirective(valid, 'session-1', valid.expiresAt)).toBeNull();
  });

  it('rejects a directive for another session or version', () => {
    expect(parseBudgetDirective(valid, 'session-2', now)).toBeNull();
    expect(parseBudgetDirective({ ...valid, version: 2 }, 'session-1', now)).toBeNull();
  });

  it.each([
    ['issuedAt', -1],
    ['maxSteps', '8'],
    ['maxTurnMs', 600_000.5],
    ['dailyUsedTokens', -1],
    ['dailyLimitTokens', null],
    ['dailyResetAt', undefined],
  ])('rejects %s=%s', (field, value) => {
    expect(parseBudgetDirective({ ...valid, [field]: value }, 'session-1', now)).toBeNull();
  });

  it.each([
    ['maxSteps', 0],
    ['maxSteps', HARD_CAPS.maxSteps + 1],
    ['maxTurnMs', 0],
    ['maxTurnMs', HARD_CAPS.maxTurnMs + 1],
    ['dailyLimitTokens', 0],
    ['dailyLimitTokens', HARD_CAPS.dailyLimitTokens + 1],
  ])('rejects %s=%s outside the allowed range', (field, value) => {
    expect(parseBudgetDirective({ ...valid, [field]: value }, 'session-1', now)).toBeNull();
  });

  it('rejects an expiry that does not follow its issue time', () => {
    expect(
      parseBudgetDirective({ ...valid, expiresAt: valid.issuedAt }, 'session-1', now),
    ).toBeNull();
  });
});

describe('limitsFromDirective', () => {
  it('falls back to the plugin defaults without a directive', () => {
    expect(limitsFromDirective(null)).toEqual(DEFAULT_LIMITS);
  });

  it('uses the directive limits when present', () => {
    const directive = parseBudgetDirective(
      { ...valid, maxSteps: 12, maxTurnMs: 900_000, dailyLimitTokens: 400_000 },
      'session-1',
      now,
    );

    expect(limitsFromDirective(directive)).toEqual({
      maxSteps: 12,
      maxTurnMs: 900_000,
      dailyLimitTokens: 400_000,
    });
  });
});

describe('nextMidnight', () => {
  it('returns the next local midnight', () => {
    expect(nextMidnight(new Date(2026, 10, 30, 23, 59, 59, 999).getTime())).toBe(
      new Date(2026, 11, 1, 0, 0, 0, 0).getTime(),
    );
  });

  it('moves to the following day when already at midnight', () => {
    expect(nextMidnight(new Date(2026, 10, 25, 0, 0, 0, 0).getTime())).toBe(
      new Date(2026, 10, 26, 0, 0, 0, 0).getTime(),
    );
  });
});

describe('readBudgetDirective', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'marvis-budget-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads the raw JSON for one session', () => {
    writeFileSync(path.join(dir, 'session-1.json'), JSON.stringify(valid));

    expect(readBudgetDirective(dir, 'session-1')).toEqual(valid);
  });

  it('returns undefined for a missing or invalid file', () => {
    expect(readBudgetDirective(dir, 'missing')).toBeUndefined();

    writeFileSync(path.join(dir, 'broken.json'), '{');
    expect(readBudgetDirective(dir, 'broken')).toBeUndefined();
  });

  it('rejects unsafe session ids and an absent directory', () => {
    expect(readBudgetDirective(dir, '../session-1')).toBeUndefined();
    expect(readBudgetDirective(dir, '..\\session-1')).toBeUndefined();
    expect(readBudgetDirective(undefined, 'session-1')).toBeUndefined();
  });
});

describe('parseBudgetDirective turnId', () => {
  it('accepts and preserves an optional turnId', () => {
    const withTurn = { ...valid, turnId: 'turn-abc' };
    expect(parseBudgetDirective(withTurn, 'session-1', now)).toEqual(withTurn);
  });

  it('rejects an unsafe turnId', () => {
    for (const turnId of ['', '../turn', 'turn with space']) {
      expect(parseBudgetDirective({ ...valid, turnId }, 'session-1', now)).toBeNull();
    }
  });
});

describe('parseCancelDirective', () => {
  const cancel = {
    version: CANCEL_VERSION,
    sessionId: 'session-1',
    turnId: 'turn-abc',
    issuedAt: now,
    expiresAt: now + 60_000,
  };

  it('accepts a valid directive', () => {
    expect(parseCancelDirective(cancel, 'session-1', now)).toEqual(cancel);
  });

  it('rejects foreign, expired, malformed, and unsafe requests', () => {
    expect(parseCancelDirective(cancel, 'session-2', now)).toBeNull();
    expect(parseCancelDirective({ ...cancel, version: 2 }, 'session-1', now)).toBeNull();
    expect(parseCancelDirective(cancel, 'session-1', cancel.expiresAt)).toBeNull();
    expect(parseCancelDirective({ ...cancel, turnId: '' }, 'session-1', now)).toBeNull();
    expect(parseCancelDirective({ ...cancel, issuedAt: -1 }, 'session-1', now)).toBeNull();
    expect(parseCancelDirective({ ...cancel, expiresAt: now - 1 }, 'session-1', now)).toBeNull();
    expect(parseCancelDirective(null, 'session-1', now)).toBeNull();
  });
});

describe('readCancelDirective', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'marvis-cancel-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads a cancel file and rejects unsafe ids', () => {
    const value = {
      version: CANCEL_VERSION,
      sessionId: 'session-1',
      turnId: 'turn-abc',
      issuedAt: now,
      expiresAt: now + 60_000,
    };
    writeFileSync(path.join(dir, 'session-1.json'), JSON.stringify(value));

    expect(readCancelDirective(dir, 'session-1')).toEqual(value);
    expect(readCancelDirective(dir, '../session-1')).toBeUndefined();
    expect(readCancelDirective(undefined, 'session-1')).toBeUndefined();
  });
});
