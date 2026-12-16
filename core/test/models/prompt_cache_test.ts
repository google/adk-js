/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type ContextCacheConfig,
  type LlmRequest,
  createContextCacheConfig,
} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {
  resolveCacheConfig,
  useOneHourTtl,
} from '../../src/models/prompt_cache.js';

function createRequest(params: {
  cacheConfig?: ContextCacheConfig;
  previousPromptTokens?: number;
}): LlmRequest {
  return {
    model: 'test-model',
    contents: [],
    liveConnectConfig: {},
    toolsDict: {},
    cacheConfig: params.cacheConfig,
    cacheableContentsTokenCount: params.previousPromptTokens,
  };
}

describe('resolveCacheConfig', () => {
  it('returns undefined when no cache config is present', () => {
    expect(resolveCacheConfig(createRequest({}))).toBeUndefined();
  });

  it('returns undefined when cacheConfig is unset even if prompt size is known', () => {
    expect(
      resolveCacheConfig(createRequest({previousPromptTokens: 10000})),
    ).toBeUndefined();
  });

  it('returns the normalized config before the first prompt size is known', () => {
    const cacheConfig = createContextCacheConfig({minTokens: 5000});

    const resolved = resolveCacheConfig(createRequest({cacheConfig}));
    expect(resolved).toEqual(cacheConfig);
    expect(Object.isFrozen(resolved)).toBe(true);
  });

  it('normalizes plain literal cacheConfig objects', () => {
    const resolved = resolveCacheConfig(
      createRequest({cacheConfig: {minTokens: 5000}}),
    );

    expect(resolved).toEqual({
      cacheIntervals: 10,
      ttlSeconds: 1800,
      minTokens: 5000,
    });
    expect(Object.isFrozen(resolved)).toBe(true);
  });

  it.each([
    {previousPromptTokens: 0, shouldResolve: false},
    {previousPromptTokens: 4999, shouldResolve: false},
    {previousPromptTokens: 5000, shouldResolve: true},
    {previousPromptTokens: 5001, shouldResolve: true},
  ])(
    'gates on minTokens when previousPromptTokens is $previousPromptTokens',
    ({previousPromptTokens, shouldResolve}) => {
      const cacheConfig = createContextCacheConfig({minTokens: 5000});
      const resolved = resolveCacheConfig(
        createRequest({cacheConfig, previousPromptTokens}),
      );

      if (shouldResolve) {
        expect(resolved).toEqual(cacheConfig);
      } else {
        expect(resolved).toBeUndefined();
      }
    },
  );

  it('treats a prompt size of zero as measured rather than unset', () => {
    const cacheConfig = createContextCacheConfig({minTokens: 1});

    expect(
      resolveCacheConfig(createRequest({cacheConfig, previousPromptTokens: 0})),
    ).toBeUndefined();
    expect(
      resolveCacheConfig(
        createRequest({
          cacheConfig: createContextCacheConfig({minTokens: 0}),
          previousPromptTokens: 0,
        }),
      ),
    ).toEqual({
      cacheIntervals: 10,
      ttlSeconds: 1800,
      minTokens: 0,
    });
  });

  it('rejects invalid cacheConfig objects instead of silently ignoring them', () => {
    expect(() =>
      resolveCacheConfig(createRequest({cacheConfig: {ttlSeconds: NaN}})),
    ).toThrow(RangeError);
    expect(() =>
      resolveCacheConfig(
        createRequest({
          cacheConfig: {ttl_seconds: 3600} as unknown as ContextCacheConfig,
        }),
      ),
    ).toThrow(/Unknown ContextCacheConfig option/);
    expect(() =>
      resolveCacheConfig(
        createRequest({cacheConfig: '' as unknown as ContextCacheConfig}),
      ),
    ).toThrow(TypeError);
  });
});

describe('useOneHourTtl', () => {
  it('returns false when ttlSeconds is omitted and defaults to 1800', () => {
    expect(useOneHourTtl({})).toBe(false);
  });

  it.each([
    {ttlSeconds: 1, expected: false},
    {ttlSeconds: 300, expected: false},
    {ttlSeconds: 3599, expected: false},
    {ttlSeconds: 3600, expected: true},
    {ttlSeconds: 86400, expected: true},
  ])(
    'returns $expected when ttlSeconds is $ttlSeconds',
    ({ttlSeconds, expected}) => {
      expect(useOneHourTtl(createContextCacheConfig({ttlSeconds}))).toBe(
        expected,
      );
    },
  );

  it('validates cacheConfig consistently with createContextCacheConfig', () => {
    expect(() => useOneHourTtl({ttlSeconds: NaN})).toThrow(RangeError);
    expect(() => useOneHourTtl({ttlSeconds: 0})).toThrow(RangeError);
    expect(() => useOneHourTtl({ttlSeconds: -1})).toThrow(RangeError);
    expect(() => useOneHourTtl({ttlSeconds: 1.5})).toThrow(RangeError);
    expect(() => useOneHourTtl({ttlSeconds: Infinity})).toThrow(RangeError);
    expect(() =>
      useOneHourTtl({ttl_seconds: 3600} as unknown as ContextCacheConfig),
    ).toThrow(/Unknown ContextCacheConfig option 'ttl_seconds'/);
    expect(() =>
      useOneHourTtl(undefined as unknown as ContextCacheConfig),
    ).toThrow(TypeError);
    expect(() => useOneHourTtl(null as unknown as ContextCacheConfig)).toThrow(
      TypeError,
    );
    expect(() => useOneHourTtl([] as unknown as ContextCacheConfig)).toThrow(
      TypeError,
    );
  });
});
