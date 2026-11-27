import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-tools';
import { createFileReadTool } from './file-read.js';
import { createMemoryNoteTool } from './memory-note.js';
import type { ToolOptions } from './options.js';
import { ToolPolicy } from './permissions.js';
import { createWebSearchTool } from './web-search.js';

export const name = 'marvis-tools';
export const inject = ['tools'];

export interface Config {
  /** Directory for `notes.jsonl` and `tool-audit.jsonl`; defaults to `<cwd>/data/marvis`. */
  readonly dataDir?: string;
  /** `file_read` confinement root; defaults to the process working directory. */
  readonly workspaceRoot?: string;
  /** `web_search` endpoint; defaults to DuckDuckGo's Instant Answer API. */
  readonly webSearchEndpoint?: string;
}

/**
 * Register the three permission-labelled tools.
 *
 * L2/L3 go through `ctx.approval` (dsh-user-approval); compositions without
 * that service fail those calls closed. L1 reads only write the local audit log.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const options = resolveOptions(config);
  const policy = new ToolPolicy(ctx, {
    auditDir: options.dataDir,
    logger: { warn: (message) => ctx.logger.warn(message) },
  });

  ctx.tools.register(createFileReadTool(options, policy));
  ctx.tools.register(createMemoryNoteTool(options, policy));
  ctx.tools.register(createWebSearchTool(options, policy));
}

export function resolveOptions(config: Config): ToolOptions {
  const dataDir = nonEmpty(config.dataDir, 'dataDir') ?? path.join(process.cwd(), 'data', 'marvis');
  const workspaceRoot = nonEmpty(config.workspaceRoot, 'workspaceRoot') ?? process.cwd();
  const webSearchEndpoint =
    nonEmpty(config.webSearchEndpoint, 'webSearchEndpoint') ?? 'https://api.duckduckgo.com/';
  return { dataDir, workspaceRoot, webSearchEndpoint, fetchImpl: fetch };
}

function nonEmpty(value: string | undefined, name: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`marvis-tools: ${name} must be a non-empty string`);
  }
  return value;
}
