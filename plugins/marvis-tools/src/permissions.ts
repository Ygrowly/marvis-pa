import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-user-approval';

/**
 * Three-level tool policy (ARCHITECTURE.md §5).
 *
 * L1 reads run automatically and are logged. L2 writes and L3 external actions
 * go through the dsh approval seam; when no approval service is mounted the
 * call fails closed instead of running unapproved.
 */
export type ToolLevel = 'L1' | 'L2' | 'L3';

export type ToolDecision =
  | 'allowed'
  | 'rejected'
  | 'cancelled'
  | 'unavailable'
  | 'no-approval-service';

/** The tool refused to run; the message names the level so the model can adapt. */
export class ToolPermissionError extends Error {
  readonly code = 'PERMISSION_DENIED';

  constructor(
    readonly toolName: string,
    readonly level: ToolLevel,
    readonly outcome: ToolDecision,
  ) {
    super(
      outcome === 'no-approval-service'
        ? `${toolName} requires ${level} approval, but this composition mounts no approval service; the call was not executed`
        : `${toolName} requires ${level} approval; the request was ${outcome}`,
    );
    this.name = 'ToolPermissionError';
  }
}

export interface ToolPolicyOptions {
  /** Directory for `tool-audit.jsonl`; created on first write. */
  readonly auditDir: string;
  readonly logger?: { warn(message: string): void };
}

export interface AuditRecord {
  readonly time: number;
  readonly tool: string;
  readonly level: ToolLevel;
  readonly decision: ToolDecision;
  readonly sessionId?: string;
  readonly detail?: string;
}

/** One decision per tool call: audit first, then allow or throw. */
export class ToolPolicy {
  constructor(
    private readonly ctx: Context,
    private readonly options: ToolPolicyOptions,
  ) {}

  async authorize(
    toolName: string,
    level: ToolLevel,
    exec: Pick<ToolExecution, 'agent' | 'callId' | 'signal'>,
    detail?: string,
  ): Promise<void> {
    if (level === 'L1') {
      this.audit(toolName, level, 'allowed', exec, detail);
      return;
    }

    const approval = this.ctx.get('approval');
    if (approval === undefined || exec.agent === undefined) {
      this.audit(toolName, level, 'no-approval-service', exec, detail);
      throw new ToolPermissionError(toolName, level, 'no-approval-service');
    }

    const outcome = await approval.request({
      agent: exec.agent,
      toolName,
      callId: exec.callId,
      reason: `${level} ${toolName}${detail === undefined ? '' : `: ${detail}`}`,
      signal: exec.signal,
    });
    if (outcome === 'allowed-once') {
      this.audit(toolName, level, 'allowed', exec, detail);
      return;
    }

    const decision: ToolDecision = outcome === 'cancelled' ? 'cancelled' : outcome;
    this.audit(toolName, level, decision, exec, detail);
    throw new ToolPermissionError(toolName, level, decision);
  }

  private audit(
    tool: string,
    level: ToolLevel,
    decision: ToolDecision,
    exec: Pick<ToolExecution, 'agent'>,
    detail: string | undefined,
  ): void {
    const agent = exec.agent as { session?: { id?: unknown } } | undefined;
    const record: AuditRecord = {
      time: Date.now(),
      tool,
      level,
      decision,
      ...(typeof agent?.session?.id === 'string' ? { sessionId: agent.session.id } : {}),
      ...(detail === undefined ? {} : { detail }),
    };
    try {
      mkdirSync(this.options.auditDir, { recursive: true });
      appendFileSync(
        path.join(this.options.auditDir, 'tool-audit.jsonl'),
        `${JSON.stringify(record)}\n`,
        'utf8',
      );
    } catch (error) {
      this.options.logger?.warn(
        `marvis-tools: audit write failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
