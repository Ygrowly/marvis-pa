import type { ContextFormed } from '@deepseek-ai/dsh-llm';
import type { InjectResultStatus, MemoryInjectProfile } from './directive.js';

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
 * The trace lives in a plugin-owned sidecar JSONL, not in the session log.
 *
 * dsh marks `appendPluginRecord` experimental: only packages under its own
 * experimental tree may call it, and its brand check requires the exact
 * `Session` module instance that created the session. The harness and a
 * linked plugin resolve different `@deepseek-ai/dsh-session` copies (the
 * profile installs its own tree), so the call throws `Receiver must be an
 * instance of class Session` on real sessions. `Session.append` cannot
 * replace it either: an unknown non-ignorable type makes the persistence
 * validator reject the whole log on resume. A sidecar keeps the audit data
 * without touching the session format or the model surface; it loses
 * fork/resume carry-over, which diagnostics do not need.
 */
export interface MemoryInjectTraceEntry {
  readonly kind: 'inject';
  readonly trace: MemoryInjectTrace;
}

export interface MemoryInjectReplaceTraceEntry {
  readonly kind: 'replace';
  readonly trace: MemoryInjectReplaceTrace;
}

export type MemoryInjectTraceRecord = MemoryInjectTraceEntry | MemoryInjectReplaceTraceEntry;

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'memory-inject': {
      kind: 'memory-inject';
    } & ContextFormed;
  }
}
