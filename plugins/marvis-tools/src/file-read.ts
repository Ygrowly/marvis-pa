import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools';
import type { ToolOptions } from './options.js';
import type { ToolPolicy } from './permissions.js';

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 2_000;
const MAX_BYTES = 100_000;

interface FileReadInput {
  readonly filePath: string;
  readonly offset: number;
  readonly limit: number;
}

export function parseFileReadArgs(args: {
  file_path: string;
  offset?: number;
  limit?: number;
}): FileReadInput {
  if (typeof args.file_path !== 'string' || args.file_path.trim().length === 0) {
    throw new ToolArgsError(['file_path must be a non-empty string']);
  }
  const offset = args.offset === undefined ? 1 : positiveInteger(args.offset, 'offset');
  const limit = args.limit === undefined ? DEFAULT_LIMIT : positiveInteger(args.limit, 'limit');
  if (limit > MAX_LIMIT) {
    throw new ToolArgsError([`limit must be less than or equal to ${MAX_LIMIT}`]);
  }
  return { filePath: args.file_path, offset, limit };
}

/** Resolve inside the workspace root; symlinks may not escape it either. */
export function resolveWorkspacePath(workspaceRoot: string, filePath: string): string {
  const root = realpathSync(workspaceRoot);
  const target = path.resolve(root, filePath);
  assertInside(root, target);
  const real = realpathSync(target);
  assertInside(root, real);
  return real;
}

export function createFileReadTool(options: ToolOptions, policy: ToolPolicy) {
  return defineTool({
    name: 'file_read',
    description:
      'Read a UTF-8 text file from the workspace and return line-numbered content. Use offset and limit for large files.',
    parameters: {
      file_path: {
        type: 'string',
        required: true,
        description: 'Path relative to the workspace root, or an absolute path inside it.',
      },
      offset: { type: 'number', description: '1-based first line to return. Defaults to 1.' },
      limit: {
        type: 'number',
        description: `Maximum lines to return. Defaults to ${DEFAULT_LIMIT}, capped at ${MAX_LIMIT}.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          offset: { type: 'integer', required: true },
          lines: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                number: { type: 'integer', required: true },
                text: { type: 'string', required: true },
              },
            },
          },
          totalLines: { type: 'integer', required: true },
          truncatedByBytes: { type: 'boolean' },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: formatRead(
            value.path,
            value.offset,
            value.lines,
            value.totalLines,
            value.truncatedByBytes === true,
          ),
        },
      ],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = parseFileReadArgs(args);
      await policy.authorize('file_read', 'L1', exec, input.filePath);

      const file = resolveWorkspacePath(options.workspaceRoot, input.filePath);
      if (!statSync(file).isFile()) {
        throw new Error(`cannot read "${input.filePath}": not a regular file`);
      }
      const content = readFileSync(file, 'utf8');
      const allLines = content.split(/\r?\n/);
      if (allLines.at(-1) === '') {
        allLines.pop();
      }
      const start = Math.min(input.offset - 1, allLines.length);
      const window: { number: number; text: string }[] = [];
      let bytes = 0;
      let truncatedByBytes = false;
      for (let index = start; index < allLines.length && window.length < input.limit; index += 1) {
        const text = allLines[index] ?? '';
        const size = Buffer.byteLength(text, 'utf8') + 1;
        if (bytes + size > MAX_BYTES) {
          truncatedByBytes = true;
          break;
        }
        bytes += size;
        window.push({ number: index + 1, text });
      }

      return {
        path: file,
        offset: start + 1,
        lines: window,
        totalLines: allLines.length,
        ...(truncatedByBytes ? { truncatedByBytes: true } : {}),
      };
    },
  });
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new ToolArgsError([`${name} must be a positive integer`]);
  }
  return value;
}

function assertInside(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
    return;
  }
  throw new ToolArgsError(['file_path must stay inside the workspace root']);
}

function formatRead(
  file: string,
  offset: number,
  lines: readonly { number: number; text: string }[],
  totalLines: number,
  truncated: boolean,
): string {
  const header = `${file} (lines ${offset}-${offset + Math.max(0, lines.length - 1)} of ${totalLines})`;
  const body = lines.map((line) => `${line.number}\t${line.text}`).join('\n');
  return truncated ? `${header}\n${body}\n[truncated by byte cap]` : `${header}\n${body}`;
}
