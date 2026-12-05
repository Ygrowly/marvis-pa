import {
  type ChatModel,
  ChatModelError,
  ChatModelUnavailableError,
  createOpenAiChatModel,
  DEFAULT_CHAT_BASE_URL,
  DEFAULT_CHAT_MODEL,
  DEFAULT_CHAT_TIMEOUT_MS,
  type OpenAiChatModelOptions,
} from './chat-model.js';

/** The one-call boundary memory-extract needs; tests inject a fake. */
export type ExtractModel = ChatModel;
export type {
  ChatModelRequest as ExtractModelRequest,
  ChatModelResponse as ExtractModelResponse,
} from './chat-model.js';
export {
  ChatModelError as ExtractModelError,
  ChatModelUnavailableError as ExtractModelUnavailableError,
};

export type OpenAiExtractModelOptions = Omit<OpenAiChatModelOptions, 'label'>;

export function createOpenAiExtractModel(options: OpenAiExtractModelOptions): ExtractModel {
  return createOpenAiChatModel({ ...options, label: 'extract model' });
}

/** `null` when no API key is configured: the gateway still starts, extraction is unavailable. */
export function extractModelFromEnv(env: NodeJS.ProcessEnv = process.env): ExtractModel | null {
  const apiKey = env.MARVIS_EXTRACT_API_KEY ?? env.OPENCODE_API_KEY;
  if (apiKey === undefined || apiKey.length === 0) {
    return null;
  }
  const timeout = Number(env.MARVIS_EXTRACT_TIMEOUT_MS ?? DEFAULT_CHAT_TIMEOUT_MS);
  return createOpenAiExtractModel({
    baseUrl: env.MARVIS_EXTRACT_BASE_URL ?? DEFAULT_CHAT_BASE_URL,
    apiKey,
    model: env.MARVIS_EXTRACT_MODEL ?? env.MARVIS_MODEL ?? DEFAULT_CHAT_MODEL,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_CHAT_TIMEOUT_MS,
  });
}
