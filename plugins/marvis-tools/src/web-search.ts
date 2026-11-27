import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools';
import type { ToolOptions } from './options.js';
import type { ToolPolicy } from './permissions.js';

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 10;
const TIMEOUT_MS = 10_000;

interface SearchResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export function createWebSearchTool(options: ToolOptions, policy: ToolPolicy) {
  return defineTool({
    name: 'web_search',
    description:
      'Search the public web and return a short list of results. This action leaves the local machine and requires approval.',
    parameters: {
      query: { type: 'string', required: true, description: 'Search query.' },
      limit: {
        type: 'number',
        description: `Maximum results. Defaults to ${DEFAULT_LIMIT}, capped at ${MAX_LIMIT}.`,
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', required: true },
          results: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                title: { type: 'string', required: true },
                url: { type: 'string', required: true },
                snippet: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text:
            value.results.length === 0
              ? `No results for "${value.query}".`
              : value.results
                  .map(
                    (result, index) =>
                      `${index + 1}. ${result.title}\n   ${result.url}\n   ${result.snippet}`,
                  )
                  .join('\n'),
        },
      ],
    },
    async execute(args, exec) {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (query.length === 0) {
        throw new ToolArgsError(['query must be a non-empty string']);
      }
      const limit = parseLimit(args.limit);
      await policy.authorize('web_search', 'L3', exec, `search "${query.slice(0, 60)}"`);

      const url = new URL(options.webSearchEndpoint);
      url.searchParams.set('q', query);
      url.searchParams.set('format', 'json');
      url.searchParams.set('no_html', '1');

      const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(TIMEOUT_MS)]);
      const response = await options.fetchImpl(url, { signal });
      if (!response.ok) {
        throw new Error(`web_search: endpoint returned HTTP ${response.status}`);
      }
      const results = parseInstantAnswer(await response.json(), limit);
      return { query, results };
    },
  });
}

function parseLimit(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_LIMIT;
  }
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw new ToolArgsError([`limit must be an integer between 1 and ${MAX_LIMIT}`]);
  }
  return value;
}

function parseInstantAnswer(body: unknown, limit: number): SearchResult[] {
  const record = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const results: SearchResult[] = [];
  const abstract = typeof record.AbstractText === 'string' ? record.AbstractText : '';
  const abstractUrl = typeof record.AbstractURL === 'string' ? record.AbstractURL : '';
  if (abstract.length > 0) {
    results.push({
      title:
        typeof record.Heading === 'string' && record.Heading.length > 0
          ? record.Heading
          : 'Summary',
      url: abstractUrl,
      snippet: abstract,
    });
  }

  for (const topic of flattenTopics(record.RelatedTopics)) {
    if (results.length >= limit) {
      break;
    }
    const text = typeof topic.Text === 'string' ? topic.Text : '';
    const firstUrl = typeof topic.FirstURL === 'string' ? topic.FirstURL : '';
    if (text.length > 0 && firstUrl.length > 0) {
      const [title, ...rest] = text.split(' - ');
      results.push({
        title: title ?? text,
        url: firstUrl,
        snippet: rest.join(' - ') || text,
      });
    }
  }
  return results.slice(0, limit);
}

function flattenTopics(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const flat: Record<string, unknown>[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (Array.isArray(record.Topics)) {
      flat.push(...flattenTopics(record.Topics));
    } else {
      flat.push(record);
    }
  }
  return flat;
}
