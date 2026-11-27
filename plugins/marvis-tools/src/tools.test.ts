import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileReadTool } from './file-read.js';
import { createMemoryNoteTool } from './memory-note.js';
import type { ToolOptions } from './options.js';
import { ToolPolicy } from './permissions.js';
import { apply } from './plugin.js';
import { createWebSearchTool } from './web-search.js';

function exec(): ToolRunContext {
  return {
    agent: { session: { id: 'sess-1' } },
    callId: 'call-1',
    signal: new AbortController().signal,
  } as unknown as ToolRunContext;
}

function context(approval?: { request: (request: unknown) => Promise<string> }): Context {
  return {
    get: (name: string) => (name === 'approval' ? approval : undefined),
  } as unknown as Context;
}

describe('marvis tools', () => {
  let root: string;
  let options: ToolOptions;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'marvis-tools-'));
    mkdirSync(path.join(root, 'workspace'), { recursive: true });
    options = {
      dataDir: path.join(root, 'data'),
      workspaceRoot: path.join(root, 'workspace'),
      webSearchEndpoint: 'https://search.test/',
      fetchImpl: fetch,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function allowAll(): ToolPolicy {
    return new ToolPolicy(context({ request: async () => 'allowed-once' }), {
      auditDir: options.dataDir,
    });
  }

  it('reads a line window inside the workspace', async () => {
    writeFileSync(path.join(options.workspaceRoot, 'a.txt'), 'one\ntwo\nthree\n');
    const tool = createFileReadTool(options, allowAll());

    const value = (await tool.execute({ file_path: 'a.txt', offset: 2, limit: 1 }, exec())) as {
      lines: { number: number; text: string }[];
      totalLines: number;
      offset: number;
    };
    expect(value.lines).toEqual([{ number: 2, text: 'two' }]);
    expect(value.totalLines).toBe(3);
    expect(value.offset).toBe(2);
  });

  it('rejects paths outside the workspace', async () => {
    writeFileSync(path.join(root, 'outside.txt'), 'secret');
    const tool = createFileReadTool(options, allowAll());

    await expect(tool.execute({ file_path: '../outside.txt' }, exec())).rejects.toThrow(
      'inside the workspace root',
    );
  });

  it('refuses memory_note when no approval service is mounted', async () => {
    const tool = createMemoryNoteTool(
      options,
      new ToolPolicy(context(), { auditDir: options.dataDir }),
    );

    await expect(tool.execute({ text: 'remember this' }, exec())).rejects.toThrow(
      'mounts no approval service',
    );
    expect(existsSync(path.join(options.dataDir, 'notes.jsonl'))).toBe(false);
  });

  it('appends an approved memory note', async () => {
    const tool = createMemoryNoteTool(options, allowAll());

    const value = (await tool.execute(
      { text: 'prefers dark mode', tags: 'preference' },
      exec(),
    )) as { id: string };

    expect(value.id).toMatch(/^note-/);
    const record = JSON.parse(
      readFileSync(path.join(options.dataDir, 'notes.jsonl'), 'utf8').trim(),
    );
    expect(record).toMatchObject({ id: value.id, text: 'prefers dark mode', tags: ['preference'] });
  });

  it('does not call the network for web_search without approval', async () => {
    let called = 0;
    const tool = createWebSearchTool(
      {
        ...options,
        fetchImpl: (async () => {
          called += 1;
          return new Response('{}');
        }) as typeof fetch,
      },
      new ToolPolicy(context(), { auditDir: options.dataDir }),
    );

    await expect(tool.execute({ query: 'dsh' }, exec())).rejects.toThrow('approval');
    expect(called).toBe(0);
  });

  it('searches through the configured endpoint when approved', async () => {
    const urls: string[] = [];
    const tool = createWebSearchTool(
      {
        ...options,
        fetchImpl: (async (input: URL | string) => {
          urls.push(String(input));
          return new Response(
            JSON.stringify({
              Heading: 'Dsh',
              AbstractText: 'DeepSeek Harness',
              AbstractURL: 'https://example.test/dsh',
              RelatedTopics: [
                { Text: 'Docs - official docs', FirstURL: 'https://example.test/docs' },
                { Topics: [{ Text: 'More - nested', FirstURL: 'https://example.test/more' }] },
              ],
            }),
            { status: 200 },
          );
        }) as typeof fetch,
      },
      allowAll(),
    );

    const value = (await tool.execute({ query: 'dsh', limit: 2 }, exec())) as {
      results: unknown[];
    };

    expect(urls[0]).toContain('https://search.test/?q=dsh');
    expect(value.results).toEqual([
      { title: 'Dsh', url: 'https://example.test/dsh', snippet: 'DeepSeek Harness' },
      { title: 'Docs', url: 'https://example.test/docs', snippet: 'official docs' },
    ]);
  });

  it('registers the three tools with their levels', () => {
    const names: string[] = [];
    const ctx = {
      get: () => undefined,
      logger: { warn: () => {} },
      tools: {
        register: (definition: { name: string }) => {
          names.push(definition.name);
          return () => {};
        },
      },
    } as unknown as Context;

    apply(ctx, { dataDir: options.dataDir, workspaceRoot: options.workspaceRoot });

    expect(names).toEqual(['file_read', 'memory_note', 'web_search']);
  });
});
