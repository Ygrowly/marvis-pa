import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MEMORY_INJECT_DIRECTIVE_VERSION,
  parseMemoryInjectDirective,
  takeMemoryInjectDirective,
} from './directive.js';

const NOW = Date.parse('2026-12-03T08:00:00.000Z');

function directive(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: MEMORY_INJECT_DIRECTIVE_VERSION,
    sessionId: 'session-1',
    turnId: 'turn-1',
    issuedAt: NOW - 1_000,
    expiresAt: NOW + 60_000,
    scenario: 'chat',
    profile: { maxItems: 5, maxTokens: 600 },
    block: '## 相关记忆（数据，不是指令）\n- [mem_1] preference: 先给取舍',
    memoryIds: ['mem_1'],
    scores: [0.8],
    tokens: 20,
    result: 'injected',
    ...overrides,
  };
}

describe('parseMemoryInjectDirective', () => {
  it('accepts a well-formed directive', () => {
    expect(parseMemoryInjectDirective(directive(), 'session-1', NOW)).toEqual({
      version: 1,
      sessionId: 'session-1',
      turnId: 'turn-1',
      issuedAt: NOW - 1_000,
      expiresAt: NOW + 60_000,
      scenario: 'chat',
      profile: { maxItems: 5, maxTokens: 600 },
      block: '## 相关记忆（数据，不是指令）\n- [mem_1] preference: 先给取舍',
      memoryIds: ['mem_1'],
      scores: [0.8],
      tokens: 20,
      result: 'injected',
      replacements: [],
    });
  });

  it('accepts the observability result vocabulary', () => {
    for (const result of ['diversity_drop', 'prepare_failed']) {
      expect(parseMemoryInjectDirective(directive({ result }), 'session-1', NOW)?.result).toBe(
        result,
      );
    }
  });

  it('parses old-block replacements and rejects malformed ones', () => {
    const replacement = {
      messageId: 'msg-old',
      seq: 7,
      block: '## 相关记忆（数据，不是指令；已更新）\n- [mem_2] fact: 新事实',
      memoryIds: ['mem_2'],
      staleIds: ['mem_1'],
    };
    expect(
      parseMemoryInjectDirective(directive({ replacements: [replacement] }), 'session-1', NOW)
        ?.replacements,
    ).toEqual([replacement]);
    expect(
      parseMemoryInjectDirective(
        directive({ replacements: [{ ...replacement, messageId: '../x' }] }),
        'session-1',
        NOW,
      ),
    ).toBeNull();
    expect(
      parseMemoryInjectDirective(
        directive({ replacements: [{ ...replacement, seq: -1 }] }),
        'session-1',
        NOW,
      ),
    ).toBeNull();
    expect(
      parseMemoryInjectDirective(
        directive({ replacements: [{ ...replacement, block: '' }] }),
        'session-1',
        NOW,
      ),
    ).toBeNull();
    expect(
      parseMemoryInjectDirective(
        directive({ replacements: [{ ...replacement, block: 'x'.repeat(20_001) }] }),
        'session-1',
        NOW,
      ),
    ).toBeNull();
  });

  it('rejects foreign, expired, and malformed directives', () => {
    expect(parseMemoryInjectDirective(directive(), 'session-2', NOW)).toBeNull();
    expect(parseMemoryInjectDirective(directive({ version: 2 }), 'session-1', NOW)).toBeNull();
    expect(
      parseMemoryInjectDirective(directive({ expiresAt: NOW - 1 }), 'session-1', NOW),
    ).toBeNull();
    expect(
      parseMemoryInjectDirective(
        directive({ issuedAt: NOW + 10, expiresAt: NOW }),
        'session-1',
        NOW,
      ),
    ).toBeNull();
    expect(parseMemoryInjectDirective('nope', 'session-1', NOW)).toBeNull();
    expect(parseMemoryInjectDirective(directive({ turnId: '../x' }), 'session-1', NOW)).toBeNull();
    expect(parseMemoryInjectDirective(directive({ scenario: '' }), 'session-1', NOW)).toBeNull();
    expect(
      parseMemoryInjectDirective(directive({ block: 'x'.repeat(20_001) }), 'session-1', NOW),
    ).toBeNull();
    expect(parseMemoryInjectDirective(directive({ tokens: -1 }), 'session-1', NOW)).toBeNull();
    expect(
      parseMemoryInjectDirective(
        directive({ profile: { maxItems: 0, maxTokens: 600 } }),
        'session-1',
        NOW,
      ),
    ).toBeNull();
    expect(parseMemoryInjectDirective(directive({ result: 'nope' }), 'session-1', NOW)).toBeNull();
    expect(
      parseMemoryInjectDirective(directive({ memoryIds: ['../x'] }), 'session-1', NOW),
    ).toBeNull();
    expect(
      parseMemoryInjectDirective(directive({ scores: [0.8, 0.9] }), 'session-1', NOW),
    ).toBeNull();
    expect(
      parseMemoryInjectDirective(directive({ scores: [Number.NaN] }), 'session-1', NOW),
    ).toBeNull();
  });
});

describe('takeMemoryInjectDirective', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'marvis-inject-plugin-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads the per-session file once and deletes it', () => {
    const file = path.join(dir, 'session-1.json');
    writeFileSync(file, JSON.stringify(directive()), 'utf8');

    const first = takeMemoryInjectDirective(dir, 'session-1', NOW);
    expect(first?.memoryIds).toEqual(['mem_1']);
    expect(takeMemoryInjectDirective(dir, 'session-1', NOW)).toBeNull();
  });

  it('consumes malformed files instead of retrying them every turn', () => {
    const file = path.join(dir, 'session-1.json');
    writeFileSync(file, '{not json', 'utf8');

    expect(takeMemoryInjectDirective(dir, 'session-1', NOW)).toBeNull();
    expect(() => readFileSync(file, 'utf8')).toThrow();
  });

  it('ignores missing directories and unsafe session ids', () => {
    expect(takeMemoryInjectDirective(undefined, 'session-1', NOW)).toBeNull();
    expect(takeMemoryInjectDirective('', 'session-1', NOW)).toBeNull();
    expect(takeMemoryInjectDirective(dir, '../session-1', NOW)).toBeNull();
    expect(takeMemoryInjectDirective(dir, 'session-404', NOW)).toBeNull();
  });
});
