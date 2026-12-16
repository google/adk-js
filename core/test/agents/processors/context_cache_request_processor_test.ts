/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CONTENT_REQUEST_PROCESSOR,
  CONTEXT_CACHE_REQUEST_PROCESSOR,
  type CacheMetadata,
  type CompactedEvent,
  type ContextCacheConfig,
  ContextCacheRequestProcessor,
  type Event,
  InMemorySessionService,
  InvocationContext,
  LlmAgent,
  type LlmRequest,
  PluginManager,
  createCacheMetadata,
  createContextCacheConfig,
  createEvent,
  createEventActions,
  createSession,
  isContextCacheRequestProcessor,
} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {resolveCacheConfig} from '../../../src/models/prompt_cache.js';

const TEST_CACHE_CONFIG = createContextCacheConfig({
  cacheIntervals: 10,
  ttlSeconds: 1800,
  minTokens: 1024,
});

function createContext(params: {
  agent?: LlmAgent;
  contextCacheConfig?: ContextCacheConfig;
  sessionEvents?: Event[];
  invocationId?: string;
  branch?: string;
  isolationScope?: string;
}): InvocationContext {
  const session = createSession({
    id: 'test-session',
    appName: 'test-app',
    userId: 'test-user',
    events: params.sessionEvents ?? [],
  });

  return new InvocationContext({
    agent: params.agent,
    session,
    sessionService: new InMemorySessionService(),
    pluginManager: new PluginManager([]),
    contextCacheConfig: params.contextCacheConfig,
    invocationId: params.invocationId ?? 'test-invocation',
    branch: params.branch,
    isolationScope: params.isolationScope,
  });
}

function createRequest(): LlmRequest {
  return {
    model: 'gemini-flash-latest',
    contents: [{role: 'user', parts: [{text: 'Hello'}]}],
    liveConnectConfig: {},
    toolsDict: {},
  };
}

function buildActiveCacheMetadata(params?: {
  invocationsUsed?: number;
  cacheName?: string;
  contentsCount?: number;
}): Readonly<CacheMetadata> {
  const nowSeconds = 1_700_000_000;
  return createCacheMetadata({
    cacheName: `projects/test/locations/us-central1/cachedContents/${params?.cacheName ?? 'test-cache'}`,
    expireTime: nowSeconds + 1800,
    fingerprint: 'test-fingerprint',
    invocationsUsed: params?.invocationsUsed ?? 1,
    contentsCount: params?.contentsCount ?? 3,
    createdAt: nowSeconds - 600,
  });
}

function buildCompactedEvent(params: {
  startTime: number;
  endTime: number;
  timestamp: number;
  author?: string;
  isolationScope?: string;
  cacheMetadata?: CacheMetadata;
  promptTokenCount?: number;
}): CompactedEvent {
  return {
    ...createEvent({
      author: params.author ?? 'system',
      timestamp: params.timestamp,
      isolationScope: params.isolationScope,
      cacheMetadata: params.cacheMetadata,
      usageMetadata:
        params.promptTokenCount !== undefined
          ? {promptTokenCount: params.promptTokenCount}
          : undefined,
    }),
    isCompacted: true,
    startTime: params.startTime,
    endTime: params.endTime,
    compactedContent: 'Summary of prior turns',
  };
}

async function runProcessor(
  invocationContext: InvocationContext,
  llmRequest: LlmRequest,
): Promise<Event[]> {
  const events: Event[] = [];
  for await (const event of CONTEXT_CACHE_REQUEST_PROCESSOR.runAsync(
    invocationContext,
    llmRequest,
  )) {
    events.push(event);
  }
  return events;
}

describe('ContextCacheRequestProcessor', () => {
  it('leaves the request unchanged when contextCacheConfig is unset', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const invocationContext = createContext({agent});
    const llmRequest = createRequest();

    const events = await runProcessor(invocationContext, llmRequest);

    expect(events).toEqual([]);
    expect(llmRequest.cacheConfig).toBeUndefined();
    expect(llmRequest.cacheMetadata).toBeUndefined();
    expect(llmRequest.cacheableContentsTokenCount).toBeUndefined();
  });

  it('sets cacheConfig when contextCacheConfig is set and there are no session events', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
    });
    const llmRequest = createRequest();

    const events = await runProcessor(invocationContext, llmRequest);

    expect(events).toEqual([]);
    expect(llmRequest.cacheConfig).toEqual(TEST_CACHE_CONFIG);
    expect(llmRequest.cacheMetadata).toBeUndefined();
    expect(llmRequest.cacheableContentsTokenCount).toBeUndefined();
  });

  it('clones cacheMetadata without incrementing invocationsUsed in the same invocation', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const cacheMetadata = buildActiveCacheMetadata({invocationsUsed: 5});
    const storedEvent = createEvent({
      author: 'testAgent',
      cacheMetadata,
      invocationId: 'test-invocation',
    });
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [storedEvent],
      invocationId: 'test-invocation',
    });
    const llmRequest = createRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.cacheConfig).toEqual(TEST_CACHE_CONFIG);
    expect(llmRequest.cacheMetadata).toEqual(cacheMetadata);
    expect(llmRequest.cacheMetadata).not.toBe(storedEvent.cacheMetadata);
    expect(llmRequest.cacheMetadata?.invocationsUsed).toBe(5);
  });

  it('clones cacheMetadata and increments invocationsUsed for a different invocation without mutating the stored event', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const cacheMetadata = buildActiveCacheMetadata({invocationsUsed: 5});
    const storedEvent = createEvent({
      author: 'testAgent',
      cacheMetadata,
      invocationId: 'previous-invocation',
    });
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [storedEvent],
      invocationId: 'current-invocation',
    });
    const llmRequest = createRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.cacheConfig).toEqual(TEST_CACHE_CONFIG);
    expect(llmRequest.cacheMetadata?.invocationsUsed).toBe(6);
    expect(storedEvent.cacheMetadata?.invocationsUsed).toBe(5);
  });

  it('filters cacheMetadata by agent author', async () => {
    const agent = new LlmAgent({name: 'targetAgent'});
    const targetCache = buildActiveCacheMetadata({
      invocationsUsed: 3,
      cacheName: 'target',
    });
    const otherCache = buildActiveCacheMetadata({
      invocationsUsed: 7,
      cacheName: 'other',
    });
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [
        createEvent({
          author: 'targetAgent',
          cacheMetadata: targetCache,
          invocationId: 'target-invocation',
        }),
        createEvent({
          author: 'otherAgent',
          cacheMetadata: otherCache,
          invocationId: 'other-invocation',
        }),
      ],
      invocationId: 'current-invocation',
    });
    const llmRequest = createRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.cacheMetadata?.cacheName).toBe(targetCache.cacheName);
    expect(llmRequest.cacheMetadata?.invocationsUsed).toBe(4);
  });

  it('selects the latest matching cacheMetadata from chronological events', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const olderCache = buildActiveCacheMetadata({
      invocationsUsed: 2,
      cacheName: 'older',
    });
    const newerCache = buildActiveCacheMetadata({
      invocationsUsed: 5,
      cacheName: 'newer',
    });
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          cacheMetadata: olderCache,
          invocationId: 'older-invocation',
        }),
        createEvent({
          author: 'testAgent',
          cacheMetadata: newerCache,
          invocationId: 'newer-invocation',
        }),
      ],
      invocationId: 'current-invocation',
    });
    const llmRequest = createRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.cacheMetadata?.cacheName).toBe(newerCache.cacheName);
    expect(llmRequest.cacheMetadata?.invocationsUsed).toBe(6);
  });

  it('handles session events with undefined or null cacheMetadata', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          cacheMetadata: null as unknown as CacheMetadata,
        }),
        createEvent({author: 'testAgent'}),
        createEvent({author: 'otherAgent'}),
      ],
    });
    const llmRequest = createRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.cacheConfig).toEqual(TEST_CACHE_CONFIG);
    expect(llmRequest.cacheMetadata).toBeUndefined();
  });

  it('handles an empty session or missing session object gracefully', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const emptySessionContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [],
    });
    const emptyRequest = createRequest();

    await runProcessor(emptySessionContext, emptyRequest);

    expect(emptyRequest.cacheConfig).toEqual(TEST_CACHE_CONFIG);
    expect(emptyRequest.cacheMetadata).toBeUndefined();

    const missingSessionContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
    });
    Object.defineProperty(missingSessionContext, 'session', {
      value: undefined,
      configurable: true,
    });
    const missingSessionRequest = createRequest();

    await runProcessor(missingSessionContext, missingSessionRequest);

    expect(missingSessionRequest.cacheConfig).toEqual(TEST_CACHE_CONFIG);
    expect(missingSessionRequest.cacheMetadata).toBeUndefined();
  });

  it('never yields events', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
    });

    const events = await runProcessor(invocationContext, createRequest());

    expect(events).toHaveLength(0);
  });

  it('finds matching cacheMetadata in a mixed event history', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const cacheMetadata = buildActiveCacheMetadata({invocationsUsed: 10});
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [
        createEvent({author: 'otherAgent'}),
        createEvent({author: 'testAgent'}),
        createEvent({author: 'differentAgent', cacheMetadata}),
        createEvent({
          author: 'testAgent',
          cacheMetadata,
          invocationId: 'prev-inv',
        }),
      ],
      invocationId: 'curr-inv',
    });
    const llmRequest = createRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.cacheConfig).toEqual(TEST_CACHE_CONFIG);
    expect(llmRequest.cacheMetadata?.invocationsUsed).toBe(11);
  });

  it('extracts previous promptTokenCount into cacheableContentsTokenCount', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          usageMetadata: {
            promptTokenCount: 1024,
            candidatesTokenCount: 256,
            totalTokenCount: 1280,
          },
        }),
      ],
    });
    const llmRequest = createRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.cacheableContentsTokenCount).toBe(1024);
  });

  it('leaves cacheableContentsTokenCount undefined when no usageMetadata exists', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [
        createEvent({author: 'testAgent'}),
        createEvent({author: 'otherAgent'}),
      ],
    });
    const llmRequest = createRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.cacheableContentsTokenCount).toBeUndefined();
  });

  it('filters previous prompt token counts by agent author', async () => {
    const agent = new LlmAgent({name: 'targetAgent'});
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [
        createEvent({
          author: 'targetAgent',
          usageMetadata: {promptTokenCount: 1024},
        }),
        createEvent({
          author: 'otherAgent',
          usageMetadata: {promptTokenCount: 2048},
        }),
      ],
    });
    const llmRequest = createRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.cacheableContentsTokenCount).toBe(1024);
  });

  it('selects the most recent prompt token count for the agent', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          usageMetadata: {promptTokenCount: 512},
        }),
        createEvent({
          author: 'testAgent',
          usageMetadata: {promptTokenCount: 1024},
        }),
      ],
    });
    const llmRequest = createRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.cacheableContentsTokenCount).toBe(1024);
  });

  it('extracts both cacheMetadata and prompt token count from events in one scan', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const cacheMetadata = buildActiveCacheMetadata({invocationsUsed: 5});
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          cacheMetadata,
          invocationId: 'prev-inv',
        }),
        createEvent({
          author: 'testAgent',
          usageMetadata: {promptTokenCount: 1024},
          invocationId: 'prev-inv',
        }),
      ],
      invocationId: 'curr-inv',
    });
    const llmRequest = createRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.cacheMetadata?.invocationsUsed).toBe(6);
    expect(llmRequest.cacheableContentsTokenCount).toBe(1024);
  });

  it('throws when active cacheMetadata across invocations has missing or invalid invocationsUsed', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const invalidCases: unknown[] = [
      undefined,
      null,
      '5',
      -1,
      1.5,
      NaN,
      1e21,
      Number.MAX_SAFE_INTEGER + 1,
    ];

    for (const invalidValue of invalidCases) {
      const malformedMetadata: CacheMetadata = {
        cacheName: 'projects/test/locations/us-central1/cachedContents/bad',
        expireTime: 1_700_001_800,
        fingerprint: 'fp',
        contentsCount: 2,
        invocationsUsed: invalidValue as number | undefined,
      };
      const invocationContext = createContext({
        agent,
        contextCacheConfig: TEST_CACHE_CONFIG,
        sessionEvents: [
          createEvent({
            author: 'testAgent',
            cacheMetadata: malformedMetadata,
            invocationId: 'prev-inv',
          }),
        ],
        invocationId: 'curr-inv',
      });

      await expect(
        runProcessor(invocationContext, createRequest()),
      ).rejects.toThrow('Active cache metadata must include invocationsUsed.');
    }
  });

  it('does not increment or throw for fingerprint-only metadata or empty invocationId across turns', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const fingerprintOnly = createCacheMetadata({
      fingerprint: 'fp-only',
      contentsCount: 4,
    });
    const fingerprintContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          cacheMetadata: fingerprintOnly,
          invocationId: 'prev-inv',
        }),
      ],
      invocationId: 'curr-inv',
    });
    const fingerprintRequest = createRequest();

    await runProcessor(fingerprintContext, fingerprintRequest);

    expect(fingerprintRequest.cacheMetadata).toEqual(fingerprintOnly);
    expect(fingerprintRequest.cacheMetadata?.invocationsUsed).toBeUndefined();

    const activeCache = buildActiveCacheMetadata({invocationsUsed: 3});
    const emptyInvContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          cacheMetadata: activeCache,
          invocationId: '',
        }),
      ],
      invocationId: 'curr-inv',
    });
    const emptyInvRequest = createRequest();

    await runProcessor(emptyInvContext, emptyInvRequest);

    expect(emptyInvRequest.cacheMetadata?.invocationsUsed).toBe(3);
  });

  it('treats a promptTokenCount of zero as a measured value', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          usageMetadata: {promptTokenCount: 0},
        }),
      ],
    });
    const llmRequest = createRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.cacheableContentsTokenCount).toBe(0);
  });

  it('prefers initialPromptTokenCount over promptTokenCount including when zero', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const nonzeroInitialContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          usageMetadata: {
            initialPromptTokenCount: 320,
            promptTokenCount: 960,
          },
        }),
      ],
    });
    const nonzeroRequest = createRequest();

    await runProcessor(nonzeroInitialContext, nonzeroRequest);
    expect(nonzeroRequest.cacheableContentsTokenCount).toBe(320);

    const zeroInitialContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          usageMetadata: {
            initialPromptTokenCount: 0,
            promptTokenCount: 500,
          },
        }),
      ],
    });
    const zeroRequest = createRequest();

    await runProcessor(zeroInitialContext, zeroRequest);
    expect(zeroRequest.cacheableContentsTokenCount).toBe(0);
  });

  it('throws when contextCacheConfig is set without an agent on the invocationContext', async () => {
    const invocationContext = createContext({
      contextCacheConfig: TEST_CACHE_CONFIG,
    });

    await expect(
      runProcessor(invocationContext, createRequest()),
    ).rejects.toThrow(/InvocationContext\.agent is not set/);
  });

  it('ignores cacheMetadata and promptTokenCount from sibling and substring-prefix branches', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const branchACache = buildActiveCacheMetadata({
      invocationsUsed: 3,
      cacheName: 'branch-a-cache',
    });
    const prefixBranchCache = buildActiveCacheMetadata({
      invocationsUsed: 9,
      cacheName: 'prefix-branch-cache',
    });
    const branchBCache = buildActiveCacheMetadata({
      invocationsUsed: 1,
      cacheName: 'branch-b-cache',
    });

    const withTargetBranchContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      branch: 'root.branchB',
      invocationId: 'curr-inv',
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          branch: 'root.branchB',
          cacheMetadata: branchBCache,
          usageMetadata: {promptTokenCount: 2048},
          invocationId: 'branch-b-inv',
        }),
        createEvent({
          author: 'testAgent',
          branch: 'root.branchA',
          cacheMetadata: branchACache,
          usageMetadata: {promptTokenCount: 256},
          invocationId: 'branch-a-inv',
        }),
        createEvent({
          author: 'testAgent',
          branch: 'root.branch',
          cacheMetadata: prefixBranchCache,
          usageMetadata: {promptTokenCount: 512},
          invocationId: 'prefix-inv',
        }),
      ],
    });
    const matchedRequest = createRequest();

    await runProcessor(withTargetBranchContext, matchedRequest);

    expect(matchedRequest.cacheMetadata?.cacheName).toBe(
      branchBCache.cacheName,
    );
    expect(matchedRequest.cacheMetadata?.invocationsUsed).toBe(2);
    expect(matchedRequest.cacheableContentsTokenCount).toBe(2048);

    const siblingOnlyContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      branch: 'root.branchB',
      invocationId: 'curr-inv',
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          branch: 'root.branchA',
          cacheMetadata: {
            cacheName: 'projects/test/locations/us-central1/cachedContents/bad',
            expireTime: 1_700_001_800,
            fingerprint: 'fp',
            contentsCount: 2,
          },
          usageMetadata: {promptTokenCount: 100},
          invocationId: 'branch-a-inv',
        }),
      ],
    });
    const siblingOnlyRequest = createRequest();

    await runProcessor(siblingOnlyContext, siblingOnlyRequest);

    expect(siblingOnlyRequest.cacheMetadata).toBeUndefined();
    expect(siblingOnlyRequest.cacheableContentsTokenCount).toBeUndefined();
  });

  it('retains cacheMetadata and promptTokenCount from ancestor and unbranched events', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const parentCache = buildActiveCacheMetadata({
      invocationsUsed: 2,
      cacheName: 'parent-cache',
    });
    const otherCache = buildActiveCacheMetadata({
      invocationsUsed: 8,
      cacheName: 'other-cache',
    });
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      branch: 'root.parent.child',
      invocationId: 'curr-inv',
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          usageMetadata: {promptTokenCount: 1500},
          invocationId: 'unbranched-inv',
        }),
        createEvent({
          author: 'testAgent',
          branch: 'root.parent',
          cacheMetadata: parentCache,
          invocationId: 'parent-inv',
        }),
        createEvent({
          author: 'testAgent',
          branch: 'root.other',
          cacheMetadata: otherCache,
          usageMetadata: {promptTokenCount: 9999},
          invocationId: 'other-inv',
        }),
      ],
    });
    const llmRequest = createRequest();

    await runProcessor(invocationContext, llmRequest);

    expect(llmRequest.cacheMetadata?.cacheName).toBe(parentCache.cacheName);
    expect(llmRequest.cacheMetadata?.invocationsUsed).toBe(3);
    expect(llmRequest.cacheableContentsTokenCount).toBe(1500);
  });

  it('isolates cacheMetadata and promptTokenCount across isolation scopes while keeping shared history', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const scopeACache = buildActiveCacheMetadata({
      invocationsUsed: 4,
      cacheName: 'scope-a-cache',
    });
    const sharedCache = buildActiveCacheMetadata({
      invocationsUsed: 1,
      cacheName: 'shared-cache',
    });
    const scopeBCache = buildActiveCacheMetadata({
      invocationsUsed: 2,
      cacheName: 'scope-b-cache',
    });

    const isolatedFreshContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      isolationScope: 'wf.nodeB@1',
      invocationId: 'node-b-inv',
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          isolationScope: 'wf.nodeA@1',
          cacheMetadata: scopeACache,
          usageMetadata: {promptTokenCount: 100},
          invocationId: 'node-a-inv',
        }),
      ],
    });
    const freshRequest = createRequest();

    await runProcessor(isolatedFreshContext, freshRequest);

    expect(freshRequest.cacheMetadata).toBeUndefined();
    expect(freshRequest.cacheableContentsTokenCount).toBeUndefined();
    expect(resolveCacheConfig(freshRequest)).toEqual(TEST_CACHE_CONFIG);

    const unscopedContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      invocationId: 'unscoped-inv',
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          cacheMetadata: sharedCache,
          usageMetadata: {promptTokenCount: 1200},
          invocationId: 'shared-inv',
        }),
        createEvent({
          author: 'testAgent',
          isolationScope: 'wf.nodeA@1',
          cacheMetadata: scopeACache,
          usageMetadata: {promptTokenCount: 3000},
          invocationId: 'node-a-inv',
        }),
      ],
    });
    const unscopedRequest = createRequest();

    await runProcessor(unscopedContext, unscopedRequest);

    expect(unscopedRequest.cacheMetadata?.cacheName).toBe(
      sharedCache.cacheName,
    );
    expect(unscopedRequest.cacheMetadata?.invocationsUsed).toBe(2);
    expect(unscopedRequest.cacheableContentsTokenCount).toBe(1200);

    const scopedWithSharedAndPeerContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      isolationScope: 'wf.nodeB@1',
      invocationId: 'node-b-curr-inv',
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          usageMetadata: {promptTokenCount: 1400},
          invocationId: 'shared-inv',
        }),
        createEvent({
          author: 'testAgent',
          isolationScope: 'wf.nodeB@1',
          cacheMetadata: scopeBCache,
          invocationId: 'node-b-prev-inv',
        }),
        createEvent({
          author: 'testAgent',
          isolationScope: 'wf.nodeA@1',
          cacheMetadata: scopeACache,
          usageMetadata: {promptTokenCount: 100},
          invocationId: 'node-a-inv',
        }),
      ],
    });
    const scopedRequest = createRequest();

    await runProcessor(scopedWithSharedAndPeerContext, scopedRequest);

    expect(scopedRequest.cacheMetadata?.cacheName).toBe(scopeBCache.cacheName);
    expect(scopedRequest.cacheMetadata?.invocationsUsed).toBe(3);
    expect(scopedRequest.cacheableContentsTokenCount).toBe(1400);
  });

  it('ignores pre-compaction cacheMetadata and promptTokenCount superseded by a CompactedEvent', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const staleCache = buildActiveCacheMetadata({
      invocationsUsed: 4,
      cacheName: 'pre-compaction-cache',
    });
    const compactedSummaryCache = buildActiveCacheMetadata({
      invocationsUsed: 1,
      cacheName: 'compacted-summary-cache',
    });
    const compactedOnlyContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      invocationId: 'post-compaction-inv',
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          timestamp: 1000,
          cacheMetadata: staleCache,
          usageMetadata: {promptTokenCount: 4096},
          invocationId: 'pre-compaction-inv-1',
        }),
        createEvent({
          author: 'testAgent',
          timestamp: 2000,
          usageMetadata: {promptTokenCount: 8192},
          invocationId: 'pre-compaction-inv-2',
        }),
        buildCompactedEvent({
          startTime: 1000,
          endTime: 2000,
          timestamp: 2500,
          author: 'testAgent',
          cacheMetadata: compactedSummaryCache,
          promptTokenCount: 2048,
        }),
      ],
    });
    const compactedOnlyRequest = createRequest();

    await runProcessor(compactedOnlyContext, compactedOnlyRequest);

    expect(compactedOnlyRequest.cacheMetadata).toBeUndefined();
    expect(compactedOnlyRequest.cacheableContentsTokenCount).toBeUndefined();
    expect(resolveCacheConfig(compactedOnlyRequest)).toEqual(TEST_CACHE_CONFIG);

    const postCompactionCache = buildActiveCacheMetadata({
      invocationsUsed: 2,
      cacheName: 'post-compaction-cache',
    });
    const withPostCompactionContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      invocationId: 'curr-inv',
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          timestamp: 1000,
          cacheMetadata: staleCache,
          usageMetadata: {promptTokenCount: 8192},
          invocationId: 'pre-compaction-inv',
        }),
        buildCompactedEvent({
          startTime: 1000,
          endTime: 1000,
          timestamp: 1500,
        }),
        createEvent({
          author: 'testAgent',
          timestamp: 2000,
          cacheMetadata: postCompactionCache,
          usageMetadata: {promptTokenCount: 512},
          invocationId: 'post-compaction-inv',
        }),
      ],
    });
    const postCompactionRequest = createRequest();

    await runProcessor(withPostCompactionContext, postCompactionRequest);

    expect(postCompactionRequest.cacheMetadata?.cacheName).toBe(
      postCompactionCache.cacheName,
    );
    expect(postCompactionRequest.cacheMetadata?.invocationsUsed).toBe(3);
    expect(postCompactionRequest.cacheableContentsTokenCount).toBe(512);
    expect(resolveCacheConfig(postCompactionRequest)).toBeUndefined();
  });

  it('applies compaction filtering per isolation scope', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const scopeBCache = buildActiveCacheMetadata({
      invocationsUsed: 1,
      cacheName: 'scope-b-cache',
    });
    const context = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      isolationScope: 'wf.nodeB@1',
      invocationId: 'curr-inv',
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          timestamp: 1000,
          isolationScope: 'wf.nodeB@1',
          cacheMetadata: scopeBCache,
          usageMetadata: {promptTokenCount: 2048},
          invocationId: 'node-b-inv',
        }),
        buildCompactedEvent({
          startTime: 1000,
          endTime: 1500,
          timestamp: 1600,
          isolationScope: 'wf.nodeA@1',
        }),
      ],
    });
    const request = createRequest();

    await runProcessor(context, request);

    expect(request.cacheMetadata?.cacheName).toBe(scopeBCache.cacheName);
    expect(request.cacheMetadata?.invocationsUsed).toBe(2);
    expect(request.cacheableContentsTokenCount).toBe(2048);
  });

  it('identifies ContextCacheRequestProcessor instances via isContextCacheRequestProcessor', async () => {
    const constructed = new ContextCacheRequestProcessor();
    const agent = new LlmAgent({name: 'testAgent'});
    const invocationContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
    });
    const llmRequest = createRequest();

    const events: Event[] = [];
    for await (const event of constructed.runAsync(
      invocationContext,
      llmRequest,
    )) {
      events.push(event);
    }

    expect(events).toEqual([]);
    expect(llmRequest.cacheConfig).toEqual(TEST_CACHE_CONFIG);
    expect(isContextCacheRequestProcessor(constructed)).toBe(true);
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

  it('preserves pre-range cacheMetadata and promptTokenCount across a middle actions.compaction range', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const earlyCache = buildActiveCacheMetadata({
      invocationsUsed: 2,
      cacheName: 'early-cache',
    });
    const coveredCache = buildActiveCacheMetadata({
      invocationsUsed: 7,
      cacheName: 'covered-cache',
    });
    const summaryCache = buildActiveCacheMetadata({
      invocationsUsed: 1,
      cacheName: 'summary-cache',
    });

    const middleRangeContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      invocationId: 'curr-inv',
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          timestamp: 1000,
          cacheMetadata: earlyCache,
          usageMetadata: {promptTokenCount: 1024},
          invocationId: 'inv-1',
        }),
        createEvent({
          author: 'testAgent',
          timestamp: 2000,
          cacheMetadata: coveredCache,
          usageMetadata: {promptTokenCount: 2048},
          invocationId: 'inv-2',
        }),
        createEvent({
          author: 'testAgent',
          timestamp: 3000,
          usageMetadata: {promptTokenCount: 3072},
          invocationId: 'inv-3',
        }),
        createEvent({
          author: 'testAgent',
          timestamp: 3500,
          cacheMetadata: summaryCache,
          usageMetadata: {promptTokenCount: 256},
          invocationId: 'inv-summary',
          actions: createEventActions({
            compaction: {
              startTimestamp: 2000,
              endTimestamp: 3000,
              compactedContent: {role: 'model', parts: [{text: 'Mid summary'}]},
            },
          }),
        }),
      ],
    });
    const middleRangeRequest = createRequest();

    await runProcessor(middleRangeContext, middleRangeRequest);

    expect(middleRangeRequest.cacheMetadata?.cacheName).toBe(
      earlyCache.cacheName,
    );
    expect(middleRangeRequest.cacheMetadata?.invocationsUsed).toBe(3);
    expect(middleRangeRequest.cacheableContentsTokenCount).toBe(1024);
  });

  it('elides covered cacheMetadata and promptTokenCount across out-of-order actions.compaction summaries', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const earlyCache = buildActiveCacheMetadata({
      invocationsUsed: 2,
      cacheName: 'early-cache',
    });
    const coveredCache = buildActiveCacheMetadata({
      invocationsUsed: 7,
      cacheName: 'covered-cache',
    });

    const outOfOrderContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      invocationId: 'curr-inv',
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          timestamp: 1000,
          cacheMetadata: earlyCache,
          usageMetadata: {promptTokenCount: 512},
          invocationId: 'inv-1',
        }),
        createEvent({
          author: 'testAgent',
          timestamp: 3000,
          cacheMetadata: coveredCache,
          usageMetadata: {promptTokenCount: 4096},
          invocationId: 'inv-3',
        }),
        createEvent({
          author: 'user',
          timestamp: 4500,
          invocationId: 'inv-summary-late',
          actions: createEventActions({
            compaction: {
              startTimestamp: 3000,
              endTimestamp: 4000,
              compactedContent: {
                role: 'model',
                parts: [{text: 'Later range summary'}],
              },
            },
          }),
        }),
        createEvent({
          author: 'user',
          timestamp: 4600,
          invocationId: 'inv-summary-early',
          actions: createEventActions({
            compaction: {
              startTimestamp: 1000,
              endTimestamp: 2000,
              compactedContent: {
                role: 'model',
                parts: [{text: 'Earlier range summary'}],
              },
            },
          }),
        }),
      ],
    });
    const outOfOrderRequest = createRequest();

    await runProcessor(outOfOrderContext, outOfOrderRequest);

    expect(outOfOrderRequest.cacheMetadata).toBeUndefined();
    expect(outOfOrderRequest.cacheableContentsTokenCount).toBeUndefined();
  });

  it('ignores cacheMetadata and usageMetadata from rewound invocations while reusing surviving history', async () => {
    const agent = new LlmAgent({name: 'testAgent'});
    const survivingCache = buildActiveCacheMetadata({
      invocationsUsed: 2,
      cacheName: 'surviving-cache',
    });
    const rewoundCache = buildActiveCacheMetadata({
      invocationsUsed: 9,
      cacheName: 'rewound-cache',
    });

    const partialRewindContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      invocationId: 'inv-4',
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          cacheMetadata: survivingCache,
          usageMetadata: {promptTokenCount: 1024},
          invocationId: 'inv-1',
        }),
        createEvent({
          author: 'testAgent',
          cacheMetadata: rewoundCache,
          usageMetadata: {promptTokenCount: 4096},
          invocationId: 'inv-2',
        }),
        createEvent({
          author: 'testAgent',
          invocationId: 'inv-rewind',
          actions: createEventActions({rewindBeforeInvocationId: 'inv-2'}),
        }),
      ],
    });
    const partialRequest = createRequest();

    await runProcessor(partialRewindContext, partialRequest);

    expect(partialRequest.cacheMetadata?.cacheName).toBe(
      survivingCache.cacheName,
    );
    expect(partialRequest.cacheMetadata?.invocationsUsed).toBe(3);
    expect(partialRequest.cacheableContentsTokenCount).toBe(1024);

    const allRewoundContext = createContext({
      agent,
      contextCacheConfig: TEST_CACHE_CONFIG,
      invocationId: 'inv-3',
      sessionEvents: [
        createEvent({
          author: 'testAgent',
          cacheMetadata: rewoundCache,
          usageMetadata: {promptTokenCount: 4096},
          invocationId: 'inv-1',
        }),
        createEvent({
          author: 'testAgent',
          invocationId: 'inv-rewind',
          actions: createEventActions({rewindBeforeInvocationId: 'inv-1'}),
        }),
      ],
    });
    const allRewoundRequest = createRequest();

    await runProcessor(allRewoundContext, allRewoundRequest);

    expect(allRewoundRequest.cacheMetadata).toBeUndefined();
    expect(allRewoundRequest.cacheableContentsTokenCount).toBeUndefined();
  });
});
