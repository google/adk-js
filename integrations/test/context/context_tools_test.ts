/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Context} from '@google/adk';
import {describe, expect, it, vi} from 'vitest';

import {
  ContextToolset,
  createContextScrapeTool,
  createContextSearchTool,
} from '../../src/context/context_tools.js';

describe('Context.dev tools', () => {
  const emptyContext = {} as Context;

  it('searches via Context.dev and normalizes results', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        results: [
          {
            url: 'https://docs.context.dev/search/web',
            title: 'Search the web',
            description: 'Find web pages.',
            published_at: '2026-12-15T00:00:00Z',
          },
          {
            url: 'https://stripe.com/docs/webhooks',
            title: 'Webhooks',
            highlights: ['Verify webhook signatures', 'Handle retries'],
          },
        ],
        next_cursor: null,
      }),
    });

    const tool = createContextSearchTool({
      apiKey: 'ctxt-test-key',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const out = (await tool.runAsync({
      args: {
        query: 'webhook verification',
        index: 'web',
        limit: 5,
        includeDomains: ['stripe.com'],
      },
      toolContext: emptyContext,
    })) as {results: Array<{title: string; url: string; snippet: string}>};

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.context.dev/v1/search');
    expect((init.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer ctxt-test-key',
    );
    expect(JSON.parse(init.body as string)).toEqual({
      query: 'webhook verification',
      index: {id: 'web', includeDomains: ['stripe.com']},
      limit: 5,
    });
    expect(out.results[0]).toEqual({
      title: 'Search the web',
      url: 'https://docs.context.dev/search/web',
      snippet: 'Find web pages.',
      publishedAt: '2026-12-15T00:00:00Z',
    });
    expect(out.results[1]?.snippet).toBe(
      'Verify webhook signatures\nHandle retries',
    );
  });

  it('scrapes a URL into Markdown via Context.dev', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        url: 'https://example.com',
        metadata: {title: 'Example Domain'},
        markdown: {success: true, data: '# Example Domain'},
      }),
    });

    const tool = createContextScrapeTool({
      apiKey: 'ctxt-test-key',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const out = await tool.runAsync({
      args: {url: 'https://example.com'},
      toolContext: emptyContext,
    });

    expect(out).toEqual({
      url: 'https://example.com',
      title: 'Example Domain',
      markdown: '# Example Domain',
    });
  });

  it('throws a clear error when no API key is configured', async () => {
    const prevDev = process.env['CONTEXT_DEV_API_KEY'];
    const prev = process.env['CONTEXT_API_KEY'];
    delete process.env['CONTEXT_DEV_API_KEY'];
    delete process.env['CONTEXT_API_KEY'];
    try {
      const tool = createContextSearchTool();
      await expect(
        tool.runAsync({args: {query: 'test'}, toolContext: emptyContext}),
      ).rejects.toThrow(/CONTEXT_DEV_API_KEY/);
    } finally {
      if (prevDev !== undefined) process.env['CONTEXT_DEV_API_KEY'] = prevDev;
      if (prev !== undefined) process.env['CONTEXT_API_KEY'] = prev;
    }
  });

  it('exposes both search and scrape tools from ContextToolset', async () => {
    const toolset = new ContextToolset({apiKey: 'ctxt-test-key'});
    const tools = await toolset.getTools();
    expect(tools.map((t) => t.name)).toEqual([
      'context_web_search',
      'context_web_scrape',
    ]);
  });
});
