/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CachePerformanceAnalyzer,
  InMemorySessionService,
  SessionNotFoundError,
  createCacheMetadata,
  createEvent,
  createSession,
  isCachePerformanceAnalyzer,
  type ActiveCachePerformanceAnalysis,
  type AnalyzeAgentCachePerformanceParams,
  type CacheMetadata,
  type CachePerformanceAnalysis,
  type CachePerformanceAnalyzerOptions,
  type NoCacheDataPerformanceAnalysis,
} from '@google/adk';
import type {GenerateContentResponseUsageMetadata} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {extractAgentCacheHistory} from '../../src/utils/cache_performance_analyzer.js';

function asOptional<T>(value: T): T | undefined {
  return value;
}

function assertActiveAnalysis(
  analysis: CachePerformanceAnalysis,
): asserts analysis is ActiveCachePerformanceAnalysis {
  expect(analysis.status).toBe('active');
}

function buildActiveCacheMetadata({
  invocationsUsed = 1,
  cacheId = 'test-cache',
  contentsCount = 5,
}: {
  invocationsUsed?: number;
  cacheId?: string;
  contentsCount?: number;
} = {}): CacheMetadata {
  const nowMs = 1_700_000_000_000;
  return createCacheMetadata({
    cacheName: `projects/test/locations/us-central1/cachedContents/${cacheId}`,
    expireTime: nowMs + 1_800_000,
    fingerprint: 'test-fingerprint',
    invocationsUsed,
    contentsCount,
    createdAt: nowMs - 600_000,
  });
}

function buildUsageMetadata({
  promptTokenCount = 1000,
  cachedContentTokenCount = 500,
  candidatesTokenCount = 100,
}: {
  promptTokenCount?: number;
  cachedContentTokenCount?: number;
  candidatesTokenCount?: number;
} = {}): GenerateContentResponseUsageMetadata {
  return {
    promptTokenCount,
    cachedContentTokenCount,
    candidatesTokenCount,
    totalTokenCount: promptTokenCount + candidatesTokenCount,
  };
}

describe('CachePerformanceAnalyzer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('construction and type guard', () => {
    it('stores sessionService and satisfies isCachePerformanceAnalyzer', () => {
      const sessionService = new InMemorySessionService();
      const options: CachePerformanceAnalyzerOptions = {sessionService};
      const analyzer = new CachePerformanceAnalyzer(options);

      expect(analyzer.sessionService).toBe(sessionService);

      const unknownValue: unknown = analyzer;
      const optionalValue = asOptional(analyzer);
      expect(isCachePerformanceAnalyzer(unknownValue)).toBe(true);
      expect(isCachePerformanceAnalyzer(optionalValue)).toBe(true);
      if (isCachePerformanceAnalyzer(optionalValue)) {
        expect(optionalValue.sessionService).toBe(sessionService);
      }

      expect(isCachePerformanceAnalyzer(null)).toBe(false);
      expect(isCachePerformanceAnalyzer(undefined)).toBe(false);
      expect(isCachePerformanceAnalyzer({})).toBe(false);
      expect(isCachePerformanceAnalyzer('analyzer')).toBe(false);
      expect(isCachePerformanceAnalyzer(42)).toBe(false);
    });

    it.each([
      {label: 'undefined options', invalid: undefined},
      {label: 'null options', invalid: null},
      {label: 'an array options value', invalid: []},
      {label: 'an empty options object', invalid: {}},
      {label: 'null sessionService', invalid: {sessionService: null}},
      {
        label: 'sessionService missing getSession',
        invalid: {sessionService: {}},
      },
      {
        label: 'sessionService with non-function getSession',
        invalid: {sessionService: {getSession: 'invalid'}},
      },
    ])('throws TypeError when constructed with $label', ({invalid}) => {
      expect(() => {
        Reflect.construct(CachePerformanceAnalyzer, [invalid]);
      }).toThrow(TypeError);
    });

    it.each([
      {label: 'undefined params', invalid: undefined},
      {label: 'null params', invalid: null},
      {label: 'a primitive params value', invalid: 'session-1'},
      {label: 'an array params value', invalid: []},
      {
        label: 'params missing agentName',
        invalid: {
          sessionId: 'test-session',
          appName: 'test-app',
          userId: 'test-user',
        },
      },
      {
        label: 'params with null agentName',
        invalid: {
          sessionId: 'test-session',
          appName: 'test-app',
          userId: 'test-user',
          agentName: null,
        },
      },
      {
        label: 'params with non-string agentName',
        invalid: {
          sessionId: 'test-session',
          appName: 'test-app',
          userId: 'test-user',
          agentName: 42,
        },
      },
    ])(
      'rejects with TypeError when analyzeAgentCachePerformance receives $label',
      async ({invalid}) => {
        const sessionService = new InMemorySessionService();
        const getSessionSpy = vi.spyOn(sessionService, 'getSession');
        const analyzer = new CachePerformanceAnalyzer({sessionService});

        await expect(
          Reflect.apply(analyzer.analyzeAgentCachePerformance, analyzer, [
            invalid,
          ]),
        ).rejects.toThrow(TypeError);
        expect(getSessionSpy).not.toHaveBeenCalled();
      },
    );
  });

  describe('extractAgentCacheHistory', () => {
    it('returns an empty array for an empty event list', () => {
      expect(extractAgentCacheHistory([], 'testAgent')).toEqual([]);
    });

    it('returns an empty array when no events have cache metadata', () => {
      const events = [
        createEvent({author: 'testAgent'}),
        createEvent({author: 'otherAgent'}),
        createEvent({author: 'testAgent'}),
      ];

      expect(extractAgentCacheHistory(events, 'testAgent')).toEqual([]);
    });

    it('returns only the specified agent cache metadata in chronological order', () => {
      const cache1 = buildActiveCacheMetadata({
        invocationsUsed: 1,
        cacheId: 'cache-1',
      });
      const cache2 = buildActiveCacheMetadata({
        invocationsUsed: 3,
        cacheId: 'cache-2',
      });
      const cache3 = buildActiveCacheMetadata({
        invocationsUsed: 5,
        cacheId: 'cache-3',
      });
      const events = [
        createEvent({author: 'testAgent', cacheMetadata: cache1}),
        createEvent({author: 'otherAgent', cacheMetadata: cache2}),
        createEvent({author: 'testAgent', cacheMetadata: cache3}),
        createEvent({author: 'testAgent'}),
      ];

      expect(extractAgentCacheHistory(events, 'testAgent')).toEqual([
        cache1,
        cache3,
      ]);
    });

    it('returns cache metadata across all agents when agentName is omitted', () => {
      const cache1 = buildActiveCacheMetadata({
        invocationsUsed: 1,
        cacheId: 'cache-1',
      });
      const cache2 = buildActiveCacheMetadata({
        invocationsUsed: 3,
        cacheId: 'cache-2',
      });
      const events = [
        createEvent({author: 'agent1', cacheMetadata: cache1}),
        createEvent({author: 'agent2', cacheMetadata: cache2}),
        createEvent({author: 'agent1'}),
      ];

      expect(extractAgentCacheHistory(events)).toEqual([cache1, cache2]);
    });
  });

  describe('analyzeAgentCachePerformance', () => {
    it('rejects with SessionNotFoundError when the session does not exist', async () => {
      const sessionService = new InMemorySessionService();
      vi.spyOn(sessionService, 'getSession').mockResolvedValue(undefined);
      const analyzer = new CachePerformanceAnalyzer({sessionService});

      await expect(
        analyzer.analyzeAgentCachePerformance({
          sessionId: 'missing-session',
          userId: 'test-user',
          appName: 'test-app',
          agentName: 'testAgent',
        }),
      ).rejects.toThrow(SessionNotFoundError);

      await expect(
        analyzer.analyzeAgentCachePerformance({
          sessionId: 'missing-session',
          userId: 'test-user',
          appName: 'test-app',
          agentName: 'testAgent',
        }),
      ).rejects.toThrow('Session not found: missing-session');
    });

    it('rejects with SessionNotFoundError when getSession resolves to null', async () => {
      const sessionService = new InMemorySessionService();
      vi.spyOn(sessionService, 'getSession').mockResolvedValue(
        JSON.parse('null'),
      );
      const analyzer = new CachePerformanceAnalyzer({sessionService});

      await expect(
        analyzer.analyzeAgentCachePerformance({
          sessionId: 'null-session',
          userId: 'test-user',
          appName: 'test-app',
          agentName: 'testAgent',
        }),
      ).rejects.toThrow(SessionNotFoundError);
    });

    it('returns no_cache_data when the session has no cache metadata for the agent', async () => {
      const sessionService = new InMemorySessionService();
      const emptySession = createSession({
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        events: [],
      });
      vi.spyOn(sessionService, 'getSession').mockResolvedValue(emptySession);
      const analyzer = new CachePerformanceAnalyzer({sessionService});

      const result = await analyzer.analyzeAgentCachePerformance({
        sessionId: 'test-session',
        userId: 'test-user',
        appName: 'test-app',
        agentName: 'testAgent',
      });

      const expected: NoCacheDataPerformanceAnalysis = {
        status: 'no_cache_data',
      };
      expect(result).toEqual(expected);
    });

    it('computes comprehensive cache and token metrics across multiple caches', async () => {
      const cache1 = buildActiveCacheMetadata({
        invocationsUsed: 2,
        cacheId: 'cache-1',
      });
      const cache2 = buildActiveCacheMetadata({
        invocationsUsed: 5,
        cacheId: 'cache-2',
      });
      const cache3 = buildActiveCacheMetadata({
        invocationsUsed: 8,
        cacheId: 'cache-3',
      });

      const session = createSession({
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        events: [
          createEvent({
            author: 'testAgent',
            cacheMetadata: cache1,
            usageMetadata: buildUsageMetadata({
              promptTokenCount: 1000,
              cachedContentTokenCount: 800,
            }),
          }),
          createEvent({
            author: 'otherAgent',
            cacheMetadata: cache2,
          }),
          createEvent({
            author: 'testAgent',
            cacheMetadata: cache2,
            usageMetadata: buildUsageMetadata({
              promptTokenCount: 1500,
              cachedContentTokenCount: 1200,
            }),
          }),
          createEvent({
            author: 'testAgent',
            cacheMetadata: cache3,
            usageMetadata: buildUsageMetadata({
              promptTokenCount: 800,
              cachedContentTokenCount: 0,
            }),
          }),
        ],
      });

      const sessionService = new InMemorySessionService();
      vi.spyOn(sessionService, 'getSession').mockResolvedValue(session);
      const analyzer = new CachePerformanceAnalyzer({sessionService});

      const result = await analyzer.analyzeAgentCachePerformance({
        sessionId: 'test-session',
        userId: 'test-user',
        appName: 'test-app',
        agentName: 'testAgent',
      });

      assertActiveAnalysis(result);
      expect(result.requestsWithCache).toBe(3);
      expect(result.cacheRefreshes).toBe(3);
      expect(result.totalInvocations).toBe(15);
      expect(result.avgInvocationsUsed).toBe(5);
      expect(result.latestCache).toBe(cache3.cacheName);
      expect(result.totalPromptTokens).toBe(3300);
      expect(result.totalCachedTokens).toBe(2000);
      expect(result.totalRequests).toBe(3);
      expect(result.requestsWithCacheHits).toBe(2);
      expect(result.cacheHitRatioPercent).toBeCloseTo((2000 / 3300) * 100, 2);
      expect(result.cacheUtilizationRatioPercent).toBeCloseTo((2 / 3) * 100, 2);
      expect(result.avgCachedTokensPerRequest).toBeCloseTo(2000 / 3, 2);
    });

    it('computes exact metrics for a single cache instance', async () => {
      const cache = buildActiveCacheMetadata({
        invocationsUsed: 10,
        cacheId: 'single-cache',
      });
      const session = createSession({
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        events: [
          createEvent({
            author: 'testAgent',
            cacheMetadata: cache,
            usageMetadata: buildUsageMetadata({
              promptTokenCount: 2000,
              cachedContentTokenCount: 1500,
            }),
          }),
        ],
      });

      const sessionService = new InMemorySessionService();
      vi.spyOn(sessionService, 'getSession').mockResolvedValue(session);
      const analyzer = new CachePerformanceAnalyzer({sessionService});

      const result = await analyzer.analyzeAgentCachePerformance({
        sessionId: 'test-session',
        userId: 'test-user',
        appName: 'test-app',
        agentName: 'testAgent',
      });

      assertActiveAnalysis(result);
      expect(result.requestsWithCache).toBe(1);
      expect(result.avgInvocationsUsed).toBe(10);
      expect(result.cacheRefreshes).toBe(1);
      expect(result.totalInvocations).toBe(10);
      expect(result.latestCache).toBe(cache.cacheName);
      expect(result.totalPromptTokens).toBe(2000);
      expect(result.totalCachedTokens).toBe(1500);
      expect(result.cacheHitRatioPercent).toBe(75);
      expect(result.cacheUtilizationRatioPercent).toBe(100);
      expect(result.avgCachedTokensPerRequest).toBe(1500);
      expect(result.totalRequests).toBe(1);
      expect(result.requestsWithCacheHits).toBe(1);
    });

    it('returns zero token metrics when cached events have no usage metadata', async () => {
      const cache = buildActiveCacheMetadata({invocationsUsed: 5});
      const session = createSession({
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        events: [createEvent({author: 'testAgent', cacheMetadata: cache})],
      });

      const sessionService = new InMemorySessionService();
      vi.spyOn(sessionService, 'getSession').mockResolvedValue(session);
      const analyzer = new CachePerformanceAnalyzer({sessionService});

      const result = await analyzer.analyzeAgentCachePerformance({
        sessionId: 'test-session',
        userId: 'test-user',
        appName: 'test-app',
        agentName: 'testAgent',
      });

      assertActiveAnalysis(result);
      expect(result.requestsWithCache).toBe(1);
      expect(result.totalPromptTokens).toBe(0);
      expect(result.totalCachedTokens).toBe(0);
      expect(result.cacheHitRatioPercent).toBe(0);
      expect(result.cacheUtilizationRatioPercent).toBe(0);
      expect(result.avgCachedTokensPerRequest).toBe(0);
      expect(result.totalRequests).toBe(0);
      expect(result.requestsWithCacheHits).toBe(0);
    });

    it('handles zero invocationsUsed while preserving token metrics', async () => {
      const cache = buildActiveCacheMetadata({
        invocationsUsed: 0,
        cacheId: 'zero-cache',
      });
      const session = createSession({
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        events: [
          createEvent({
            author: 'testAgent',
            cacheMetadata: cache,
            usageMetadata: buildUsageMetadata({
              promptTokenCount: 1000,
              cachedContentTokenCount: 500,
            }),
          }),
        ],
      });

      const sessionService = new InMemorySessionService();
      vi.spyOn(sessionService, 'getSession').mockResolvedValue(session);
      const analyzer = new CachePerformanceAnalyzer({sessionService});

      const result = await analyzer.analyzeAgentCachePerformance({
        sessionId: 'test-session',
        userId: 'test-user',
        appName: 'test-app',
        agentName: 'testAgent',
      });

      assertActiveAnalysis(result);
      expect(result.avgInvocationsUsed).toBe(0);
      expect(result.totalInvocations).toBe(0);
      expect(result.totalPromptTokens).toBe(1000);
      expect(result.totalCachedTokens).toBe(500);
    });

    it('fetches the session once with the composite session key', async () => {
      const cache = buildActiveCacheMetadata({invocationsUsed: 7});
      const session = createSession({
        id: 'integration-session',
        appName: 'integration-app',
        userId: 'integration-user',
        events: [
          createEvent({author: 'integrationAgent', cacheMetadata: cache}),
        ],
      });

      const sessionService = new InMemorySessionService();
      const getSessionSpy = vi
        .spyOn(sessionService, 'getSession')
        .mockResolvedValue(session);
      const analyzer = new CachePerformanceAnalyzer({sessionService});
      const params: AnalyzeAgentCachePerformanceParams = {
        sessionId: 'integration-session',
        userId: 'integration-user',
        appName: 'integration-app',
        agentName: 'integrationAgent',
      };

      const result = await analyzer.analyzeAgentCachePerformance(params);

      expect(getSessionSpy).toHaveBeenCalledTimes(1);
      expect(getSessionSpy).toHaveBeenCalledWith({
        sessionId: 'integration-session',
        appName: 'integration-app',
        userId: 'integration-user',
      });
      assertActiveAnalysis(result);
      expect(result.requestsWithCache).toBe(1);
    });

    it('excludes other agents cache metadata and usage tokens', async () => {
      const targetCache = buildActiveCacheMetadata({
        invocationsUsed: 3,
        cacheId: 'target',
      });
      const otherCache = buildActiveCacheMetadata({
        invocationsUsed: 5,
        cacheId: 'other',
      });
      const session = createSession({
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        events: [
          createEvent({
            author: 'targetAgent',
            cacheMetadata: targetCache,
            usageMetadata: buildUsageMetadata({
              promptTokenCount: 1000,
              cachedContentTokenCount: 800,
            }),
          }),
          createEvent({
            author: 'otherAgent',
            cacheMetadata: otherCache,
            usageMetadata: buildUsageMetadata({
              promptTokenCount: 2000,
              cachedContentTokenCount: 1600,
            }),
          }),
          createEvent({author: 'targetAgent'}),
        ],
      });

      const sessionService = new InMemorySessionService();
      vi.spyOn(sessionService, 'getSession').mockResolvedValue(session);
      const analyzer = new CachePerformanceAnalyzer({sessionService});

      const result = await analyzer.analyzeAgentCachePerformance({
        sessionId: 'test-session',
        userId: 'test-user',
        appName: 'test-app',
        agentName: 'targetAgent',
      });

      assertActiveAnalysis(result);
      expect(result.requestsWithCache).toBe(1);
      expect(result.totalInvocations).toBe(3);
      expect(result.totalPromptTokens).toBe(1000);
      expect(result.totalCachedTokens).toBe(800);
    });

    it('handles fingerprint-only entries alongside an active cache without crashing', async () => {
      const fingerprintOnly = createCacheMetadata({
        fingerprint: 'fp-prefix',
        contentsCount: 3,
      });
      const active = buildActiveCacheMetadata({
        invocationsUsed: 4,
        cacheId: 'active',
      });
      const session = createSession({
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        events: [
          createEvent({
            author: 'testAgent',
            cacheMetadata: fingerprintOnly,
            usageMetadata: buildUsageMetadata({
              promptTokenCount: 1000,
              cachedContentTokenCount: 0,
            }),
          }),
          createEvent({
            author: 'testAgent',
            cacheMetadata: active,
            usageMetadata: buildUsageMetadata({
              promptTokenCount: 1000,
              cachedContentTokenCount: 800,
            }),
          }),
        ],
      });

      const sessionService = new InMemorySessionService();
      vi.spyOn(sessionService, 'getSession').mockResolvedValue(session);
      const analyzer = new CachePerformanceAnalyzer({sessionService});

      const result = await analyzer.analyzeAgentCachePerformance({
        sessionId: 'test-session',
        userId: 'test-user',
        appName: 'test-app',
        agentName: 'testAgent',
      });

      assertActiveAnalysis(result);
      expect(result.totalRequests).toBe(2);
      expect(result.totalPromptTokens).toBe(2000);
      expect(result.totalCachedTokens).toBe(800);
      expect(result.totalInvocations).toBe(4);
      expect(result.avgInvocationsUsed).toBe(4);
      expect(result.cacheRefreshes).toBe(1);
      expect(result.requestsWithCache).toBe(2);
      expect(result.latestCache).toBe(active.cacheName);
    });

    it.each<{
      name: string;
      snapshots: ReadonlyArray<
        readonly [string | undefined, number | undefined]
      >;
      expectedTotal: number;
      expectedAverage: number;
    }>([
      {
        name: 'counts successive invocations for one cache once',
        snapshots: [
          ['cachedContents/cache-1', 1],
          ['cachedContents/cache-1', 2],
          ['cachedContents/cache-1', 3],
        ],
        expectedTotal: 3,
        expectedAverage: 3,
      },
      {
        name: 'deduplicates multiple responses within the same invocation',
        snapshots: [
          ['cachedContents/cache-1', 1],
          ['cachedContents/cache-1', 1],
          ['cachedContents/cache-1', 2],
        ],
        expectedTotal: 2,
        expectedAverage: 2,
      },
      {
        name: 'sums per-cache maxima across a cache refresh with the same fingerprint',
        snapshots: [
          ['cachedContents/cache-1', 1],
          ['cachedContents/cache-1', 2],
          ['cachedContents/cache-2', 1],
        ],
        expectedTotal: 3,
        expectedAverage: 1.5,
      },
      {
        name: 'preserves the counter for a single snapshot',
        snapshots: [['cachedContents/cache-1', 3]],
        expectedTotal: 3,
        expectedAverage: 3,
      },
      {
        name: 'takes the maximum when snapshots arrive out of order',
        snapshots: [
          ['cachedContents/cache-1', 3],
          ['cachedContents/cache-1', 2],
        ],
        expectedTotal: 3,
        expectedAverage: 3,
      },
      {
        name: 'ignores fingerprint-only entries around an active cache',
        snapshots: [
          [undefined, undefined],
          ['cachedContents/cache-1', 2],
          [undefined, undefined],
        ],
        expectedTotal: 2,
        expectedAverage: 2,
      },
      {
        name: 'reports zero invocations for fingerprint-only entries',
        snapshots: [[undefined, undefined]],
        expectedTotal: 0,
        expectedAverage: 0,
      },
      {
        name: 'reports zero invocations for an unused active cache',
        snapshots: [
          ['cachedContents/cache-1', 0],
          ['cachedContents/cache-1', 0],
        ],
        expectedTotal: 0,
        expectedAverage: 0,
      },
    ])('$name', async ({snapshots, expectedTotal, expectedAverage}) => {
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });

      for (let i = 0; i < snapshots.length; i++) {
        const [cacheName, count] = snapshots[i];
        const cacheMetadata =
          cacheName !== undefined && count !== undefined
            ? createCacheMetadata({
                cacheName,
                invocationsUsed: count,
                expireTime: 2_000_000_000_000,
                fingerprint: 'prefix',
                contentsCount: 2,
              })
            : createCacheMetadata({
                fingerprint: 'prefix',
                contentsCount: 2,
              });

        await sessionService.appendEvent({
          session,
          event: createEvent({
            author: 'agent',
            invocationId: `inv-${i}`,
            cacheMetadata,
            usageMetadata: {
              promptTokenCount: 100,
              cachedContentTokenCount: cacheName !== undefined ? 80 : 0,
            },
          }),
        });
      }

      const result = await new CachePerformanceAnalyzer({
        sessionService,
      }).analyzeAgentCachePerformance({
        sessionId: session.id,
        userId: 'test-user',
        appName: 'test-app',
        agentName: 'agent',
      });

      assertActiveAnalysis(result);
      expect(result.totalInvocations).toBe(expectedTotal);
      expect(result.avgInvocationsUsed).toBe(expectedAverage);
      expect(result.cacheRefreshes).toBe(
        new Set(
          snapshots
            .map(([name]) => name)
            .filter((name): name is string => name !== undefined),
        ).size,
      );
      expect(result.totalRequests).toBe(snapshots.length);
      expect(result.totalPromptTokens).toBe(100 * snapshots.length);
      expect(result.totalCachedTokens).toBe(
        80 * snapshots.filter(([name]) => name !== undefined).length,
      );

      const lastCacheName = snapshots[snapshots.length - 1]?.[0];
      if (lastCacheName === undefined) {
        expect(result.latestCache).toBeUndefined();
        expect('latestCache' in result).toBe(false);
      } else {
        expect(result.latestCache).toBe(lastCacheName);
      }
    });

    it('counts prototype-key cache names without Object.prototype collisions', async () => {
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
      });
      const nowMs = 1_700_000_000_000;
      const cacheNames = ['constructor', 'toString', '__proto__'] as const;

      for (let i = 0; i < cacheNames.length; i++) {
        // Construct plain deserialized metadata directly so prototype-key
        // cache names can reach the analyzer even though createCacheMetadata
        // validates resource-name syntax on write.
        const deserializedMetadata: CacheMetadata = {
          cacheName: cacheNames[i],
          expireTime: nowMs + 1_800_000,
          fingerprint: 'test-fingerprint',
          invocationsUsed: i + 1,
          contentsCount: 5,
          createdAt: nowMs - 600_000,
        };
        await sessionService.appendEvent({
          session,
          event: createEvent({
            author: 'testAgent',
            invocationId: `inv-${i}`,
            cacheMetadata: deserializedMetadata,
          }),
        });
      }

      const result = await new CachePerformanceAnalyzer({
        sessionService,
      }).analyzeAgentCachePerformance({
        sessionId: session.id,
        userId: 'test-user',
        appName: 'test-app',
        agentName: 'testAgent',
      });

      assertActiveAnalysis(result);
      expect(result.cacheRefreshes).toBe(3);
      expect(result.totalInvocations).toBe(6);
      expect(result.avgInvocationsUsed).toBe(2);
      expect(result.latestCache).toBe('__proto__');
    });

    it('treats null fields in deserialized cache and usage metadata as unset', async () => {
      const activeCache = buildActiveCacheMetadata({
        invocationsUsed: 4,
        cacheId: 'active-cache',
      });
      const nullInvocationsCache: CacheMetadata = JSON.parse(
        JSON.stringify({
          cacheName:
            'projects/test/locations/us-central1/cachedContents/null-invocations',
          expireTime: null,
          fingerprint: 'fp-null-invocations',
          invocationsUsed: null,
          contentsCount: 2,
          createdAt: null,
        }),
      );
      const nullNameCache: CacheMetadata = JSON.parse(
        JSON.stringify({
          cacheName: null,
          expireTime: null,
          fingerprint: 'fp-null-name',
          invocationsUsed: null,
          contentsCount: 2,
          createdAt: null,
        }),
      );
      const nullUsageMetadata: GenerateContentResponseUsageMetadata =
        JSON.parse(
          JSON.stringify({
            promptTokenCount: null,
            cachedContentTokenCount: null,
          }),
        );

      const session = createSession({
        id: 'test-session',
        appName: 'test-app',
        userId: 'test-user',
        events: [
          createEvent({
            author: 'testAgent',
            cacheMetadata: activeCache,
            usageMetadata: buildUsageMetadata({
              promptTokenCount: 1000,
              cachedContentTokenCount: 600,
            }),
          }),
          createEvent({
            author: 'testAgent',
            cacheMetadata: nullInvocationsCache,
            usageMetadata: nullUsageMetadata,
          }),
          createEvent({
            author: 'testAgent',
            cacheMetadata: nullNameCache,
          }),
        ],
      });

      const sessionService = new InMemorySessionService();
      vi.spyOn(sessionService, 'getSession').mockResolvedValue(session);
      const analyzer = new CachePerformanceAnalyzer({sessionService});

      const result = await analyzer.analyzeAgentCachePerformance({
        sessionId: 'test-session',
        userId: 'test-user',
        appName: 'test-app',
        agentName: 'testAgent',
      });

      assertActiveAnalysis(result);
      expect(result.requestsWithCache).toBe(3);
      expect(result.cacheRefreshes).toBe(2);
      expect(result.totalInvocations).toBe(4);
      expect(result.avgInvocationsUsed).toBe(4);
      expect(result.latestCache).toBeUndefined();
      expect('latestCache' in result).toBe(false);
      expect(result.totalRequests).toBe(2);
      expect(result.requestsWithCacheHits).toBe(1);
      expect(result.totalPromptTokens).toBe(1000);
      expect(result.totalCachedTokens).toBe(600);
    });
  });
});
