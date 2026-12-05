import {
  type ChatModel,
  ChatModelError,
  ChatModelUnavailableError,
  createOpenAiChatModel,
  DEFAULT_CHAT_BASE_URL,
  DEFAULT_CHAT_MODEL,
  DEFAULT_CHAT_TIMEOUT_MS,
} from './chat-model.js';

/**
 * Mastery needs two roles: a generator for key points / question sheets and an
 * independent judge. They may share a provider but must be separate calls; a
 * different judge model is preferable and configurable.
 */
export type MasteryModel = ChatModel;
export type {
  ChatModelRequest as MasteryModelRequest,
  ChatModelResponse as MasteryModelResponse,
} from './chat-model.js';
export {
  ChatModelError as MasteryModelError,
  ChatModelUnavailableError as MasteryModelUnavailableError,
};

export interface MasteryModels {
  readonly generator: MasteryModel;
  readonly judge: MasteryModel;
}

/** `null` when no provider key is configured: manual mastery still works. */
export function masteryModelsFromEnv(env: NodeJS.ProcessEnv = process.env): MasteryModels | null {
  const apiKey = env.MARVIS_MASTERY_API_KEY ?? env.MARVIS_EXTRACT_API_KEY ?? env.OPENCODE_API_KEY;
  if (apiKey === undefined || apiKey.length === 0) {
    return null;
  }
  const baseUrl =
    env.MARVIS_MASTERY_BASE_URL ?? env.MARVIS_EXTRACT_BASE_URL ?? DEFAULT_CHAT_BASE_URL;
  const timeout = Number(
    env.MARVIS_MASTERY_TIMEOUT_MS ?? env.MARVIS_EXTRACT_TIMEOUT_MS ?? DEFAULT_CHAT_TIMEOUT_MS,
  );
  const timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_CHAT_TIMEOUT_MS;
  const generatorModel = env.MARVIS_MASTERY_MODEL ?? env.MARVIS_MODEL ?? DEFAULT_CHAT_MODEL;
  const judgeModel = env.MARVIS_MASTERY_JUDGE_MODEL ?? generatorModel;

  return {
    generator: createOpenAiChatModel({
      baseUrl,
      apiKey,
      model: generatorModel,
      timeoutMs,
      label: 'mastery generator',
    }),
    judge: createOpenAiChatModel({
      baseUrl,
      apiKey,
      model: judgeModel,
      timeoutMs,
      label: 'mastery judge',
    }),
  };
}
