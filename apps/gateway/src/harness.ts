import path from 'node:path';
import {
  DeepSeekHarness,
  type HarnessNotification,
  type HarnessSession,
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

/** dsh profile boot on Windows has been measured at 20-30s; the SDK default of 10s is too tight. */
const DEFAULT_INITIALIZE_TIMEOUT_MS = 60_000;

function initializeTimeoutMs(): number {
  const raw = process.env.MARVIS_DSH_INIT_TIMEOUT_MS;
  if (raw === undefined) {
    return DEFAULT_INITIALIZE_TIMEOUT_MS;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error('MARVIS_DSH_INIT_TIMEOUT_MS must be a positive integer');
  }
  return value;
}

export function createHarness(): ChatHarness {
  const harness = new DeepSeekHarness({
    profile: process.env.MARVIS_DSH_PROFILE ?? 'sdk-minimal',
    dshHome: resolveDshHome(),
    cwd: process.env.MARVIS_WORKSPACE ?? repoRoot,
    provider: process.env.MARVIS_PROVIDER ?? 'opencode-go',
    model: process.env.MARVIS_MODEL ?? 'deepseek-v4.1-flash',
    initializeTimeoutMs: initializeTimeoutMs(),
  });
  /** Sessions this harness created; the runtime already holds them open. */
  const created = new Set<string>();

  return {
    session(sessionId) {
      if (sessionId === undefined) {
        const session = harness.session();
        created.add(session.id);
        return { id: session.id, run: (input, options) => session.run(input, options) };
      }

      const id = sessionId;
      let live: Promise<HarnessSession> | null = null;
      const open = (): Promise<HarnessSession> => {
        live ??= (async () => {
          if (created.has(id)) {
            return harness.session(id);
          }
          try {
            // A persisted id from an earlier gateway process must be restored;
            // plain session(id).run() would create a fresh, contextless session.
            const resumed = await harness.resumeSession(id);
            created.add(id);
            return resumed;
          } catch {
            // Missing history is the normal first-use path; the runtime mints it.
            const fresh = harness.session(id);
            created.add(id);
            return fresh;
          }
        })();
        return live;
      };

      return {
        id,
        run: async (input, options) => {
          const session = await open();
          return session.run(input, options);
        },
      };
    },
    close: () => harness.close(),
  };
}
