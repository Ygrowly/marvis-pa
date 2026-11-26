import path from 'node:path';
import {
  DeepSeekHarness,
  type HarnessNotification,
  type RunResult,
} from '@deepseek-ai/dsh-sdk-client';

export type ChatResult = Pick<RunResult, 'sessionId' | 'finalResponse' | 'finishReason'>;

export interface ChatSession {
  readonly id: string;
  run(
    input: string,
    options?: { onNotification?: (notification: HarnessNotification) => void },
  ): Promise<RunResult>;
}

export interface ChatHarness {
  session(sessionId?: string): ChatSession;
  close(): Promise<void>;
}

type AssistantAttemptEvent = {
  type?: string;
  data?: {
    stream?: Array<{
      type?: string;
      chunk?: {
        type?: string;
        reason?: {
          kind?: string;
          failure?: { message?: string };
        };
      };
    }>;
  };
};

/**
 * dsh reports a failed model attempt as a durable `assistant/attempt` event,
 * not as a rejected `run()`. Pull the first failure message out for API callers.
 */
export function extractFailure(notification: HarnessNotification): string | null {
  if (notification.method !== 'session.event') {
    return null;
  }

  const event = notification.params.event as AssistantAttemptEvent | undefined;
  if (event?.type !== 'assistant/attempt') {
    return null;
  }

  for (const frame of event.data?.stream ?? []) {
    if (frame.type !== 'chunk' || frame.chunk?.type !== 'finish') {
      continue;
    }
    const reason = frame.chunk.reason;
    if (reason?.kind === 'error' && typeof reason.failure?.message === 'string') {
      return reason.failure.message;
    }
  }

  return null;
}

const repoRoot = path.resolve(import.meta.dirname, '../../..');

/** One home for the dsh data directory shared by the harness and the budget ledger. */
export function resolveDshHome(): string {
  return process.env.DSH_HOME ?? path.join(repoRoot, 'data', 'dsh');
}

export function createHarness(): ChatHarness {
  const harness = new DeepSeekHarness({
    profile: process.env.MARVIS_DSH_PROFILE ?? 'sdk-minimal',
    dshHome: resolveDshHome(),
    cwd: process.env.MARVIS_WORKSPACE ?? repoRoot,
    provider: process.env.MARVIS_PROVIDER ?? 'deepseek-official',
    model: process.env.MARVIS_MODEL ?? 'deepseek-v4-flash',
  });

  return {
    session: (sessionId) => harness.session(sessionId),
    close: () => harness.close(),
  };
}
