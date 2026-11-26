import { describe, expect, it, vi } from 'vitest';
import { handleFrame, parseChatArgs } from './bin.js';

describe('parseChatArgs', () => {
  it('joins plain words into the prompt', () => {
    expect(parseChatArgs(['hello', 'world'])).toEqual({ text: 'hello world' });
  });

  it('parses the session and extra budget options', () => {
    expect(
      parseChatArgs([
        '--session',
        's1',
        '--extra-steps',
        '4',
        '--extra-minutes',
        '5',
        '--extra-tokens',
        '100000',
        'keep',
        'going',
      ]),
    ).toEqual({
      text: 'keep going',
      sessionId: 's1',
      extraBudget: { steps: 4, minutes: 5, tokens: 100_000 },
    });
  });

  it('rejects unknown options', () => {
    expect(parseChatArgs(['--nope', 'hi'])).toContain('unknown option');
  });

  it('rejects missing and non-positive option values', () => {
    expect(parseChatArgs(['--session'])).toContain('missing value');
    expect(parseChatArgs(['--extra-steps', '0', 'hi'])).toContain('positive integer');
    expect(parseChatArgs(['--extra-tokens', '1.5', 'hi'])).toContain('positive integer');
  });

  it('requires prompt text', () => {
    expect(parseChatArgs([])).toContain('usage: marvis chat');
  });
});

describe('handleFrame', () => {
  it('maps a budget_exceeded error to the budget outcome', () => {
    expect(
      handleFrame({
        event: 'error',
        data: { error: 'budget_exceeded', hint: 'Daily token budget reached.' },
      }),
    ).toEqual({ kind: 'budget', message: 'Daily token budget reached.' });
  });

  it('maps a budget.exceeded frame to the budget outcome', () => {
    expect(handleFrame({ event: 'budget.exceeded', data: { hint: 'start a new turn' } })).toEqual({
      kind: 'budget',
      message: 'start a new turn',
    });
  });

  it('keeps other errors as errors', () => {
    expect(handleFrame({ event: 'error', data: { message: 'missing key' } })).toEqual({
      kind: 'error',
      message: 'missing key',
    });
  });

  it('prints budget warnings without changing the outcome', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(
      handleFrame({
        event: 'budget.warning',
        data: { budget: 'tokens', used: 240_000, limit: 300_000 },
      }),
    ).toBeNull();
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('240000/300000'));
    spy.mockRestore();
  });
});
