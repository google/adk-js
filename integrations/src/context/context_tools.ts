/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {BaseTool, BaseToolset, Context, FunctionTool} from '@google/adk';
import {z} from 'zod';

const DEFAULT_SEARCH_URL = 'https://api.context.dev/v1/search';
const DEFAULT_SCRAPE_URL = 'https://api.context.dev/v1/web/scrape';
const DEFAULT_TIMEOUT_MS = 30_000;

/** Configuration options for Context.dev tools. */
export interface ContextToolOptions {
  /** Context.dev API key. Defaults to `CONTEXT_DEV_API_KEY` or `CONTEXT_API_KEY`. */
  apiKey?: string;
  /** Optional custom search endpoint URL. */
  searchUrl?: string;
  /** Optional custom scrape endpoint URL. */
  scrapeUrl?: string;
  /** Request timeout in milliseconds. Defaults to 30_000. */
  timeoutMs?: number;
  /** Optional fetch implementation for testing or custom transports. */
  fetchImpl?: typeof fetch;
}

function resolveApiKey(explicitKey?: string): string {
  const key =
    explicitKey?.trim() ||
    process.env['CONTEXT_DEV_API_KEY']?.trim() ||
    process.env['CONTEXT_API_KEY']?.trim();
  if (!key) {
    throw new Error(
      'Context.dev API key is not set. Provide apiKey or set CONTEXT_DEV_API_KEY.',
    );
  }
  return key;
}

async function postContextJson<T>(
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<T> {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`Context.dev request failed with HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

interface ContextSearchApiResponse {
  results?: Array<{
    url?: string;
    title?: string;
    description?: string;
    published_at?: string;
    highlights?: string[];
  }>;
  next_cursor?: string | null;
}

interface ContextScrapeApiResponse {
  url?: string;
  metadata?: {title?: string};
  markdown?: {success?: boolean; data?: string; message?: string};
}

/**
 * Creates a {@link FunctionTool} that searches the web, news, or scholarly papers via Context.dev.
 */
export function createContextSearchTool(options: ContextToolOptions = {}) {
  const searchUrl = options.searchUrl ?? DEFAULT_SEARCH_URL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  return new FunctionTool({
    name: 'context_web_search',
    description:
      'Search the web, news, or scholarly papers using Context.dev and return ranked results with titles, URLs, and snippets.',
    parameters: z.object({
      query: z.string().min(1).max(500).describe('The search query.'),
      index: z
        .enum(['web', 'news', 'scholar'])
        .optional()
        .describe('Context.dev index to search. Defaults to "web".'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe('Maximum number of results to return (1-100).'),
      includeDomains: z
        .array(z.string())
        .max(100)
        .optional()
        .describe('Optional list of domains to restrict search results to.'),
    }),
    execute: async ({query, index, limit, includeDomains}) => {
      const apiKey = resolveApiKey(options.apiKey);
      const indexCfg: Record<string, unknown> = {id: index ?? 'web'};
      if (includeDomains && includeDomains.length > 0 && indexCfg['id'] !== 'scholar') {
        indexCfg['includeDomains'] = includeDomains;
      }
      const data = await postContextJson<ContextSearchApiResponse>(
        searchUrl,
        apiKey,
        {
          query,
          index: indexCfg,
          limit: limit ?? 10,
        },
        timeoutMs,
        fetchImpl,
      );
      return {
        results: (data.results ?? []).map((r) => ({
          title: r.title ?? r.url ?? '',
          url: r.url ?? '',
          snippet:
            r.highlights && r.highlights.length > 0
              ? r.highlights.join('\n')
              : (r.description ?? ''),
          ...(r.published_at ? {publishedAt: r.published_at} : {}),
        })),
        nextCursor: data.next_cursor ?? null,
      };
    },
  });
}

/**
 * Creates a {@link FunctionTool} that extracts clean Markdown from a URL via Context.dev.
 */
export function createContextScrapeTool(options: ContextToolOptions = {}) {
  const scrapeUrl = options.scrapeUrl ?? DEFAULT_SCRAPE_URL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  return new FunctionTool({
    name: 'context_web_scrape',
    description:
      'Scrape a web page URL via Context.dev and return its clean Markdown content and title.',
    parameters: z.object({
      url: z.string().url().describe('The public HTTP or HTTPS URL to scrape.'),
      mainContentOnly: z
        .boolean()
        .optional()
        .describe('Whether to extract only main page content. Defaults to true.'),
    }),
    execute: async ({url, mainContentOnly}) => {
      const apiKey = resolveApiKey(options.apiKey);
      const data = await postContextJson<ContextScrapeApiResponse>(
        scrapeUrl,
        apiKey,
        {
          url,
          formats: {markdown: true},
          sharedParams: {mainContentOnly: mainContentOnly ?? true},
        },
        timeoutMs,
        fetchImpl,
      );
      if (data.markdown?.success === false) {
        throw new Error(
          data.markdown.message ?? 'Context.dev failed to scrape URL.',
        );
      }
      return {
        url: data.url ?? url,
        title: data.metadata?.title ?? '',
        markdown: data.markdown?.data ?? '',
      };
    },
  });
}

/**
 * A {@link BaseToolset} bundling Context.dev web search and Markdown scraping tools.
 */
export class ContextToolset extends BaseToolset {
  private readonly tools: BaseTool[];

  constructor(options: ContextToolOptions = {}) {
    super([]);
    this.tools = [
      createContextSearchTool(options),
      createContextScrapeTool(options),
    ];
  }

  override async getTools(_context?: Context): Promise<BaseTool[]> {
    return this.tools;
  }

  override async close(): Promise<void> {}
}
