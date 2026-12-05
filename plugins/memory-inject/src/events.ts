import type { ContextFormed } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-session/types';
import type { InjectResultStatus, MemoryInjectProfile } from './directive.js';

/** Plugin record type; must follow the `plugin:` grammar in dsh-session. */
export const MEMORY_INJECT_RECORD_TYPE = 'plugin:marvis/memory-inject';

/** Durable trace of an old-block rewrite; never the memory text. */
export const MEMORY_INJECT_REPLACE_RECORD_TYPE = 'plugin:marvis/memory-inject-replace';

/** The durable trace of what one turn actually injected; never the memory text. */
export interface MemoryInjectTrace {
  readonly turn_id: string;
  readonly message_id: string;
  readonly scenario: string;
  readonly profile: MemoryInjectProfile;
  readonly memory_ids: readonly string[];
  readonly scores: readonly number[];
  readonly tokens: number;
  readonly result: InjectResultStatus;
}

/** One surface replacement, recorded without block content. */
export interface MemoryInjectReplaceTrace {
  readonly turn_id: string;
  readonly replaced_message_id: string;
  readonly replacement_message_id: string;
  readonly replaced_seq: number;
  readonly memory_ids: readonly string[];
  readonly stale_ids: readonly string[];
  readonly result: 'replaced';
}

/**
 * The trace is a plugin record, not a session event: `Session.append` would
 * write an unknown non-ignorable type, and the persistence validator refuses
 * the whole log on resume. Plugin records are marked `ignorable`, carried
 * across fork/resume, and never enter the model surface.
 */
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:marvis/memory-inject': MemoryInjectTrace;
    'plugin:marvis/memory-inject-replace': MemoryInjectReplaceTrace;
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'memory-inject': {
      kind: 'memory-inject';
    } & ContextFormed;
  }
}
