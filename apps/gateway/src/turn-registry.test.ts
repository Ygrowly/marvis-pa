import { describe, expect, it } from 'vitest';
import { TurnRegistry } from './turn-registry.js';

describe('TurnRegistry.activeForSession', () => {
  it('returns only an unsettled turn for the requested session', () => {
    const turns = new TurnRegistry();
    const first = turns.start('sess-1');
    turns.start('sess-2');

    expect(turns.activeForSession('sess-1')).toBe(first.turnId);
    expect(turns.activeForSession('sess-3')).toBeNull();
  });

  it('ignores a settled turn', () => {
    const turns = new TurnRegistry();
    const turn = turns.start('sess-1');
    turn.settle({ sessionId: 'sess-1', status: 200, body: {} });

    expect(turns.activeForSession('sess-1')).toBeNull();
  });
});
