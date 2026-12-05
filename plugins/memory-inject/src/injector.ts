import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent';
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm';
import {
  appendPluginRecord,
  type Session,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session';
import { type MemoryInjectDirective, takeMemoryInjectDirective } from './directive.js';
import {
  MEMORY_INJECT_RECORD_TYPE,
  MEMORY_INJECT_REPLACE_RECORD_TYPE,
  type MemoryInjectReplaceTrace,
  type MemoryInjectTrace,
} from './events.js';

export interface MemoryInjectLogger {
  warn(message: string): void;
}

/** Writes the durable trace; overridable so tests do not need a live Session. */
export type AppendMemoryInjectTrace = (session: Session, trace: MemoryInjectTrace) => void;
export type AppendMemoryInjectReplaceTrace = (
  session: Session,
  trace: MemoryInjectReplaceTrace,
) => void;

export interface MemoryInjectorOptions {
  readonly directivesDir?: string;
  readonly now: () => number;
  readonly logger?: MemoryInjectLogger;
  readonly appendTrace?: AppendMemoryInjectTrace;
  readonly appendReplaceTrace?: AppendMemoryInjectReplaceTrace;
}

/** Subset of the `agent/pre-step` payload this plugin reads. */
export interface PreStepPayload {
  readonly agent: Agent;
  /** Messages claimed for this step, before runtime context is projected in. */
  readonly messages: readonly UserMessage[];
  readonly step: number;
  readonly signal: AbortSignal;
}

/**
 * Deliver the gateway-computed memory block into the turn's first step.
 *
 * Pre-step is a waterfall: replacing `messages` is the only way to put context
 * into the model request this step. `agent.inject()` would land in a later
 * step and can miss the current request entirely. The injected user message
 * carries `source.kind='memory-inject'`, so extraction never reads it as the
 * user's own words.
 */
export class MemoryInjector {
  constructor(private readonly options: MemoryInjectorOptions) {}

  async onPreStep(
    payload: PreStepPayload,
    next: () => Promise<PreStepDecision>,
  ): Promise<PreStepDecision> {
    const decision = await next();
    if (decision.kind === 'reject' || payload.signal.aborted || payload.step !== 1) {
      return decision;
    }
    // Only a step that actually claimed a user message gets the block.
    // `decision.messages` cannot be used here: a wake-only turn still projects
    // runtime context into the step, so it is non-empty without user input.
    // A skipped claim leaves the directive for the gateway's cleanup.
    if (!payload.messages.some((message) => message.source.kind === 'user')) {
      return decision;
    }

    const directive = takeMemoryInjectDirective(
      this.options.directivesDir,
      payload.agent.session.id,
      this.options.now(),
    );
    if (directive === null) {
      return decision;
    }

    // Rewrite old blocks even when this turn has no new block: a stale fact
    // must disappear from the request even if retrieval now returns nothing.
    this.applyReplacements(payload.agent.session, directive);
    if (directive.block.trim().length === 0) {
      return decision;
    }

    const message = createUserMessage({
      content: [{ type: 'text', text: directive.block }],
      source: { kind: 'memory-inject', form: 'notice', summary: 'memory block' },
    });
    try {
      this.appendTrace(payload.agent.session, {
        turn_id: directive.turnId,
        message_id: message.id,
        scenario: directive.scenario,
        profile: directive.profile,
        memory_ids: directive.memoryIds,
        scores: directive.scores,
        tokens: directive.tokens,
        result: directive.result,
      });
    } catch (error) {
      // The trace is diagnostics; losing it must not lose the injection.
      this.options.logger?.warn(`memory-inject: trace append failed (${errorMessage(error)})`);
    }

    return { ...decision, messages: [message, ...decision.messages] };
  }

  /**
   * Replace old blocks through the core surface op. The log keeps the original
   * event; replay folds the replacement without needing this plugin.
   */
  private applyReplacements(session: Session, directive: MemoryInjectDirective): void {
    for (const replacement of directive.replacements) {
      try {
        const seq = SessionSeq(replacement.seq);
        if (!session.surface.nodes.includes(seq)) {
          this.options.logger?.warn(
            `memory-inject: replacement seq not on surface (${replacement.seq})`,
          );
          continue;
        }
        const [original] = session.snapshotEvents(
          SessionLogOffset(replacement.seq),
          SessionLogOffset(replacement.seq + 1),
        );
        if (
          original === undefined ||
          original.type !== 'user/message' ||
          original.data.id !== replacement.messageId ||
          original.data.source.kind !== 'memory-inject'
        ) {
          this.options.logger?.warn(
            `memory-inject: replacement target mismatch (${replacement.seq})`,
          );
          continue;
        }

        const message = createUserMessage({
          content: [{ type: 'text', text: replacement.block }],
          source: { kind: 'memory-inject', form: 'notice', summary: 'memory block update' },
        });
        const event = session.append('user/message', message, {
          surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
          sourceEventSeqs: [seq],
        });
        try {
          this.appendReplaceTrace(session, {
            turn_id: directive.turnId,
            replaced_message_id: replacement.messageId,
            replacement_message_id: event.data.id,
            replaced_seq: replacement.seq,
            memory_ids: replacement.memoryIds,
            stale_ids: replacement.staleIds,
            result: 'replaced',
          });
        } catch (error) {
          this.options.logger?.warn(
            `memory-inject: replacement trace append failed (${errorMessage(error)})`,
          );
        }
      } catch (error) {
        // A failed rewrite must keep the turn alive; the old block stays.
        this.options.logger?.warn(`memory-inject: replacement failed (${errorMessage(error)})`);
      }
    }
  }

  private appendTrace(session: Session, trace: MemoryInjectTrace): void {
    if (this.options.appendTrace !== undefined) {
      this.options.appendTrace(session, trace);
      return;
    }
    appendPluginRecord(session, MEMORY_INJECT_RECORD_TYPE, trace);
  }

  private appendReplaceTrace(session: Session, trace: MemoryInjectReplaceTrace): void {
    if (this.options.appendReplaceTrace !== undefined) {
      this.options.appendReplaceTrace(session, trace);
      return;
    }
    appendPluginRecord(session, MEMORY_INJECT_REPLACE_RECORD_TYPE, trace);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
