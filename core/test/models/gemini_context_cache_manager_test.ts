/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CacheMetadata,
  type ContextCacheConfig,
  GeminiContextCacheManager,
  InputValidationError,
  type LlmRequest,
  type LlmResponse,
  createCacheMetadata,
  createContextCacheConfig,
  isGeminiContextCacheManager,
} from '@google/adk';
import {
  ApiError,
  type CallableTool,
  type Content,
  FunctionCallingConfigMode,
  GoogleGenAI,
  type Tool,
  Type,
} from '@google/genai';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  applyCacheToRequest,
  estimateCacheablePrefixTokens,
  estimateRequestTokens,
  findCountOfContentsToCache,
  generateCacheFingerprint,
  getCacheScope,
  isExplicitCachingUnsupported,
  minimumCacheTokens,
} from '../../src/models/gemini_context_cache_manager.js';
import {logger} from '../../src/utils/logger.js';

interface MockCachesApi {
  create: ReturnType<typeof vi.spyOn>;
  delete: ReturnType<typeof vi.spyOn>;
}

function createMockClient({
  vertexai = false,
  project,
  location,
  baseUrl,
}: {
  vertexai?: boolean;
  project?: string;
  location?: string;
  baseUrl?: string;
} = {}): {client: GoogleGenAI; caches: MockCachesApi} {
  const client = vertexai
    ? new GoogleGenAI({
        vertexai: true,
        project: project ?? 'test-project',
        location: location ?? 'us-central1',
        ...(baseUrl ? {httpOptions: {baseUrl}} : {}),
      })
    : new GoogleGenAI({
        apiKey: 'test-key',
        ...(baseUrl ? {httpOptions: {baseUrl}} : {}),
      });
  const caches: MockCachesApi = {
    create: vi
      .spyOn(client.caches, 'create')
      .mockRejectedValue(new Error('unexpected caches.create call')),
    delete: vi.spyOn(client.caches, 'delete').mockResolvedValue({}),
  };
  return {client, caches};
}

function createTestRequest({
  model = 'gemini-2.5-flash',
  cacheConfig = createContextCacheConfig(),
  cacheMetadata,
  contentsCount = 3,
}: {
  model?: string;
  cacheConfig?: ContextCacheConfig;
  cacheMetadata?: CacheMetadata;
  contentsCount?: number;
} = {}): LlmRequest {
  const contents: Content[] = [];
  for (let i = 0; i < contentsCount; i++) {
    contents.push({role: 'user', parts: [{text: `Test message ${i}`}]});
  }

  const tools: Tool[] = [
    {
      functionDeclarations: [
        {
          name: 'testTool',
          description: 'A test tool',
          parameters: {
            type: Type.OBJECT,
            properties: {
              param: {type: Type.STRING},
            },
          },
        },
      ],
    },
  ];

  return {
    model,
    contents,
    config: {
      systemInstruction: 'Test instruction',
      tools,
      toolConfig: {
        functionCallingConfig: {
          mode: FunctionCallingConfigMode.AUTO,
        },
      },
    },
    liveConnectConfig: {},
    toolsDict: {},
    cacheConfig,
    cacheMetadata,
  };
}

function createActiveCacheMetadata({
  invocationsUsed = 0,
  expired = false,
  contentsCount = 3,
  fingerprint = 'testFingerprint',
  nowMs = 1_700_000_000_000,
}: {
  invocationsUsed?: number;
  expired?: boolean;
  contentsCount?: number;
  fingerprint?: string;
  nowMs?: number;
} = {}): CacheMetadata {
  const expireTime = expired ? nowMs - 300_000 : nowMs + 1_800_000;
  return createCacheMetadata({
    cacheName: 'projects/test/locations/us-central1/cachedContents/test123',
    expireTime,
    fingerprint,
    invocationsUsed,
    contentsCount,
    createdAt: nowMs - 600_000,
  });
}

describe('ContextCacheConfig factory', () => {
  it('populates default values and preserves overrides', () => {
    expect(createContextCacheConfig()).toEqual({
      cacheIntervals: 10,
      ttlSeconds: 1800,
      minTokens: 0,
    });

    const httpOptions = {timeout: 5000};
    expect(
      createContextCacheConfig({
        cacheIntervals: 5,
        ttlSeconds: 600,
        minTokens: 1024,
        createHttpOptions: httpOptions,
      }),
    ).toEqual({
      cacheIntervals: 5,
      ttlSeconds: 600,
      minTokens: 1024,
      createHttpOptions: httpOptions,
    });
  });

  it('validates cacheIntervals, ttlSeconds, and minTokens bounds', () => {
    expect(createContextCacheConfig({cacheIntervals: 1}).cacheIntervals).toBe(
      1,
    );
    expect(createContextCacheConfig({cacheIntervals: 100}).cacheIntervals).toBe(
      100,
    );
    expect(createContextCacheConfig({ttlSeconds: 1}).ttlSeconds).toBe(1);
    expect(createContextCacheConfig({minTokens: 0}).minTokens).toBe(0);

    for (const invalidIntervals of [
      0,
      -1,
      1.5,
      101,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(() =>
        createContextCacheConfig({cacheIntervals: invalidIntervals}),
      ).toThrow(RangeError);
    }

    for (const invalidTtl of [
      0,
      -60,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(() => createContextCacheConfig({ttlSeconds: invalidTtl})).toThrow(
        RangeError,
      );
    }

    for (const invalidMinTokens of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(() =>
        createContextCacheConfig({minTokens: invalidMinTokens}),
      ).toThrow(RangeError);
    }
  });
});

describe('GeminiContextCacheManager', () => {
  let nowMs: number;
  let mockClient: GoogleGenAI;
  let mockCaches: MockCachesApi;
  let manager: GeminiContextCacheManager;

  beforeEach(() => {
    nowMs = 1_700_000_000_000;
    const mock = createMockClient();
    mockClient = mock.client;
    mockCaches = mock.caches;
    manager = new GeminiContextCacheManager({
      genaiClient: mockClient,
      now: () => nowMs,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('initializes with a genaiClient, checks type guard, and rejects missing client', () => {
    expect(manager.genaiClient).toBe(mockClient);
    expect(isGeminiContextCacheManager(manager)).toBe(true);
    expect(isGeminiContextCacheManager({})).toBe(false);
    expect(isGeminiContextCacheManager(null)).toBe(false);
    expect(() => Reflect.construct(GeminiContextCacheManager, [{}])).toThrow(
      TypeError,
    );
  });

  it('requires cacheConfig and model when handling context caching', async () => {
    const missingConfig = createTestRequest();
    missingConfig.cacheConfig = undefined;
    await expect(manager.handleContextCaching(missingConfig)).rejects.toThrow(
      InputValidationError,
    );

    const missingModel = createTestRequest();
    missingModel.model = undefined;
    await expect(manager.handleContextCaching(missingModel)).rejects.toThrow(
      InputValidationError,
    );

    const invalidPlainConfig = createTestRequest();
    invalidPlainConfig.cacheConfig = {
      cacheIntervals: Number.NaN,
      ttlSeconds: 1800,
      minTokens: 0,
    };
    await expect(
      manager.handleContextCaching(invalidPlainConfig),
    ).rejects.toThrow(RangeError);
  });

  it('skips explicit caching and preserves config.tools when a CallableTool is present', async () => {
    const callableTool: CallableTool = {
      tool: async () => ({
        functionDeclarations: [
          {name: 'clientTool', description: 'Client tool'},
        ],
      }),
      callTool: async () => [],
    };
    const declarationTool: Tool = {
      functionDeclarations: [{name: 'declaredTool', description: 'Declared'}],
    };

    const initialReq = createTestRequest({contentsCount: 3});
    initialReq.cacheableContentsTokenCount = 5000;
    if (initialReq.config) {
      initialReq.config.tools = [declarationTool, callableTool];
    }
    const originalContents = structuredClone(initialReq.contents);

    const initialResult = await manager.handleContextCaching(initialReq);

    expect(initialResult).toBeUndefined();
    expect(mockCaches.create).not.toHaveBeenCalled();
    expect(mockCaches.delete).not.toHaveBeenCalled();
    expect(initialReq.config?.cachedContent).toBeUndefined();
    expect(initialReq.config?.tools).toEqual([declarationTool, callableTool]);
    expect(initialReq.config?.systemInstruction).toBe('Test instruction');
    expect(initialReq.contents).toEqual(originalContents);

    // Prior active ADK-created cache is cleaned up and superseded by
    // fingerprint-only metadata so later turns do not reuse the deleted cache.
    const adkCacheReq = createTestRequest({contentsCount: 0});
    adkCacheReq.contents = [
      {role: 'user', parts: [{text: 'Earlier question'}]},
      {role: 'model', parts: [{text: 'Earlier answer'}]},
      {role: 'user', parts: [{text: 'Current question'}]},
    ];
    adkCacheReq.cacheMetadata = createActiveCacheMetadata({
      fingerprint: generateCacheFingerprint(adkCacheReq, 2, mockClient),
      contentsCount: 2,
      nowMs,
    });
    if (adkCacheReq.config) {
      adkCacheReq.config.tools = [declarationTool, callableTool];
    }

    const adkCacheResult = await manager.handleContextCaching(adkCacheReq);

    expect(adkCacheResult).toEqual({
      fingerprint: generateCacheFingerprint(adkCacheReq, 2, mockClient),
      contentsCount: 2,
    });
    expect(adkCacheResult?.cacheName).toBeUndefined();
    expect(adkCacheResult?.expireTime).toBeUndefined();
    expect(adkCacheResult?.invocationsUsed).toBeUndefined();
    expect(adkCacheResult?.createdAt).toBeUndefined();
    expect(mockCaches.delete).toHaveBeenCalledTimes(1);
    expect(mockCaches.delete).toHaveBeenCalledWith({
      name: 'projects/test/locations/us-central1/cachedContents/test123',
    });
    expect(mockCaches.create).not.toHaveBeenCalled();
    expect(adkCacheReq.config?.cachedContent).toBeUndefined();
    expect(adkCacheReq.config?.tools).toEqual([declarationTool, callableTool]);

    // When abortSignal aborts during CallableTool cache cleanup, return undefined.
    const abortController = new AbortController();
    mockCaches.delete.mockImplementationOnce(async () => {
      abortController.abort();
      return {};
    });
    const abortedCallableReq = createTestRequest({contentsCount: 3});
    abortedCallableReq.cacheMetadata = createActiveCacheMetadata({
      fingerprint: generateCacheFingerprint(abortedCallableReq, 2, mockClient),
      contentsCount: 2,
      nowMs,
    });
    if (abortedCallableReq.config) {
      abortedCallableReq.config.tools = [declarationTool, callableTool];
    }
    const abortedCallableResult = await manager.handleContextCaching(
      abortedCallableReq,
      abortController.signal,
    );
    expect(abortedCallableResult).toBeUndefined();

    // Pre-created seed cache (createdAt undefined) is never deleted.
    mockCaches.delete.mockClear();
    const seedCacheReq = createTestRequest({contentsCount: 3});
    seedCacheReq.cacheMetadata = createCacheMetadata({
      cacheName: 'projects/test/locations/us-central1/cachedContents/seed999',
      expireTime: nowMs + 1_800_000,
      fingerprint: generateCacheFingerprint(seedCacheReq, 0, mockClient),
      invocationsUsed: 1,
      contentsCount: 0,
    });
    if (seedCacheReq.config) {
      seedCacheReq.config.tools = [callableTool];
    }

    const seedCacheResult = await manager.handleContextCaching(seedCacheReq);

    expect(seedCacheResult).toBeUndefined();
    expect(mockCaches.delete).not.toHaveBeenCalled();
    expect(mockCaches.create).not.toHaveBeenCalled();
    expect(seedCacheReq.config?.tools).toEqual([callableTool]);
  });

  it('clears config.cachedContent when a CallableTool is present without deleting a seed cache', async () => {
    const seedCacheName =
      'projects/test/locations/us-central1/cachedContents/seed999';
    const callableTool: CallableTool = {
      tool: async () => ({
        functionDeclarations: [
          {name: 'clientTool', description: 'Client tool'},
        ],
      }),
      callTool: async () => [],
    };
    const declarationTool: Tool = {
      functionDeclarations: [{name: 'declaredTool', description: 'Declared'}],
    };

    // Initial request with seed config.cachedContent and a CallableTool.
    const initialSeedReq = createTestRequest({contentsCount: 3});
    if (initialSeedReq.config) {
      initialSeedReq.config.cachedContent = seedCacheName;
      initialSeedReq.config.tools = [declarationTool, callableTool];
    }
    const originalContents = structuredClone(initialSeedReq.contents);

    const initialSeedResult =
      await manager.handleContextCaching(initialSeedReq);

    expect(initialSeedResult).toBeUndefined();
    expect(mockCaches.delete).not.toHaveBeenCalled();
    expect(mockCaches.create).not.toHaveBeenCalled();
    expect(initialSeedReq.config?.cachedContent).toBeUndefined();
    expect(initialSeedReq.config?.tools).toEqual([
      declarationTool,
      callableTool,
    ]);
    expect(initialSeedReq.config?.systemInstruction).toBe('Test instruction');
    expect(initialSeedReq.contents).toEqual(originalContents);

    // Subsequent turn carrying seed cache metadata and config.cachedContent.
    const nextSeedReq = createTestRequest({contentsCount: 3});
    nextSeedReq.cacheMetadata = createCacheMetadata({
      cacheName: seedCacheName,
      expireTime: nowMs + 1_800_000,
      fingerprint: generateCacheFingerprint(nextSeedReq, 0, mockClient),
      invocationsUsed: 1,
      contentsCount: 0,
    });
    if (nextSeedReq.config) {
      nextSeedReq.config.cachedContent = seedCacheName;
      nextSeedReq.config.tools = [callableTool];
    }

    const nextSeedResult = await manager.handleContextCaching(nextSeedReq);

    expect(nextSeedResult).toBeUndefined();
    expect(mockCaches.delete).not.toHaveBeenCalled();
    expect(mockCaches.create).not.toHaveBeenCalled();
    expect(nextSeedReq.config?.cachedContent).toBeUndefined();
    expect(nextSeedReq.config?.tools).toEqual([callableTool]);

    // Subsequent turn with an ADK-created active cache and config.cachedContent.
    const adkWithSeedReq = createTestRequest({contentsCount: 0});
    adkWithSeedReq.contents = [
      {role: 'user', parts: [{text: 'Earlier question'}]},
      {role: 'model', parts: [{text: 'Earlier answer'}]},
      {role: 'user', parts: [{text: 'Current question'}]},
    ];
    adkWithSeedReq.cacheMetadata = createActiveCacheMetadata({
      fingerprint: generateCacheFingerprint(adkWithSeedReq, 2, mockClient),
      contentsCount: 2,
      nowMs,
    });
    if (adkWithSeedReq.config) {
      adkWithSeedReq.config.cachedContent = seedCacheName;
      adkWithSeedReq.config.tools = [declarationTool, callableTool];
    }

    const adkWithSeedResult =
      await manager.handleContextCaching(adkWithSeedReq);

    expect(adkWithSeedResult).toEqual({
      fingerprint: generateCacheFingerprint(adkWithSeedReq, 2, mockClient),
      contentsCount: 2,
    });
    expect(mockCaches.delete).toHaveBeenCalledTimes(1);
    expect(mockCaches.delete).toHaveBeenCalledWith({
      name: 'projects/test/locations/us-central1/cachedContents/test123',
    });
    expect(adkWithSeedReq.config?.cachedContent).toBeUndefined();
    expect(adkWithSeedReq.config?.tools).toEqual([
      declarationTool,
      callableTool,
    ]);

    // Aborting during cleanup leaves config.cachedContent untouched.
    mockCaches.delete.mockClear();
    const abortController = new AbortController();
    mockCaches.delete.mockImplementationOnce(async () => {
      abortController.abort();
      return {};
    });
    const abortedSeedReq = createTestRequest({contentsCount: 3});
    abortedSeedReq.cacheMetadata = createActiveCacheMetadata({
      fingerprint: generateCacheFingerprint(abortedSeedReq, 2, mockClient),
      contentsCount: 2,
      nowMs,
    });
    if (abortedSeedReq.config) {
      abortedSeedReq.config.cachedContent = seedCacheName;
      abortedSeedReq.config.tools = [callableTool];
    }

    const abortedSeedResult = await manager.handleContextCaching(
      abortedSeedReq,
      abortController.signal,
    );

    expect(abortedSeedResult).toBeUndefined();
    expect(abortedSeedReq.config?.cachedContent).toBe(seedCacheName);
  });

  it('cleans up a newly created cache if abortSignal aborts after caches.create resolves', async () => {
    const req = createTestRequest({contentsCount: 3});
    req.contents = [
      {role: 'user', parts: [{text: 'Question 1'}]},
      {role: 'model', parts: [{text: 'Answer 1'}]},
      {role: 'user', parts: [{text: 'Question 2'}]},
    ];
    req.cacheableContentsTokenCount = 5000;
    const prefixFingerprint = generateCacheFingerprint(req, 2, mockClient);
    req.cacheMetadata = createCacheMetadata({
      fingerprint: prefixFingerprint,
      contentsCount: 2,
    });

    const abortController = new AbortController();
    mockCaches.create.mockImplementation(async () => {
      abortController.abort();
      return {
        name: 'projects/test/locations/us-central1/cachedContents/orphaned123',
        expireTime: new Date(nowMs + 1_800_000).toISOString(),
      };
    });

    const result = await manager.handleContextCaching(
      req,
      abortController.signal,
    );

    expect(result).toBeUndefined();
    expect(mockCaches.delete).toHaveBeenCalledTimes(1);
    expect(mockCaches.delete).toHaveBeenCalledWith({
      name: 'projects/test/locations/us-central1/cachedContents/orphaned123',
    });
    expect(req.config?.cachedContent).toBeUndefined();
    expect(req.contents).toHaveLength(3);
  });

  it('returns fingerprint-only metadata on initial request without creating a cache', async () => {
    const llmRequest = createTestRequest({contentsCount: 5});

    const result = await manager.handleContextCaching(llmRequest);

    expect(result).toBeDefined();
    expect(result?.cacheName).toBeUndefined();
    expect(result?.expireTime).toBeUndefined();
    expect(result?.invocationsUsed).toBeUndefined();
    expect(result?.createdAt).toBeUndefined();
    expect(result?.fingerprint).toHaveLength(16);
    expect(result?.contentsCount).toBe(0);
    expect(mockCaches.create).not.toHaveBeenCalled();
  });

  it('transitions from fingerprint-only metadata to an active cache on the second request', async () => {
    const turn1 = createTestRequest({contentsCount: 3});
    const result1 = await manager.handleContextCaching(turn1);
    expect(result1?.cacheName).toBeUndefined();
    expect(result1?.contentsCount).toBe(0);

    const turn2 = createTestRequest({
      cacheMetadata: result1,
      contentsCount: 5,
    });
    turn2.cacheableContentsTokenCount = 30_000;
    mockCaches.create.mockResolvedValue({
      name: 'projects/test/locations/us-central1/cachedContents/new789',
    });

    const result2 = await manager.handleContextCaching(turn2);

    expect(result2?.cacheName).toBe(
      'projects/test/locations/us-central1/cachedContents/new789',
    );
    expect(result2?.contentsCount).toBe(0);
    expect(result2?.invocationsUsed).toBe(1);
    expect(result2?.createdAt).toBe(nowMs);
    expect(result2?.expireTime).toBe(nowMs + 1_800_000);
    expect(mockCaches.create).toHaveBeenCalledTimes(1);
    expect(mockCaches.create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gemini-2.5-flash',
        config: expect.objectContaining({
          contents: undefined,
          ttl: '1800s',
        }),
      }),
    );
  });

  it('reuses a valid active cache and returns a fresh copy without calling caches.create', async () => {
    const llmRequest = createTestRequest();
    const fingerprint = generateCacheFingerprint(llmRequest, 3, mockClient);
    const existingCache = createActiveCacheMetadata({
      invocationsUsed: 5,
      fingerprint,
      contentsCount: 3,
      nowMs,
    });
    llmRequest.cacheMetadata = existingCache;

    const result = await manager.handleContextCaching(llmRequest);

    expect(result).toBeDefined();
    expect(result).not.toBe(existingCache);
    expect(result).toEqual(existingCache);
    expect(llmRequest.config?.cachedContent).toBe(existingCache.cacheName);
    expect(llmRequest.config?.systemInstruction).toBeUndefined();
    expect(llmRequest.config?.tools).toBeUndefined();
    expect(llmRequest.config?.toolConfig).toBeUndefined();
    expect(llmRequest.contents).toHaveLength(1);
    expect(mockCaches.create).not.toHaveBeenCalled();
  });

  it('validates plain cacheMetadata before mutating llmRequest on reuse', async () => {
    const llmRequest = createTestRequest({contentsCount: 3});
    const originalContents = structuredClone(llmRequest.contents);
    const fingerprint = generateCacheFingerprint(llmRequest, 2, mockClient);
    llmRequest.cacheMetadata = {
      cacheName: 'projects/test/locations/us-central1/cachedContents/invalid1',
      expireTime: nowMs + 1_800_000,
      fingerprint,
      invocationsUsed: -1,
      contentsCount: 2,
      createdAt: nowMs - 60_000,
    };

    await expect(manager.handleContextCaching(llmRequest)).rejects.toThrow(
      RangeError,
    );

    expect(llmRequest.config?.cachedContent).toBeUndefined();
    expect(llmRequest.config?.systemInstruction).toBe('Test instruction');
    expect(llmRequest.config?.tools).toHaveLength(1);
    expect(llmRequest.config?.toolConfig).toBeDefined();
    expect(llmRequest.contents).toEqual(originalContents);
  });

  it('validates malformed plain cacheMetadata on invalidation, fingerprint-only, and CallableTool paths', async () => {
    const expiredEmptyNameReq = createTestRequest({contentsCount: 3});
    expiredEmptyNameReq.cacheMetadata = {
      cacheName: '',
      expireTime: 0,
      invocationsUsed: 1,
      fingerprint: 'abc',
      contentsCount: 0,
      createdAt: 0,
    };

    await expect(
      manager.handleContextCaching(expiredEmptyNameReq),
    ).rejects.toThrow(InputValidationError);
    expect(mockCaches.delete).not.toHaveBeenCalled();
    expect(mockCaches.create).not.toHaveBeenCalled();

    const negativeCountReq = createTestRequest({contentsCount: 3});
    negativeCountReq.cacheMetadata = {
      fingerprint: 'abc',
      contentsCount: -1,
    };

    await expect(
      manager.handleContextCaching(negativeCountReq),
    ).rejects.toThrow(RangeError);
    expect(mockCaches.delete).not.toHaveBeenCalled();
    expect(mockCaches.create).not.toHaveBeenCalled();

    const callableTool: CallableTool = {
      tool: async () => ({
        functionDeclarations: [
          {name: 'clientTool', description: 'Client tool'},
        ],
      }),
      callTool: async () => [],
    };
    const callableMalformedReq = createTestRequest({contentsCount: 3});
    callableMalformedReq.cacheMetadata = {
      cacheName: '',
      expireTime: 0,
      invocationsUsed: 1,
      fingerprint: 'abc',
      contentsCount: 0,
      createdAt: 0,
    };
    if (callableMalformedReq.config) {
      callableMalformedReq.config.cachedContent =
        'projects/test/locations/us-central1/cachedContents/seed999';
      callableMalformedReq.config.tools = [callableTool];
    }

    await expect(
      manager.handleContextCaching(callableMalformedReq),
    ).rejects.toThrow(InputValidationError);
    expect(mockCaches.delete).not.toHaveBeenCalled();
    expect(callableMalformedReq.config?.cachedContent).toBe(
      'projects/test/locations/us-central1/cachedContents/seed999',
    );
  });

  it('attaches a pre-created seed cache on initial request without calling caches.create', async () => {
    const seedCacheName =
      'projects/test/locations/us-central1/cachedContents/static789';
    const staticConfig = createContextCacheConfig({
      cacheIntervals: 10,
      ttlSeconds: 3600,
    });
    const llmRequest = createTestRequest({
      cacheConfig: staticConfig,
      contentsCount: 3,
    });
    if (llmRequest.config) {
      llmRequest.config.cachedContent = seedCacheName;
    }
    const expectedFingerprint = generateCacheFingerprint(
      llmRequest,
      0,
      mockClient,
    );

    const result = await manager.handleContextCaching(llmRequest);

    expect(result?.cacheName).toBe(seedCacheName);
    expect(result?.fingerprint).toBe(expectedFingerprint);
    expect(result?.invocationsUsed).toBe(1);
    expect(result?.contentsCount).toBe(0);
    expect(result?.createdAt).toBeUndefined();
    expect(result?.expireTime).toBe(nowMs + 3_600_000);
    expect(llmRequest.config?.cachedContent).toBe(seedCacheName);
    expect(llmRequest.config?.systemInstruction).toBeUndefined();
    expect(llmRequest.config?.tools).toBeUndefined();
    expect(llmRequest.config?.toolConfig).toBeUndefined();
    expect(mockCaches.create).not.toHaveBeenCalled();
  });

  it('reuses, rolls over, and stops using a seed cache without deleting it', async () => {
    const seedCacheName =
      'projects/test/locations/us-central1/cachedContents/static789';
    const staticConfig = createContextCacheConfig({
      cacheIntervals: 2,
      ttlSeconds: 3600,
    });

    const turn1 = createTestRequest({
      cacheConfig: staticConfig,
      contentsCount: 3,
    });
    if (turn1.config) {
      turn1.config.cachedContent = seedCacheName;
    }
    const result1 = await manager.handleContextCaching(turn1);

    const turn2 = createTestRequest({
      cacheConfig: staticConfig,
      cacheMetadata: result1,
      contentsCount: 4,
    });
    if (turn2.config) {
      turn2.config.cachedContent = seedCacheName;
    }
    const result2 = await manager.handleContextCaching(turn2);
    expect(result2?.cacheName).toBe(seedCacheName);

    mockCaches.create.mockResolvedValue({
      name: 'projects/test/locations/us-central1/cachedContents/session123',
    });
    const exceededMetadata = result2
      ? createCacheMetadata({...result2, invocationsUsed: 3})
      : undefined;
    const turn3 = createTestRequest({
      cacheConfig: staticConfig,
      cacheMetadata: exceededMetadata,
      contentsCount: 0,
    });
    turn3.contents = [
      {role: 'user', parts: [{text: 'Turn 1 user'}]},
      {role: 'model', parts: [{text: 'Turn 1 model'}]},
      {role: 'user', parts: [{text: 'Turn 2 user'}]},
    ];
    if (turn3.config) {
      turn3.config.cachedContent = seedCacheName;
    }
    turn3.cacheableContentsTokenCount = 5000;

    const result3 = await manager.handleContextCaching(turn3);
    expect(result3?.cacheName).toBe(
      'projects/test/locations/us-central1/cachedContents/session123',
    );
    expect(result3?.contentsCount).toBe(2);
    expect(turn3.config?.cachedContent).toBe(
      'projects/test/locations/us-central1/cachedContents/session123',
    );
    expect(mockCaches.delete).not.toHaveBeenCalled();
    expect(mockCaches.create).toHaveBeenCalledTimes(1);

    mockCaches.create.mockClear();
    const expiredSeed = result2
      ? createCacheMetadata({
          ...result2,
          invocationsUsed: 1,
          expireTime: nowMs - 1_000_000,
        })
      : undefined;
    const turn4 = createTestRequest({
      cacheConfig: staticConfig,
      cacheMetadata: expiredSeed,
      contentsCount: 4,
    });
    if (turn4.config) {
      turn4.config.cachedContent = seedCacheName;
    }
    const result4 = await manager.handleContextCaching(turn4);
    expect(result4?.cacheName).toBeUndefined();
    expect(turn4.config?.cachedContent).toBeUndefined();
    expect(mockCaches.delete).not.toHaveBeenCalled();

    const turn5 = createTestRequest({
      model: 'gemini-2.5-pro',
      cacheConfig: staticConfig,
      cacheMetadata: result2,
      contentsCount: 6,
    });
    if (turn5.config) {
      turn5.config.cachedContent = seedCacheName;
    }
    const result5 = await manager.handleContextCaching(turn5);
    expect(result5?.cacheName).toBeUndefined();
    expect(turn5.config?.cachedContent).toBeUndefined();
    expect(mockCaches.delete).not.toHaveBeenCalled();

    const turn6 = createTestRequest({
      cacheConfig: staticConfig,
      cacheMetadata: result3
        ? createCacheMetadata({...result3, invocationsUsed: 3})
        : undefined,
      contentsCount: 4,
    });
    if (turn6.config) {
      turn6.config.cachedContent = seedCacheName;
    }
    await manager.handleContextCaching(turn6);
    expect(mockCaches.delete).toHaveBeenCalledTimes(1);
    expect(mockCaches.delete).toHaveBeenCalledWith({
      name: 'projects/test/locations/us-central1/cachedContents/session123',
    });

    mockCaches.delete.mockClear();
    const turn7Renamed = createTestRequest({
      cacheConfig: staticConfig,
      cacheMetadata: result2,
      contentsCount: 4,
    });
    if (turn7Renamed.config) {
      turn7Renamed.config.cachedContent =
        'projects/test/locations/us-central1/cachedContents/static999';
    }
    const result7Renamed = await manager.handleContextCaching(turn7Renamed);
    expect(result7Renamed?.cacheName).toBeUndefined();
    expect(turn7Renamed.config?.cachedContent).toBeUndefined();
    expect(mockCaches.delete).not.toHaveBeenCalled();

    const turn7Unset = createTestRequest({
      cacheConfig: staticConfig,
      cacheMetadata: result2,
      contentsCount: 4,
    });
    if (turn7Unset.config) {
      turn7Unset.config.cachedContent = undefined;
    }
    const result7Unset = await manager.handleContextCaching(turn7Unset);
    expect(result7Unset?.cacheName).toBeUndefined();
    expect(turn7Unset.config?.cachedContent).toBeUndefined();
    expect(mockCaches.delete).not.toHaveBeenCalled();
  });

  it('cleans up an invalid active cache and recreates when fingerprint matches', async () => {
    const llmRequest = createTestRequest();
    const fingerprint = generateCacheFingerprint(llmRequest, 3, mockClient);
    const expiredCache = createActiveCacheMetadata({
      invocationsUsed: 15,
      fingerprint,
      contentsCount: 3,
      nowMs,
    });
    llmRequest.cacheMetadata = expiredCache;
    llmRequest.cacheableContentsTokenCount = 5000;
    mockCaches.create.mockResolvedValue({
      name: 'projects/test/locations/us-central1/cachedContents/new456',
    });

    const result = await manager.handleContextCaching(llmRequest);

    expect(result?.cacheName).toBe(
      'projects/test/locations/us-central1/cachedContents/new456',
    );
    expect(mockCaches.delete).toHaveBeenCalledWith({
      name: expiredCache.cacheName,
    });
    expect(mockCaches.create).toHaveBeenCalledTimes(1);
  });

  it('cleans up an invalid active cache and returns fingerprint-only metadata when fingerprint mismatches', async () => {
    const llmRequest = createTestRequest({contentsCount: 5});
    const staleCache = createActiveCacheMetadata({
      invocationsUsed: 15,
      contentsCount: 3,
      fingerprint: 'oldFingerprint',
      nowMs,
    });
    llmRequest.cacheMetadata = staleCache;

    const result = await manager.handleContextCaching(llmRequest);

    expect(result?.cacheName).toBeUndefined();
    expect(result?.expireTime).toBeUndefined();
    expect(result?.invocationsUsed).toBeUndefined();
    expect(result?.createdAt).toBeUndefined();
    expect(result?.contentsCount).toBe(0);
    expect(mockCaches.delete).toHaveBeenCalledWith({
      name: staleCache.cacheName,
    });
    expect(mockCaches.create).not.toHaveBeenCalled();
  });

  it('invalidates an active cache when expired, exceeding intervals, or changing model or backend', async () => {
    const baseRequest = createTestRequest({contentsCount: 0});
    const baseMeta = await manager.handleContextCaching(baseRequest);
    const activeMeta = createCacheMetadata({
      cacheName: 'cachedContents/flashCache',
      expireTime: nowMs + 1_800_000,
      fingerprint: baseMeta?.fingerprint ?? '',
      invocationsUsed: 1,
      contentsCount: baseMeta?.contentsCount ?? 0,
      createdAt: nowMs,
    });

    const expiredMeta = createCacheMetadata({
      ...activeMeta,
      expireTime: nowMs - 1_000,
    });
    const expiredReq = createTestRequest({
      cacheMetadata: expiredMeta,
      contentsCount: 0,
    });
    expiredReq.cacheableContentsTokenCount = 5000;
    mockCaches.create.mockResolvedValue({name: 'cachedContents/refreshed'});
    const afterExpiry = await manager.handleContextCaching(expiredReq);
    expect(mockCaches.delete).toHaveBeenCalledWith({
      name: 'cachedContents/flashCache',
    });
    expect(afterExpiry?.cacheName).toBe('cachedContents/refreshed');

    mockCaches.delete.mockClear();
    mockCaches.create.mockClear();

    const overIntervalMeta = createCacheMetadata({
      ...activeMeta,
      invocationsUsed: 11,
    });
    const overIntervalReq = createTestRequest({
      cacheMetadata: overIntervalMeta,
      contentsCount: 0,
    });
    await manager.handleContextCaching(overIntervalReq);
    expect(mockCaches.delete).toHaveBeenCalledWith({
      name: 'cachedContents/flashCache',
    });

    mockCaches.delete.mockClear();

    const proRequest = createTestRequest({
      model: 'gemini-2.5-pro',
      cacheMetadata: activeMeta,
      contentsCount: 0,
    });
    const proMetadata = await manager.handleContextCaching(proRequest);
    expect(proMetadata?.cacheName).toBeUndefined();
    expect(proMetadata?.fingerprint).not.toBe(activeMeta.fingerprint);
    expect(mockCaches.delete).toHaveBeenCalledWith({
      name: 'cachedContents/flashCache',
    });

    const vertexMock = createMockClient({
      vertexai: true,
      project: 'proj-1',
      location: 'us-central1',
    });
    const vertexManager = new GeminiContextCacheManager({
      genaiClient: vertexMock.client,
      now: () => nowMs,
    });
    const vertexRequest = createTestRequest({
      cacheMetadata: activeMeta,
      contentsCount: 0,
    });
    const vertexMetadata =
      await vertexManager.handleContextCaching(vertexRequest);
    expect(vertexMetadata?.cacheName).toBeUndefined();
    expect(vertexMetadata?.fingerprint).not.toBe(activeMeta.fingerprint);
    expect(vertexMock.caches.delete).toHaveBeenCalledWith({
      name: 'cachedContents/flashCache',
    });
  });

  it('gates cache creation on the cacheable prefix rather than the full prompt', async () => {
    const llmRequest = createTestRequest({contentsCount: 0});
    llmRequest.contents = [
      {role: 'user', parts: [{text: 'Short prefix.'}]},
      {role: 'user', parts: [{text: 'word '.repeat(100_000)}]},
    ];
    llmRequest.cacheMetadata = createCacheMetadata({
      fingerprint: generateCacheFingerprint(llmRequest, 1, mockClient),
      contentsCount: 1,
    });
    llmRequest.cacheableContentsTokenCount = 75_000;

    expect(estimateCacheablePrefixTokens(llmRequest, 1)).toBeLessThan(2048);

    const result = await manager.handleContextCaching(llmRequest);

    expect(result?.cacheName).toBeUndefined();
    expect(mockCaches.create).not.toHaveBeenCalled();
  });

  it('grows the cacheable prefix when a turn completes and keeps the final content in the request', async () => {
    const firstUser: Content = {
      role: 'user',
      parts: [{text: 'First question'}],
    };
    const firstModel: Content = {
      role: 'model',
      parts: [{text: 'First answer'}],
    };
    const nextUser: Content = {role: 'user', parts: [{text: 'Next question'}]};

    const turn1 = createTestRequest({contentsCount: 0});
    turn1.contents = [firstUser];
    const meta1 = await manager.handleContextCaching(turn1);
    expect(meta1?.contentsCount).toBe(0);

    const turn2 = createTestRequest({
      cacheMetadata: meta1,
      contentsCount: 0,
    });
    turn2.contents = [firstUser, firstModel, nextUser];
    turn2.cacheableContentsTokenCount = 30_000;
    mockCaches.create.mockResolvedValue({
      name: 'cachedContents/grownPrefix',
    });

    const meta2 = await manager.handleContextCaching(turn2);
    expect(meta2?.cacheName).toBe('cachedContents/grownPrefix');
    expect(meta2?.contentsCount).toBe(2);
    expect(mockCaches.create).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          contents: [firstUser, firstModel],
        }),
      }),
    );
    expect(turn2.contents).toEqual([nextUser]);

    const onlyModelTurn = createTestRequest({
      cacheMetadata: meta1,
      contentsCount: 0,
    });
    onlyModelTurn.contents = [firstUser, firstModel];
    onlyModelTurn.cacheableContentsTokenCount = 30_000;
    mockCaches.create.mockResolvedValue({
      name: 'cachedContents/fullPrefix',
    });
    const metaFull = await manager.handleContextCaching(onlyModelTurn);
    expect(metaFull?.contentsCount).toBe(2);
    expect(onlyModelTurn.contents).toEqual([firstModel]);

    const reuseReq = createTestRequest({contentsCount: 0});
    reuseReq.contents = [nextUser];
    reuseReq.cacheMetadata = createCacheMetadata({
      cacheName: 'cachedContents/reuseSingle',
      expireTime: nowMs + 1_800_000,
      fingerprint: generateCacheFingerprint(reuseReq, 1, mockClient),
      invocationsUsed: 1,
      contentsCount: 1,
      createdAt: nowMs,
    });
    await manager.handleContextCaching(reuseReq);
    expect(reuseReq.contents).toEqual([nextUser]);
  });

  it('enforces model-specific minimum token floors and skips guessed floors for opaque endpoints', async () => {
    expect(minimumCacheTokens('gemini-2.5-flash')).toBe(2048);
    expect(minimumCacheTokens('gemini-3.1-pro-preview')).toBe(4096);
    expect(
      minimumCacheTokens(
        'projects/test/locations/us-central1/endpoints/tunedModel',
      ),
    ).toBeUndefined();

    const g25 = createTestRequest({
      model: 'gemini-2.5-flash',
      contentsCount: 0,
    });
    if (g25.config) {
      g25.config.systemInstruction = 'x'.repeat(12_000);
    }
    g25.cacheableContentsTokenCount = 3000;
    g25.cacheMetadata = createCacheMetadata({
      fingerprint: generateCacheFingerprint(g25, 0, mockClient),
      contentsCount: 0,
    });
    mockCaches.create.mockResolvedValue({name: 'cachedContents/gemini25'});
    const g25Result = await manager.handleContextCaching(g25);
    expect(g25Result?.cacheName).toBe('cachedContents/gemini25');

    mockCaches.create.mockClear();

    const g3 = createTestRequest({
      model: 'gemini-3.1-pro-preview',
      contentsCount: 0,
    });
    if (g3.config) {
      g3.config.systemInstruction = 'x'.repeat(12_000);
    }
    g3.cacheableContentsTokenCount = 3000;
    g3.cacheMetadata = createCacheMetadata({
      fingerprint: generateCacheFingerprint(g3, 0, mockClient),
      contentsCount: 0,
    });
    const g3Result = await manager.handleContextCaching(g3);
    expect(g3Result?.cacheName).toBeUndefined();
    expect(mockCaches.create).not.toHaveBeenCalled();

    const opaque = createTestRequest({
      model: 'projects/test/locations/us-central1/endpoints/tunedModel',
      contentsCount: 0,
    });
    if (opaque.config) {
      opaque.config.systemInstruction = 'x'.repeat(12_000);
    }
    opaque.cacheableContentsTokenCount = 3000;
    opaque.cacheMetadata = createCacheMetadata({
      fingerprint: generateCacheFingerprint(opaque, 0, mockClient),
      contentsCount: 0,
    });
    mockCaches.create.mockResolvedValue({name: 'cachedContents/tunedModel'});
    const opaqueResult = await manager.handleContextCaching(opaque);
    expect(opaqueResult?.cacheName).toBe('cachedContents/tunedModel');
    expect(mockCaches.create).toHaveBeenCalledTimes(1);
  });

  it('preserves contentsCount and prefix fingerprint across creation failures and sub-threshold turns', async () => {
    const initialReq = createTestRequest({contentsCount: 5});
    const originalFp = generateCacheFingerprint(initialReq, 2, mockClient);
    const firstMetadata = createCacheMetadata({
      fingerprint: originalFp,
      contentsCount: 2,
    });
    initialReq.cacheMetadata = firstMetadata;

    const result = await manager.handleContextCaching(initialReq);

    expect(result?.cacheName).toBeUndefined();
    expect(result?.contentsCount).toBe(2);
    expect(result?.fingerprint).toBe(originalFp);

    let rollingMetadata: CacheMetadata | undefined;
    const seenFingerprints = new Set<string>();
    const seenCounts: number[] = [];
    for (let turn = 0; turn < 3; turn++) {
      const req = createTestRequest({
        cacheMetadata: rollingMetadata,
        contentsCount: 1 + turn * 2,
      });
      const turnMeta = await manager.handleContextCaching(req);
      expect(turnMeta?.cacheName).toBeUndefined();
      if (turnMeta) {
        seenFingerprints.add(turnMeta.fingerprint);
        seenCounts.push(turnMeta.contentsCount);
        rollingMetadata = turnMeta;
      }
    }
    expect(seenFingerprints.size).toBe(1);
    expect(seenCounts).toEqual([0, 0, 0]);
  });

  it('keeps dynamic user instructions out of the cached prefix once a model turn completes', async () => {
    const dynamicInstruction: Content = {
      role: 'user',
      parts: [{text: 'Turn context: locale=en-US'}],
    };
    const userMsg: Content = {
      role: 'user',
      parts: [{text: 'What time is it?'}],
    };
    const modelCall: Content = {
      role: 'model',
      parts: [{functionCall: {name: 'getTime', args: {}}}],
    };
    const toolResponse: Content = {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'getTime',
            response: {time: '12:00'},
          },
        },
      ],
    };

    const req1 = createTestRequest({contentsCount: 0});
    req1.contents = [dynamicInstruction, userMsg];
    const meta1 = await manager.handleContextCaching(req1);
    expect(meta1?.contentsCount).toBe(0);

    const req2 = createTestRequest({
      cacheMetadata: meta1,
      contentsCount: 0,
    });
    req2.contents = [userMsg, modelCall, dynamicInstruction, toolResponse];
    req2.cacheableContentsTokenCount = 30_000;
    mockCaches.create.mockResolvedValue({name: 'cachedContents/new789'});

    const meta2 = await manager.handleContextCaching(req2);
    expect(meta2?.cacheName).toBe('cachedContents/new789');
    expect(meta2?.contentsCount).toBe(2);
    expect(mockCaches.create).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          contents: [userMsg, modelCall],
        }),
      }),
    );
  });

  it('handles minTokens gating on previous request token count', async () => {
    const strictConfig = createContextCacheConfig({minTokens: 2048});
    const turn1 = createTestRequest({
      cacheConfig: strictConfig,
      contentsCount: 0,
    });
    const meta1 = await manager.handleContextCaching(turn1);

    const turn2 = createTestRequest({
      cacheConfig: strictConfig,
      cacheMetadata: meta1,
      contentsCount: 0,
    });
    turn2.cacheableContentsTokenCount = 1024;
    const meta2 = await manager.handleContextCaching(turn2);

    expect(meta2?.cacheName).toBeUndefined();
    expect(mockCaches.create).not.toHaveBeenCalled();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'skips cache creation when cacheableContentsTokenCount is non-finite (%s)',
    async (nonFiniteCount) => {
      const strictConfig = createContextCacheConfig({minTokens: 2048});
      const opaqueModel =
        'projects/test/locations/us-central1/endpoints/tunedModel';
      const req = createTestRequest({
        model: opaqueModel,
        cacheConfig: strictConfig,
        contentsCount: 0,
      });
      req.cacheableContentsTokenCount = nonFiniteCount;
      req.cacheMetadata = createCacheMetadata({
        fingerprint: generateCacheFingerprint(req, 0, mockClient),
        contentsCount: 0,
      });

      expect(estimateCacheablePrefixTokens(req, 0)).toBe(0);

      const result = await manager.handleContextCaching(req);
      expect(result?.cacheName).toBeUndefined();
      expect(mockCaches.create).not.toHaveBeenCalled();
    },
  );

  it('parses server expireTime, passes createHttpOptions, and redacts httpOptions from debug logs', async () => {
    const serverExpireIso = '2033-05-18T03:33:20.000Z';
    const expectedExpireMs = Date.parse(serverExpireIso);
    mockCaches.create.mockResolvedValue({
      name: 'projects/test/locations/us-central1/cachedContents/test123',
      expireTime: serverExpireIso,
    });

    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const req = createTestRequest({contentsCount: 0});
    req.cacheConfig = createContextCacheConfig({
      cacheIntervals: 10,
      ttlSeconds: 1800,
      minTokens: 0,
      createHttpOptions: {
        timeout: 10_000,
        headers: {Authorization: 'Bearer super-secret-token'},
      },
    });
    req.cacheableContentsTokenCount = 5000;
    req.cacheMetadata = createCacheMetadata({
      fingerprint: generateCacheFingerprint(req, 0, mockClient),
      contentsCount: 0,
    });

    const result = await manager.handleContextCaching(req);

    expect(result?.expireTime).toBe(expectedExpireMs);
    expect(mockCaches.create).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({
          httpOptions: {
            timeout: 10_000,
            headers: {Authorization: 'Bearer super-secret-token'},
          },
        }),
      }),
    );

    const debugMessages = debugSpy.mock.calls.flat().join('\n');
    expect(debugMessages).toContain('Creating cache with model');
    expect(debugMessages).not.toContain('super-secret-token');
    expect(debugMessages).not.toContain('Authorization');
  });

  it('omits httpOptions on cache creation when createHttpOptions is unset', async () => {
    mockCaches.create.mockResolvedValue({
      name: 'projects/test/locations/us-central1/cachedContents/test123',
    });
    const req = createTestRequest({contentsCount: 0});
    req.cacheableContentsTokenCount = 5000;
    req.cacheMetadata = createCacheMetadata({
      fingerprint: generateCacheFingerprint(req, 0, mockClient),
      contentsCount: 0,
    });

    await manager.handleContextCaching(req);

    const createCallArgs = mockCaches.create.mock.calls[0]?.[0];
    expect(createCallArgs?.config?.httpOptions).toBeUndefined();
  });

  it('remembers explicit caching refusal per client and scope, warns once, and keeps supported models working', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const refusalError = new ApiError({
      status: 400,
      message:
        'Model `gemini-4-hydrogen` does not support explicit context caching.',
    });
    expect(isExplicitCachingUnsupported(refusalError)).toBe(true);
    mockCaches.create
      .mockRejectedValueOnce(refusalError)
      .mockResolvedValueOnce({name: 'cachedContents/gemini25'});

    const g4Turn1 = createTestRequest({
      model: 'gemini-4-hydrogen',
      contentsCount: 1,
    });
    const g4Meta1 = await manager.handleContextCaching(g4Turn1);

    const g4Turn2 = createTestRequest({
      model: 'gemini-4-hydrogen',
      cacheMetadata: g4Meta1,
      contentsCount: 3,
    });
    g4Turn2.cacheableContentsTokenCount = 10_000;
    const g4Meta2 = await manager.handleContextCaching(g4Turn2);
    expect(g4Meta2?.cacheName).toBeUndefined();
    expect(g4Turn2.config?.cachedContent).toBeUndefined();
    expect(g4Turn2.contents).toHaveLength(3);

    const laterManager = new GeminiContextCacheManager({
      genaiClient: mockClient,
      now: () => nowMs,
    });
    const g4Turn3 = createTestRequest({
      model: 'gemini-4-hydrogen',
      cacheMetadata: g4Meta2,
      contentsCount: 5,
    });
    g4Turn3.cacheableContentsTokenCount = 15_000;
    const g4Meta3 = await laterManager.handleContextCaching(g4Turn3);
    expect(g4Meta3?.cacheName).toBeUndefined();
    expect(g4Turn3.config?.cachedContent).toBeUndefined();

    expect(mockCaches.create).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toContain('gemini-4-hydrogen');
    expect(warnSpy.mock.calls[0]?.[0]).toContain(
      'ContextCacheConfig has no effect',
    );

    const supportedTurn1 = createTestRequest({
      model: 'gemini-2.5-flash',
      contentsCount: 0,
    });
    if (supportedTurn1.config) {
      supportedTurn1.config.systemInstruction = 'x'.repeat(12_000);
    }
    const supportedMeta1 = await manager.handleContextCaching(supportedTurn1);

    const supportedTurn2 = createTestRequest({
      model: 'gemini-2.5-flash',
      cacheMetadata: supportedMeta1,
      contentsCount: 0,
    });
    if (supportedTurn2.config) {
      supportedTurn2.config.systemInstruction = 'x'.repeat(12_000);
    }
    supportedTurn2.cacheableContentsTokenCount = 4000;
    const supportedMeta2 = await manager.handleContextCaching(supportedTurn2);
    expect(supportedMeta2?.cacheName).toBe('cachedContents/gemini25');
    expect(mockCaches.create).toHaveBeenCalledTimes(2);

    const vertexMock = createMockClient({
      vertexai: true,
      project: 'proj-1',
      location: 'us-central1',
    });
    vertexMock.caches.create.mockResolvedValue({
      name: 'cachedContents/vertexCache',
    });
    const vertexManager = new GeminiContextCacheManager({
      genaiClient: vertexMock.client,
      now: () => nowMs,
    });
    const vTurn1 = createTestRequest({
      model: 'gemini-4-hydrogen',
      contentsCount: 1,
    });
    const vMeta1 = await vertexManager.handleContextCaching(vTurn1);
    const vTurn2 = createTestRequest({
      model: 'gemini-4-hydrogen',
      cacheMetadata: vMeta1,
      contentsCount: 3,
    });
    vTurn2.cacheableContentsTokenCount = 10_000;
    const vMeta2 = await vertexManager.handleContextCaching(vTurn2);
    expect(vMeta2?.cacheName).toBe('cachedContents/vertexCache');
  });

  it('retries sub-minimum 400 errors on later larger turns and cleans up active cache when switching to a refusing model', async () => {
    const subMinError = new ApiError({
      status: 400,
      message:
        'The cached content is of 507 tokens. The minimum token count to start explicit caching is 4096.',
    });
    expect(isExplicitCachingUnsupported(subMinError)).toBe(false);
    mockCaches.create
      .mockRejectedValueOnce(subMinError)
      .mockResolvedValueOnce({name: 'cachedContents/createdAfterGrowth'});

    const endpointModel =
      'projects/test/locations/us-central1/endpoints/tunedModel';
    const turn1 = createTestRequest({model: endpointModel, contentsCount: 1});
    const meta1 = await manager.handleContextCaching(turn1);

    const turn2 = createTestRequest({
      model: endpointModel,
      cacheMetadata: meta1,
      contentsCount: 1,
    });
    turn2.cacheableContentsTokenCount = 600;
    const meta2 = await manager.handleContextCaching(turn2);
    expect(meta2?.cacheName).toBeUndefined();

    const turn3 = createTestRequest({
      model: endpointModel,
      cacheMetadata: meta2,
      contentsCount: 3,
    });
    turn3.cacheableContentsTokenCount = 8000;
    const meta3 = await manager.handleContextCaching(turn3);
    expect(mockCaches.create).toHaveBeenCalledTimes(2);
    expect(meta3?.cacheName).toBe('cachedContents/createdAfterGrowth');

    const switchMock = createMockClient();
    const switchManager = new GeminiContextCacheManager({
      genaiClient: switchMock.client,
      now: () => nowMs,
    });
    switchMock.caches.create.mockRejectedValueOnce(
      new ApiError({
        status: 400,
        message: 'Explicit caching is not supported for models/gemini-4-test.',
      }),
    );
    const flashMeta = await switchManager.handleContextCaching(
      createTestRequest({contentsCount: 0}),
    );
    const activeFlash = createCacheMetadata({
      cacheName: 'cachedContents/flashCache',
      expireTime: nowMs + 1_800_000,
      fingerprint: flashMeta?.fingerprint ?? '',
      invocationsUsed: 1,
      contentsCount: 0,
      createdAt: nowMs,
    });

    const g4Switch1 = createTestRequest({
      model: 'gemini-4-test',
      cacheMetadata: activeFlash,
      contentsCount: 1,
    });
    g4Switch1.cacheableContentsTokenCount = 10_000;
    const g4Meta1 = await switchManager.handleContextCaching(g4Switch1);
    expect(g4Meta1?.cacheName).toBeUndefined();
    expect(switchMock.caches.delete).toHaveBeenCalledWith({
      name: 'cachedContents/flashCache',
    });
    expect(switchMock.caches.create).not.toHaveBeenCalled();

    const g4Switch2 = createTestRequest({
      model: 'gemini-4-test',
      cacheMetadata: g4Meta1,
      contentsCount: 2,
    });
    g4Switch2.cacheableContentsTokenCount = 12_000;
    const g4Meta2 = await switchManager.handleContextCaching(g4Switch2);
    const g4Switch3 = createTestRequest({
      model: 'gemini-4-test',
      cacheMetadata: g4Meta2,
      contentsCount: 3,
    });
    g4Switch3.cacheableContentsTokenCount = 14_000;
    await switchManager.handleContextCaching(g4Switch3);
    expect(switchMock.caches.create).toHaveBeenCalledTimes(1);
  });

  it('rethrows cancellation errors and logs non-cancellation errors on cleanup and create', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const deleteErr = new Error('delete failed');
    mockCaches.delete.mockRejectedValueOnce(deleteErr);
    await manager.cleanupCache('cachedContents/err');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to cleanup cache cachedContents/err'),
    );

    const abortController = new AbortController();
    const abortErr = new DOMException('Aborted', 'AbortError');
    abortController.abort(abortErr);
    mockCaches.delete.mockRejectedValueOnce(abortErr);
    await expect(
      manager.cleanupCache('cachedContents/aborted', abortController.signal),
    ).rejects.toThrow(abortErr);

    const createReq = createTestRequest({contentsCount: 0});
    createReq.cacheableContentsTokenCount = 5000;
    createReq.cacheMetadata = createCacheMetadata({
      fingerprint: generateCacheFingerprint(createReq, 0, mockClient),
      contentsCount: 0,
    });
    mockCaches.create.mockRejectedValueOnce(abortErr);
    await expect(
      manager.handleContextCaching(createReq, abortController.signal),
    ).rejects.toThrow(abortErr);
  });

  it('populates cacheMetadata onto LlmResponse without incrementing invocationsUsed', () => {
    const withUsage: LlmResponse = {
      usageMetadata: {cachedContentTokenCount: 800, promptTokenCount: 1000},
    };
    const metadata = createActiveCacheMetadata({invocationsUsed: 3, nowMs});

    manager.populateCacheMetadataInResponse(withUsage, metadata);

    expect(withUsage.cacheMetadata).toEqual(metadata);
    expect(withUsage.cacheMetadata).not.toBe(metadata);
    expect(withUsage.cacheMetadata?.invocationsUsed).toBe(3);

    const withoutUsage: LlmResponse = {};
    manager.populateCacheMetadataInResponse(withoutUsage, metadata);
    expect(withoutUsage.cacheMetadata).toEqual(metadata);
    expect(withoutUsage.cacheMetadata).not.toHaveProperty('usageMetadata');
  });

  it.each([
    'cachedContents/../models/123',
    'cachedContents/123?query=1',
    'cachedContents/123#frag',
    'cachedContents/123%2f456',
    'cachedContents/123\r\n456',
    'projects/proj-1/locations/us-central1/models/gemini-2.5-flash',
    '',
  ])(
    'rejects invalid config.cachedContent %s in handleContextCaching without mutating request or calling RPCs',
    async (invalidSeed) => {
      const llmRequest = createTestRequest({contentsCount: 2});
      const originalContents = structuredClone(llmRequest.contents);
      if (llmRequest.config) {
        llmRequest.config.cachedContent = invalidSeed;
      }

      await expect(manager.handleContextCaching(llmRequest)).rejects.toThrow(
        InputValidationError,
      );
      expect(llmRequest.contents).toEqual(originalContents);
      expect(llmRequest.config?.systemInstruction).toBe('Test instruction');
      expect(mockCaches.create).not.toHaveBeenCalled();
      expect(mockCaches.delete).not.toHaveBeenCalled();
    },
  );

  it.each([
    'cachedContents/../models/123',
    'cachedContents/123?alt=media',
    'cachedContents/123#hash',
    'cachedContents/123%2e%2e',
    'cachedContents/123\x00',
    'projects/proj-1/locations/us-central1/models/gemini-2.5-flash',
  ])(
    'logs a warning and skips caches.delete in cleanupCache for invalid cacheName %s',
    async (invalidCacheName) => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

      await manager.cleanupCache(invalidCacheName);

      expect(mockCaches.delete).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Skipping cache cleanup for invalid cache name',
        ),
      );
    },
  );

  it('enforces configured Vertex project and location scope in cleanupCache', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const vertexMock = createMockClient({
      vertexai: true,
      project: 'proj-alpha',
      location: 'us-central1',
    });
    const vertexManager = new GeminiContextCacheManager({
      genaiClient: vertexMock.client,
      now: () => nowMs,
    });

    await vertexManager.cleanupCache(
      'projects/proj-other/locations/us-central1/cachedContents/123',
    );
    expect(vertexMock.caches.delete).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('does not match configured project'),
    );

    await vertexManager.cleanupCache(
      'projects/proj-alpha/locations/europe-west4/cachedContents/123',
    );
    expect(vertexMock.caches.delete).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('does not match configured location'),
    );

    await vertexManager.cleanupCache(
      'projects/proj-alpha/locations/us-central1/cachedContents/123',
    );
    expect(vertexMock.caches.delete).toHaveBeenCalledWith({
      name: 'projects/proj-alpha/locations/us-central1/cachedContents/123',
    });

    vertexMock.caches.delete.mockClear();
    await vertexManager.cleanupCache(
      'projects/123456789/locations/us-central1/cachedContents/456',
    );
    expect(vertexMock.caches.delete).toHaveBeenCalledWith({
      name: 'projects/123456789/locations/us-central1/cachedContents/456',
    });

    vertexMock.caches.delete.mockClear();
    await vertexManager.cleanupCache('cachedContents/relativeCache');
    expect(vertexMock.caches.delete).toHaveBeenCalledWith({
      name: 'cachedContents/relativeCache',
    });

    vertexMock.caches.delete.mockClear();
    await vertexManager.cleanupCache('bareCache123');
    expect(vertexMock.caches.delete).toHaveBeenCalledWith({
      name: 'bareCache123',
    });

    vertexMock.caches.delete.mockClear();
    await vertexManager.cleanupCache(
      'locations/europe-west4/cachedContents/123',
    );
    expect(vertexMock.caches.delete).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('does not match configured location'),
    );

    await vertexManager.cleanupCache(
      'locations/us-central1/cachedContents/123',
    );
    expect(vertexMock.caches.delete).toHaveBeenCalledWith({
      name: 'locations/us-central1/cachedContents/123',
    });

    const numericVertexMock = createMockClient({
      vertexai: true,
      project: '111111',
      location: 'us-central1',
    });
    const numericVertexManager = new GeminiContextCacheManager({
      genaiClient: numericVertexMock.client,
      now: () => nowMs,
    });
    await numericVertexManager.cleanupCache(
      'projects/222222/locations/us-central1/cachedContents/456',
    );
    expect(numericVertexMock.caches.delete).not.toHaveBeenCalled();
  });

  it('warns without logging success or calling caches.delete when caches.create returns an invalid cache name', async () => {
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const llmRequest = createTestRequest({contentsCount: 0});
    llmRequest.config = {
      ...llmRequest.config,
      systemInstruction: 'word '.repeat(5000),
    };
    const meta1 = await manager.handleContextCaching(llmRequest);
    llmRequest.cacheMetadata = meta1;
    llmRequest.cacheableContentsTokenCount = 5000;
    mockCaches.create.mockResolvedValue({
      name: '../invalid/cachedContents/123',
    });
    infoSpy.mockClear();
    warnSpy.mockClear();

    const meta2 = await manager.handleContextCaching(llmRequest);

    expect(meta2?.cacheName).toBeUndefined();
    expect(mockCaches.delete).not.toHaveBeenCalled();
    expect(infoSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('Cache created successfully'),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('unvalidated remote cache'),
    );
  });
});

describe('GeminiContextCacheManager helpers', () => {
  it('finds cacheable content count across empty, user-only, and multi-tool turns', () => {
    expect(findCountOfContentsToCache([])).toBe(0);

    const userMsg: Content = {
      role: 'user',
      parts: [{text: 'Find weather and news'}],
    };
    const modelCall1: Content = {
      role: 'model',
      parts: [{functionCall: {name: 'getWeather', args: {city: 'NYC'}}}],
    };
    const toolResp1: Content = {
      role: 'user',
      parts: [
        {functionResponse: {name: 'getWeather', response: {temp: '72F'}}},
      ],
    };
    const modelCall2: Content = {
      role: 'model',
      parts: [{functionCall: {name: 'getNews', args: {topic: 'tech'}}}],
    };
    const toolResp2: Content = {
      role: 'user',
      parts: [
        {functionResponse: {name: 'getNews', response: {headline: 'AI'}}},
      ],
    };
    const finalModel: Content = {
      role: 'model',
      parts: [{text: 'Weather is 72F.'}],
    };

    expect(findCountOfContentsToCache([userMsg])).toBe(0);
    expect(findCountOfContentsToCache([userMsg, modelCall1, toolResp1])).toBe(
      2,
    );
    expect(
      findCountOfContentsToCache([
        userMsg,
        modelCall1,
        toolResp1,
        modelCall2,
        toolResp2,
      ]),
    ).toBe(4);
    expect(
      findCountOfContentsToCache([
        userMsg,
        modelCall1,
        toolResp1,
        modelCall2,
        toolResp2,
        finalModel,
      ]),
    ).toBe(6);
  });

  it('canonicalizes tools, argument maps, non-JSON values, and ignores trailing contents in fingerprints', () => {
    const {client} = createMockClient();
    const {client: baseUrlClient} = createMockClient({
      baseUrl: 'https://proxy.example.com',
    });
    expect(getCacheScope(client)).toEqual({backend: 'gemini'});
    expect(getCacheScope(baseUrlClient)).toEqual({
      backend: 'gemini',
      baseUrl: 'https://proxy.example.com',
    });

    const req1 = createTestRequest();
    const req2 = createTestRequest();
    expect(generateCacheFingerprint(req1, 2, client)).toBe(
      generateCacheFingerprint(req2, 2, client),
    );

    const noToolsReq = createTestRequest();
    if (noToolsReq.config) {
      noToolsReq.config.tools = [];
      noToolsReq.config.toolConfig = undefined;
    }
    expect(generateCacheFingerprint(req1, 2, client)).not.toBe(
      generateCacheFingerprint(noToolsReq, 2, client),
    );

    const noneModeReq = createTestRequest();
    if (noneModeReq.config) {
      noneModeReq.config.toolConfig = {
        functionCallingConfig: {mode: FunctionCallingConfigMode.NONE},
      };
    }
    expect(generateCacheFingerprint(req1, 2, client)).not.toBe(
      generateCacheFingerprint(noneModeReq, 2, client),
    );

    const changedInstructionReq = createTestRequest();
    if (changedInstructionReq.config) {
      changedInstructionReq.config.systemInstruction =
        'A different instruction';
    }
    expect(generateCacheFingerprint(req1, 2, client)).not.toBe(
      generateCacheFingerprint(changedInstructionReq, 2, client),
    );

    const mapA = createTestRequest({contentsCount: 0});
    const mapB = createTestRequest({contentsCount: 0});
    mapA.contents = [
      {
        role: 'model',
        parts: [{functionCall: {name: 'lookup', args: {first: 1, second: 2}}}],
      },
    ];
    mapB.contents = [
      {
        role: 'model',
        parts: [{functionCall: {name: 'lookup', args: {second: 2, first: 1}}}],
      },
    ];
    expect(generateCacheFingerprint(mapA, 1, client)).toBe(
      generateCacheFingerprint(mapB, 1, client),
    );

    const declAlpha = {name: 'alpha', description: 'a'};
    const declBeta = {name: 'beta', description: 'b'};
    const toolsAb = createTestRequest({contentsCount: 1});
    const toolsBa = createTestRequest({contentsCount: 1});
    if (toolsAb.config && toolsBa.config) {
      toolsAb.config.tools = [
        {functionDeclarations: [declAlpha]},
        {functionDeclarations: [declBeta]},
      ];
      toolsBa.config.tools = [
        {functionDeclarations: [declBeta]},
        {functionDeclarations: [declAlpha]},
      ];
    }
    expect(generateCacheFingerprint(toolsAb, 1, client)).toBe(
      generateCacheFingerprint(toolsBa, 1, client),
    );

    const declsAb = createTestRequest({contentsCount: 1});
    const declsBa = createTestRequest({contentsCount: 1});
    if (declsAb.config && declsBa.config) {
      declsAb.config.tools = [{functionDeclarations: [declAlpha, declBeta]}];
      declsBa.config.tools = [{functionDeclarations: [declBeta, declAlpha]}];
    }
    expect(generateCacheFingerprint(declsAb, 1, client)).toBe(
      generateCacheFingerprint(declsBa, 1, client),
    );

    const trailingReq = createTestRequest({contentsCount: 3});
    const fpBefore = generateCacheFingerprint(trailingReq, 2, client);
    trailingReq.contents.push({
      role: 'user',
      parts: [{text: 'A new turn'}],
    });
    expect(generateCacheFingerprint(trailingReq, 2, client)).toBe(fpBefore);

    const cyclicArgs: Record<string, unknown> = {
      bytes: new Uint8Array([1, 2, 3]),
      when: new Date(1_700_000_000_000),
      big: BigInt(42),
    };
    cyclicArgs['loop'] = cyclicArgs;
    const nonJsonReq = createTestRequest({contentsCount: 0});
    nonJsonReq.contents = [
      {
        role: 'model',
        parts: [{functionCall: {name: 'complex', args: cyclicArgs}}],
      },
    ];
    expect(generateCacheFingerprint(nonJsonReq, 1, client)).toHaveLength(16);
  });

  it('estimates request and prefix tokens and applies cache to request', () => {
    const req = createTestRequest({contentsCount: 2});
    req.cacheableContentsTokenCount = 1000;
    expect(estimateRequestTokens(req)).toBeGreaterThan(0);
    expect(estimateCacheablePrefixTokens(req, 2)).toBe(1000);

    const noTextReq: LlmRequest = {
      model: 'gemini-2.5-flash',
      contents: [
        {
          role: 'user',
          parts: [{inlineData: {data: 'AA==', mimeType: 'image/png'}}],
        },
      ],
      liveConnectConfig: {},
      toolsDict: {},
      cacheableContentsTokenCount: 2500,
    };
    expect(estimateCacheablePrefixTokens(noTextReq, 0)).toBe(2500);

    applyCacheToRequest(req, 'cachedContents/applied', 1);
    expect(req.config?.cachedContent).toBe('cachedContents/applied');
    expect(req.config?.systemInstruction).toBeUndefined();
    expect(req.config?.tools).toBeUndefined();
    expect(req.config?.toolConfig).toBeUndefined();
    expect(req.contents).toHaveLength(1);
  });

  it('rejects invalid cache names and clamps negative or NaN counts in applyCacheToRequest', () => {
    const req = createTestRequest({contentsCount: 3});
    const originalContents = structuredClone(req.contents);

    for (const invalidName of [
      'cachedContents/../models/1',
      'cachedContents/1?x=1',
      'cachedContents/1#y',
      'cachedContents/1%2f2',
      'cachedContents/1\n2',
      'projects/p/locations/us-central1/models/1',
    ]) {
      expect(() => applyCacheToRequest(req, invalidName, 1)).toThrow(
        InputValidationError,
      );
    }
    expect(req.contents).toEqual(originalContents);
    expect(req.config?.systemInstruction).toBe('Test instruction');
    expect(req.config?.cachedContent).toBeUndefined();

    const negReq = createTestRequest({contentsCount: 3});
    const expectedNegContents = structuredClone(negReq.contents);
    applyCacheToRequest(negReq, 'cachedContents/clampedNeg', -2);
    expect(negReq.contents).toEqual(expectedNegContents);
    expect(negReq.config?.cachedContent).toBe('cachedContents/clampedNeg');

    const nanReq = createTestRequest({contentsCount: 3});
    const expectedNanContents = structuredClone(nanReq.contents);
    applyCacheToRequest(nanReq, 'cachedContents/clampedNan', Number.NaN);
    expect(nanReq.contents).toEqual(expectedNanContents);
  });

  it('clamps negative and NaN cacheContentsCount to 0 in estimateRequestTokens and estimateCacheablePrefixTokens', () => {
    const req = createTestRequest({contentsCount: 0});
    req.config = {systemInstruction: 'abcd'};
    req.contents = [
      {role: 'user', parts: [{text: 'a'.repeat(400)}]},
      {role: 'model', parts: [{text: 'b'.repeat(400)}]},
      {role: 'user', parts: [{text: 'c'.repeat(400)}]},
    ];
    req.cacheableContentsTokenCount = 301;

    const zeroTokens = estimateRequestTokens(req, 0);
    expect(zeroTokens).toBe(1);
    expect(estimateRequestTokens(req, -1)).toBe(zeroTokens);
    expect(estimateRequestTokens(req, -5)).toBe(zeroTokens);
    expect(estimateRequestTokens(req, Number.NaN)).toBe(zeroTokens);

    const zeroPrefixTokens = estimateCacheablePrefixTokens(req, 0);
    expect(estimateCacheablePrefixTokens(req, -1)).toBe(zeroPrefixTokens);
    expect(estimateCacheablePrefixTokens(req, Number.NaN)).toBe(
      zeroPrefixTokens,
    );
  });
});
