/** The one-call boundary memory-extract needs; tests inject a fake. */
export interface ExtractModelRequest {
  readonly system: string;
  readonly user: string;
}

export interface ExtractModelResponse {
  readonly text: string;
  readonly model: string;
  /** `null` when the provider does not report a price. */
  readonly costUsd: number | null;
}

export interface ExtractModel {
  /** Configured model id, recorded on the run even when the call fails. */
  readonly name: string;
  complete(request: ExtractModelRequest): Promise<ExtractModelResponse>;
}

export class ExtractModelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtractModelError';
  }
}

export class ExtractModelUnavailableError extends Error {
  constructor(message = 'extract model is not configured') {
    super(message);
    this.name = 'ExtractModelUnavailableError';
  }
}

export interface OpenAiExtractModelOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

const DEFAULT_BASE_URL = 'https://opencode.ai/inference/go/openai/v1';
const DEFAULT_MODEL = 'deepseek-v4.1-flash';
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * OpenAI-compatible chat completions. The provider is the same one dsh uses
 * for chat; extraction must not ship the session to a second vendor.
 */
export function createOpenAiExtractModel(options: OpenAiExtractModelOptions): ExtractModel {
  const fetchImpl = options.fetch ?? fetch;
  const endpoint = `${options.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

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
        throw new ExtractModelError(`extract model request failed: ${errorType(error)}`);
      }

      if (!response.ok) {
        throw new ExtractModelError(`extract model HTTP ${response.status}`);
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch (error) {
        throw new ExtractModelError(`extract model returned invalid JSON: ${errorType(error)}`);
      }

      const text = readCompletionText(payload);
      if (text === null) {
        throw new ExtractModelError('extract model returned no text');
      }
      return {
        text,
        model: readModel(payload) ?? options.model,
        costUsd: readCost(payload),
      };
    },
  };
}

/** `null` when no API key is configured: the gateway still starts, extraction is unavailable. */
export function extractModelFromEnv(env: NodeJS.ProcessEnv = process.env): ExtractModel | null {
  const apiKey = env.MARVIS_EXTRACT_API_KEY ?? env.OPENCODE_API_KEY;
  if (apiKey === undefined || apiKey.length === 0) {
    return null;
  }
  const timeout = Number(env.MARVIS_EXTRACT_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  return createOpenAiExtractModel({
    baseUrl: env.MARVIS_EXTRACT_BASE_URL ?? DEFAULT_BASE_URL,
    apiKey,
    model: env.MARVIS_EXTRACT_MODEL ?? env.MARVIS_MODEL ?? DEFAULT_MODEL,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
  });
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
