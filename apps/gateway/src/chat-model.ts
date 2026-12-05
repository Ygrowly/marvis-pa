import { randomUUID } from 'node:crypto';

/** One-call chat model boundary shared by memory extraction and mastery. */
export interface ChatModelRequest {
  readonly system: string;
  readonly user: string;
}

export interface ChatModelResponse {
  readonly text: string;
  readonly model: string;
  /** `null` when the provider does not report a price. */
  readonly costUsd: number | null;
}

export interface ChatModel {
  /** Configured model id, recorded on the run even when the call fails. */
  readonly name: string;
  complete(request: ChatModelRequest): Promise<ChatModelResponse>;
}

export class ChatModelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatModelError';
  }
}

export class ChatModelUnavailableError extends Error {
  constructor(message = 'chat model is not configured') {
    super(message);
    this.name = 'ChatModelUnavailableError';
  }
}

export interface OpenAiChatModelOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** Prefix for error messages, e.g. "mastery judge". */
  readonly label?: string;
}

export const DEFAULT_CHAT_BASE_URL = 'https://opencode.ai/inference/go/openai/v1';
export const DEFAULT_CHAT_MODEL = 'deepseek-v4.1-flash';
export const DEFAULT_CHAT_TIMEOUT_MS = 60_000;

/**
 * OpenAI-compatible chat completions. The provider is the same one dsh uses
 * for chat; extraction and mastery must not ship the session to a second
 * vendor.
 */
export function createOpenAiChatModel(options: OpenAiChatModelOptions): ChatModel {
  const fetchImpl = options.fetch ?? fetch;
  const endpoint = `${options.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS;
  const label = options.label ?? 'chat model';

  return {
    name: options.model,
    async complete(request) {
      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${options.apiKey}`,
            // The OpenCode go endpoint rejects requests without a routing
            // session id (HTTP 400 MissingSessionID).
            'x-opencode-session': randomUUID(),
          },
          body: JSON.stringify({
            model: options.model,
            temperature: 0,
            messages: [
              { role: 'system', content: request.system },
              { role: 'user', content: request.user },
            ],
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        throw new ChatModelError(`${label} request failed: ${errorType(error)}`);
      }

      if (!response.ok) {
        throw new ChatModelError(`${label} HTTP ${response.status}`);
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch (error) {
        throw new ChatModelError(`${label} returned invalid JSON: ${errorType(error)}`);
      }

      const text = readCompletionText(payload);
      if (text === null) {
        throw new ChatModelError(`${label} returned no text`);
      }
      return {
        text,
        model: readModel(payload) ?? options.model,
        costUsd: readCost(payload),
      };
    },
  };
}

function readCompletionText(payload: unknown): string | null {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) {
    return null;
  }
  const first = payload.choices[0];
  if (!isRecord(first) || !isRecord(first.message)) {
    return null;
  }
  const content = first.message.content;
  return typeof content === 'string' && content.trim().length > 0 ? content : null;
}

function readModel(payload: unknown): string | null {
  return isRecord(payload) && typeof payload.model === 'string' ? payload.model : null;
}

function readCost(payload: unknown): number | null {
  // Chat-completions responses report tokens, not a price; leave cost unknown
  // rather than writing a misleading zero.
  return isRecord(payload) && typeof payload.cost_usd === 'number' && payload.cost_usd >= 0
    ? payload.cost_usd
    : null;
}

function errorType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
