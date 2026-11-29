import type { HarnessNotification } from '@deepseek-ai/dsh-sdk-client';
import { describe, expect, it } from 'vitest';
import { extractFailure } from './harness.js';

function attemptNotification(failure: string): HarnessNotification {
  return {
    method: 'session.event',
    params: {
      event: {
        type: 'assistant/attempt',
        data: {
          stream: [
            {
              type: 'chunk',
              chunk: {
                type: 'finish',
                reason: { kind: 'error', failure: { message: failure } },
              },
            },
          ],
        },
      },
    },
  } as unknown as HarnessNotification;
}

describe('extractFailure', () => {
  it('reads the provider failure from an assistant attempt finish chunk', () => {
    expect(extractFailure(attemptNotification('missing key'))).toBe('missing key');
  });

  it('ignores non-attempt events', () => {
    expect(
      extractFailure({
        method: 'session.event',
        params: { event: { type: 'turn/end' } },
      } as unknown as HarnessNotification),
    ).toBeNull();
    expect(
      extractFailure({ method: 'other', params: {} } as unknown as HarnessNotification),
    ).toBeNull();
  });
});
