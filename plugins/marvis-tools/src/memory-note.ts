import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools';
import type { ToolOptions } from './options.js';
import type { ToolPolicy } from './permissions.js';

const MAX_TEXT_CHARS = 5_000;
const MAX_TAGS_CHARS = 200;

export function createMemoryNoteTool(options: ToolOptions, policy: ToolPolicy) {
  return defineTool({
    name: 'memory_note',
    description:
      'Append one durable note to the local memory inbox. Use it when the user asks you to remember something; do not store secrets.',
    parameters: {
      text: {
        type: 'string',
        required: true,
        description: `The note to remember (at most ${MAX_TEXT_CHARS} characters).`,
      },
      tags: {
        type: 'string',
        description: 'Optional comma-separated tags, e.g. "preference,project".',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          createdAt: { type: 'string', required: true },
          path: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: `Saved memory note ${value.id} to ${value.path}` },
      ],
    },
    async execute(args, exec) {
      const text = typeof args.text === 'string' ? args.text.trim() : '';
      if (text.length === 0) {
        throw new ToolArgsError(['text must be a non-empty string']);
      }
      if (text.length > MAX_TEXT_CHARS) {
        throw new ToolArgsError([`text must be at most ${MAX_TEXT_CHARS} characters`]);
      }
      const tags = typeof args.tags === 'string' ? args.tags.trim() : '';
      if (tags.length > MAX_TAGS_CHARS) {
        throw new ToolArgsError([`tags must be at most ${MAX_TAGS_CHARS} characters`]);
      }

      await policy.authorize('memory_note', 'L2', exec, `append ${text.length} chars`);

      const createdAt = new Date().toISOString();
      const id = `note-${randomUUID()}`;
      const file = path.join(options.dataDir, 'notes.jsonl');
      mkdirSync(options.dataDir, { recursive: true });
      appendFileSync(
        file,
        `${JSON.stringify({
          id,
          text,
          tags:
            tags.length === 0
              ? []
              : tags
                  .split(',')
                  .map((tag) => tag.trim())
                  .filter(Boolean),
          createdAt,
        })}\n`,
        'utf8',
      );

      return { id, createdAt, path: file };
    },
  });
}
