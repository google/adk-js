/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CacheMetadata,
  CONTENT_REQUEST_PROCESSOR,
  CONTEXT_CACHE_REQUEST_PROCESSOR,
  type ContextCacheConfig,
  ContextCacheRequestProcessor,
  createCacheMetadata,
  createContextCacheConfig,
  createEvent,
  createSession,
  type Event,
  InvocationContext,
  isContextCacheRequestProcessor,
  LlmAgent,
  type LlmRequest,
  PluginManager,
} from '@google/adk';
import {describe, expect, it} from 'vitest';

const DEFAULT_CACHE_CONFIG = createContextCacheConfig({
  cacheIntervals: 10,
  ttlSeconds: 1800,
  minTokens: 1024,
});

function createContext(options: {
  agent?: LlmAgent;
  contextCacheConfig?: ContextCacheConfig;
  events?: Event[];
  invocationId?: string;
}): InvocationContext {
  return new InvocationContext({
    invocationId: options.invocationId ?? 'inv-current',
    agent: options.agent,
    contextCacheConfig: options.contextCacheConfig,
    session: createSession({
      id: 'sess-cache',
      appName: 'cache-app',
      userId: 'user-1',
      events: options.events ?? [],
    }),
    pluginManager: new PluginManager([]),
  });
}

function createRequest(): LlmRequest {
  return {
    model: 'gemini-flash-latest',
    contents: [{role: 'user', parts: [{text: 'Hello'}]}],
    toolsDict: {},
    liveConnectConfig: {},
  };
}

function buildActiveMetadata(
  options: {
    invocationsUsed?: number;
    cacheId?: string;
    contentsCount?: number;
  } = {},
): CacheMetadata {
  const nowMs = 1_700_000_000_000;
  return createCacheMetadata({
    cacheName: `projects/test/locations/us-central1/cachedContents/${options.cacheId ?? 'cache-1'}`,
    expireTime: nowMs + 1_800_000,
    fingerprint: 'abcdef1234567890',
    invocationsUsed: options.invocationsUsed ?? 1,
    contentsCount: options.contentsCount ?? 3,
    createdAt: nowMs - 600_000,
  });
}

async function runProcessor(
  processor: ContextCacheRequestProcessor,
  invocationContext: InvocationContext,
  llmRequest: LlmRequest,
): Promise<Event[]> {
  const emitted: Event[] = [];
  for await (const event of processor.runAsync(invocationContext, llmRequest)) {
    emitted.push(event);
  }
  return emitted;
}

describe('ContextCacheRequestProcessor', () => {
  const processor = new ContextCacheRequestProcessor();

  it('identifies ContextCacheRequestProcessor instances with isContextCacheRequestProcessor', () => {
    expect(isContextCacheRequestProcessor(processor)).toBe(true);
    expect(
      isContextCacheRequestProcessor(CONTEXT_CACHE_REQUEST_PROCESSOR),
    ).toBe(true);
    expect(isContextCacheRequestProcessor(CONTENT_REQUEST_PROCESSOR)).toBe(
      false,
    );
    expect(isContextCacheRequestProcessor(null)).toBe(false);
    expect(isContextCacheRequestProcessor(undefined)).toBe(false);
    expect(isContextCacheRequestProcessor({})).toBe(false);
  });

  it('skips cache setup when invocation context has no contextCacheConfig', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const ctx = createContext({agent});
    const request = createRequest();

    const emitted = await runProcessor(processor, ctx, request);

    expect(emitted).toEqual([]);
    expect(request.cacheConfig).toBeUndefined();
    expect(request.cacheMetadata).toBeUndefined();
    expect(request.cacheableContentsTokenCount).toBeUndefined();
  });

  it('sets cacheConfig without metadata when session has no events', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
    });
    const request = createRequest();

    const emitted = await runProcessor(processor, ctx, request);

    expect(emitted).toEqual([]);
    expect(request.cacheConfig).toEqual(DEFAULT_CACHE_CONFIG);
    expect(request.cacheMetadata).toBeUndefined();
    expect(request.cacheableContentsTokenCount).toBeUndefined();
  });

  it('reuses cache metadata without incrementing invocationsUsed within the same invocation', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const storedMetadata = buildActiveMetadata({invocationsUsed: 5});
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
      invocationId: 'inv-same',
      events: [
        createEvent({
          author: 'cacheAgent',
          invocationId: 'inv-same',
          cacheMetadata: storedMetadata,
        }),
      ],
    });
    const request = createRequest();

    await runProcessor(processor, ctx, request);

    expect(request.cacheConfig).toEqual(DEFAULT_CACHE_CONFIG);
    expect(request.cacheMetadata).toEqual(storedMetadata);
    expect(request.cacheMetadata?.invocationsUsed).toBe(5);
  });

  it('increments invocationsUsed for a different invocation without mutating the stored event', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const storedMetadata = buildActiveMetadata({invocationsUsed: 5});
    const storedEvent = createEvent({
      author: 'cacheAgent',
      invocationId: 'inv-previous',
      cacheMetadata: storedMetadata,
    });
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
      invocationId: 'inv-current',
      events: [storedEvent],
    });
    const request = createRequest();

    await runProcessor(processor, ctx, request);

    expect(request.cacheConfig).toEqual(DEFAULT_CACHE_CONFIG);
    expect(request.cacheMetadata?.invocationsUsed).toBe(6);
    expect(request.cacheMetadata?.cacheName).toBe(storedMetadata.cacheName);
    expect(storedEvent.cacheMetadata?.invocationsUsed).toBe(5);
    expect(Object.isFrozen(request.cacheMetadata)).toBe(true);
  });

  it('filters cache metadata by current agent name', async () => {
    const agent = new LlmAgent({name: 'targetAgent'});
    const targetCache = buildActiveMetadata({
      invocationsUsed: 3,
      cacheId: 'target-cache',
    });
    const otherCache = buildActiveMetadata({
      invocationsUsed: 7,
      cacheId: 'other-cache',
    });
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
      invocationId: 'inv-current',
      events: [
        createEvent({
          author: 'otherAgent',
          invocationId: 'inv-other',
          cacheMetadata: otherCache,
        }),
        createEvent({
          author: 'targetAgent',
          invocationId: 'inv-target',
          cacheMetadata: targetCache,
        }),
      ],
    });
    const request = createRequest();

    await runProcessor(processor, ctx, request);

    expect(request.cacheMetadata?.cacheName).toBe(targetCache.cacheName);
    expect(request.cacheMetadata?.invocationsUsed).toBe(4);
  });

  it('selects the latest cache metadata from chronological session events', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const olderCache = buildActiveMetadata({
      invocationsUsed: 2,
      cacheId: 'older-cache',
    });
    const newerCache = buildActiveMetadata({
      invocationsUsed: 5,
      cacheId: 'newer-cache',
    });
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
      invocationId: 'inv-current',
      events: [
        createEvent({
          author: 'cacheAgent',
          invocationId: 'inv-older',
          cacheMetadata: olderCache,
        }),
        createEvent({
          author: 'cacheAgent',
          invocationId: 'inv-newer',
          cacheMetadata: newerCache,
        }),
      ],
    });
    const request = createRequest();

    await runProcessor(processor, ctx, request);

    expect(request.cacheMetadata?.cacheName).toBe(newerCache.cacheName);
    expect(request.cacheMetadata?.invocationsUsed).toBe(6);
  });

  it('leaves cacheMetadata unset when session events carry no cache metadata', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
      events: [
        createEvent({author: 'cacheAgent'}),
        createEvent({author: 'otherAgent'}),
      ],
    });
    const request = createRequest();

    await runProcessor(processor, ctx, request);

    expect(request.cacheConfig).toEqual(DEFAULT_CACHE_CONFIG);
    expect(request.cacheMetadata).toBeUndefined();
  });

  it('handles an empty session without setting cacheMetadata', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
      events: [],
    });
    const request = createRequest();

    await runProcessor(processor, ctx, request);

    expect(request.cacheConfig).toEqual(DEFAULT_CACHE_CONFIG);
    expect(request.cacheMetadata).toBeUndefined();
  });

  it('yields no events when run through the shared singleton', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
    });
    const request = createRequest();

    const emitted = await runProcessor(
      CONTEXT_CACHE_REQUEST_PROCESSOR,
      ctx,
      request,
    );

    expect(emitted).toEqual([]);
    expect(request.cacheConfig).toEqual(DEFAULT_CACHE_CONFIG);
  });

  it('finds matching agent cache metadata across mixed session events', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const cacheMetadata = buildActiveMetadata({invocationsUsed: 10});
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
      invocationId: 'inv-current',
      events: [
        createEvent({author: 'otherAgent'}),
        createEvent({author: 'cacheAgent'}),
        createEvent({
          author: 'differentAgent',
          invocationId: 'inv-diff',
          cacheMetadata,
        }),
        createEvent({
          author: 'cacheAgent',
          invocationId: 'inv-prev',
          cacheMetadata,
        }),
      ],
    });
    const request = createRequest();

    await runProcessor(processor, ctx, request);

    expect(request.cacheConfig).toEqual(DEFAULT_CACHE_CONFIG);
    expect(request.cacheMetadata?.invocationsUsed).toBe(11);
  });

  it('extracts promptTokenCount into cacheableContentsTokenCount', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
      events: [
        createEvent({
          author: 'cacheAgent',
          usageMetadata: {
            promptTokenCount: 1024,
            candidatesTokenCount: 256,
            totalTokenCount: 1280,
          },
        }),
      ],
    });
    const request = createRequest();

    await runProcessor(processor, ctx, request);

    expect(request.cacheableContentsTokenCount).toBe(1024);
  });

  it('prefers initialPromptTokenCount over promptTokenCount on resumed generations', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
      events: [
        createEvent({
          author: 'cacheAgent',
          usageMetadata: {
            initialPromptTokenCount: 1500,
            promptTokenCount: 4500,
          },
        }),
      ],
    });
    const request = createRequest();

    await runProcessor(processor, ctx, request);

    expect(request.cacheableContentsTokenCount).toBe(1500);
  });

  it('leaves cacheableContentsTokenCount unset when no usage metadata exists', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
      events: [
        createEvent({author: 'cacheAgent'}),
        createEvent({author: 'otherAgent'}),
      ],
    });
    const request = createRequest();

    await runProcessor(processor, ctx, request);

    expect(request.cacheableContentsTokenCount).toBeUndefined();
  });

  it('filters cacheableContentsTokenCount by current agent name', async () => {
    const agent = new LlmAgent({name: 'targetAgent'});
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
      events: [
        createEvent({
          author: 'otherAgent',
          usageMetadata: {promptTokenCount: 2048},
        }),
        createEvent({
          author: 'targetAgent',
          usageMetadata: {promptTokenCount: 1024},
        }),
      ],
    });
    const request = createRequest();

    await runProcessor(processor, ctx, request);

    expect(request.cacheableContentsTokenCount).toBe(1024);
  });

  it('selects the most recent prompt token count for the agent', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
      events: [
        createEvent({
          author: 'cacheAgent',
          usageMetadata: {promptTokenCount: 512},
        }),
        createEvent({
          author: 'cacheAgent',
          usageMetadata: {promptTokenCount: 1024},
        }),
      ],
    });
    const request = createRequest();

    await runProcessor(processor, ctx, request);

    expect(request.cacheableContentsTokenCount).toBe(1024);
  });

  it('extracts both cacheMetadata and cacheableContentsTokenCount in one pass', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const cacheMetadata = buildActiveMetadata({invocationsUsed: 5});
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
      invocationId: 'inv-current',
      events: [
        createEvent({
          author: 'cacheAgent',
          invocationId: 'inv-prev',
          cacheMetadata,
          usageMetadata: {promptTokenCount: 1024},
        }),
      ],
    });
    const request = createRequest();

    await runProcessor(processor, ctx, request);

    expect(request.cacheMetadata?.invocationsUsed).toBe(6);
    expect(request.cacheableContentsTokenCount).toBe(1024);
  });

  it('copies fingerprint-only cache metadata across invocations without incrementing invocationsUsed', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const fingerprintOnly = createCacheMetadata({
      fingerprint: 'fedcba9876543210',
      contentsCount: 4,
    });
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
      invocationId: 'inv-current',
      events: [
        createEvent({
          author: 'cacheAgent',
          invocationId: 'inv-previous',
          cacheMetadata: fingerprintOnly,
        }),
      ],
    });
    const request = createRequest();

    await runProcessor(processor, ctx, request);

    expect(request.cacheMetadata).toEqual(fingerprintOnly);
    expect(request.cacheMetadata?.cacheName).toBeUndefined();
    expect(request.cacheMetadata?.invocationsUsed).toBeUndefined();
  });

  it('throws when active cache metadata omits invocationsUsed on a different invocation', async () => {
    const agent = new LlmAgent({name: 'cacheAgent'});
    const malformedActiveMetadata: CacheMetadata = {
      cacheName: 'projects/test/locations/us-central1/cachedContents/broken',
      expireTime: 1_700_001_800_000,
      fingerprint: 'broken-fingerprint',
      contentsCount: 2,
    };
    const ctx = createContext({
      agent,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
      invocationId: 'inv-current',
      events: [
        createEvent({
          author: 'cacheAgent',
          invocationId: 'inv-previous',
          cacheMetadata: malformedActiveMetadata,
        }),
      ],
    });
    const request = createRequest();

    await expect(runProcessor(processor, ctx, request)).rejects.toThrow(
      'Active cache metadata must include invocationsUsed.',
    );
  });

  it('throws from requireAgent when contextCacheConfig is set without an agent', async () => {
    const ctx = createContext({
      agent: undefined,
      contextCacheConfig: DEFAULT_CACHE_CONFIG,
    });
    const request = createRequest();

    await expect(runProcessor(processor, ctx, request)).rejects.toThrow(
      'InvocationContext.agent is not set',
    );
  });
});
