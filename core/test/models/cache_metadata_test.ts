/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CacheMetadata,
  createCacheMetadata,
  isCacheExpiringSoon,
  validateCacheMetadata,
} from '@google/adk';
import {afterEach, describe, expect, it, vi} from 'vitest';

const SAMPLE_CACHE_NAME =
  'projects/123/locations/us-central1/cachedContents/456';

describe('createCacheMetadata and validateCacheMetadata', () => {
  it('creates an active cache metadata object without createdAt', () => {
    const expireTime = 2000;
    const metadata = createCacheMetadata({
      cacheName: SAMPLE_CACHE_NAME,
      expireTime,
      fingerprint: 'abc123',
      invocationsUsed: 5,
      contentsCount: 3,
    });

    expect(metadata.cacheName).toBe(SAMPLE_CACHE_NAME);
    expect(metadata.expireTime).toBe(expireTime);
    expect(metadata.fingerprint).toBe('abc123');
    expect(metadata.invocationsUsed).toBe(5);
    expect(metadata.contentsCount).toBe(3);
    expect(metadata.createdAt).toBeUndefined();
    expect(Object.isFrozen(metadata)).toBe(true);
  });

  it('preserves optional createdAt when provided', () => {
    const metadata = createCacheMetadata({
      cacheName: SAMPLE_CACHE_NAME,
      expireTime: 2800,
      fingerprint: 'abc123',
      invocationsUsed: 3,
      contentsCount: 2,
      createdAt: 1000,
    });

    expect(metadata.createdAt).toBe(1000);
  });

  it('creates a fingerprint-only metadata object without active fields', () => {
    const metadata = createCacheMetadata({
      fingerprint: 'abc123',
      contentsCount: 5,
    });

    expect(metadata.fingerprint).toBe('abc123');
    expect(metadata.contentsCount).toBe(5);
    expect(metadata.cacheName).toBeUndefined();
    expect(metadata.expireTime).toBeUndefined();
    expect(metadata.invocationsUsed).toBeUndefined();
    expect(metadata.createdAt).toBeUndefined();
    expect(Object.isFrozen(metadata)).toBe(true);
  });

  it('returns an immutable shallow copy isolated from caller mutations', () => {
    const source: CacheMetadata = {
      cacheName: SAMPLE_CACHE_NAME,
      expireTime: 2800,
      fingerprint: 'abc123',
      invocationsUsed: 5,
      contentsCount: 3,
    };
    const frozen = createCacheMetadata(source);

    source.invocationsUsed = 99;
    expect(frozen.invocationsUsed).toBe(5);
    expect(() => {
      (frozen as CacheMetadata).invocationsUsed = 10;
    }).toThrow(TypeError);
  });

  it('validates zero and positive values for invocationsUsed and contentsCount', () => {
    expect(() =>
      validateCacheMetadata({
        cacheName: SAMPLE_CACHE_NAME,
        expireTime: 2800,
        fingerprint: 'abc123',
        invocationsUsed: 0,
        contentsCount: 0,
      }),
    ).not.toThrow();

    expect(() =>
      validateCacheMetadata({
        cacheName: SAMPLE_CACHE_NAME,
        expireTime: 2800,
        fingerprint: 'abc123',
        invocationsUsed: 10,
        contentsCount: 10,
      }),
    ).not.toThrow();
  });

  it('rejects partial active cache metadata states', () => {
    expect(() =>
      createCacheMetadata({
        cacheName: SAMPLE_CACHE_NAME,
        fingerprint: 'abc',
        contentsCount: 1,
      }),
    ).toThrow(/must all be defined/);

    expect(() =>
      createCacheMetadata({
        cacheName: SAMPLE_CACHE_NAME,
        expireTime: 2800,
        fingerprint: 'abc',
        contentsCount: 1,
      }),
    ).toThrow(/must all be defined/);

    expect(() =>
      createCacheMetadata({
        fingerprint: 'abc',
        invocationsUsed: 3,
        contentsCount: 1,
      }),
    ).toThrow(/must all be defined/);

    expect(() =>
      createCacheMetadata({
        fingerprint: 'abc',
        expireTime: 2800,
        contentsCount: 1,
      }),
    ).toThrow(/must all be defined/);

    expect(() =>
      createCacheMetadata({
        fingerprint: 'abc',
        expireTime: 2800,
        invocationsUsed: 3,
        contentsCount: 1,
      }),
    ).toThrow(/must all be defined/);
  });

  it('rejects null values in active fields rather than treating them as unset', () => {
    expect(() =>
      validateCacheMetadata({
        cacheName: null as unknown as string,
        fingerprint: 'abc',
        contentsCount: 1,
      }),
    ).toThrow(/must all be defined/);

    expect(() =>
      validateCacheMetadata({
        cacheName: null as unknown as string,
        expireTime: null as unknown as number,
        invocationsUsed: null as unknown as number,
        fingerprint: 'abc',
        contentsCount: 1,
      }),
    ).toThrow(/non-empty string/);
  });

  it('rejects invalid types, negative counts, non-finite numbers, and empty cacheName', () => {
    expect(() =>
      validateCacheMetadata(null as unknown as CacheMetadata),
    ).toThrow(TypeError);
    expect(() => validateCacheMetadata([] as unknown as CacheMetadata)).toThrow(
      TypeError,
    );
    expect(() =>
      validateCacheMetadata({
        contentsCount: 1,
      } as unknown as CacheMetadata),
    ).toThrow(TypeError);
    expect(() =>
      validateCacheMetadata({
        fingerprint: 123 as unknown as string,
        contentsCount: 1,
      }),
    ).toThrow(TypeError);

    expect(() =>
      validateCacheMetadata({
        fingerprint: 'abc',
        contentsCount: -1,
      }),
    ).toThrow(RangeError);
    expect(() =>
      validateCacheMetadata({
        fingerprint: 'abc',
        contentsCount: 1.5,
      }),
    ).toThrow(RangeError);
    expect(() =>
      validateCacheMetadata({
        fingerprint: 'abc',
        contentsCount: NaN,
      }),
    ).toThrow(RangeError);
    expect(() =>
      validateCacheMetadata({
        fingerprint: 'abc',
        contentsCount: Infinity,
      }),
    ).toThrow(RangeError);
    expect(() =>
      validateCacheMetadata({
        fingerprint: 'abc',
        contentsCount: 1e21,
      }),
    ).toThrow(RangeError);

    expect(() =>
      validateCacheMetadata({
        cacheName: '',
        expireTime: 2800,
        fingerprint: 'abc',
        invocationsUsed: 1,
        contentsCount: 1,
      }),
    ).toThrow(/non-empty string/);
    expect(() =>
      validateCacheMetadata({
        cacheName: '   ',
        expireTime: 2800,
        fingerprint: 'abc',
        invocationsUsed: 1,
        contentsCount: 1,
      }),
    ).toThrow(/non-empty string/);

    expect(() =>
      validateCacheMetadata({
        cacheName: SAMPLE_CACHE_NAME,
        expireTime: 2800,
        fingerprint: 'abc',
        invocationsUsed: -1,
        contentsCount: 1,
      }),
    ).toThrow(RangeError);
    expect(() =>
      validateCacheMetadata({
        cacheName: SAMPLE_CACHE_NAME,
        expireTime: 2800,
        fingerprint: 'abc',
        invocationsUsed: 1.5,
        contentsCount: 1,
      }),
    ).toThrow(RangeError);
    expect(() =>
      validateCacheMetadata({
        cacheName: SAMPLE_CACHE_NAME,
        expireTime: 2800,
        fingerprint: 'abc',
        invocationsUsed: 1e21,
        contentsCount: 1,
      }),
    ).toThrow(RangeError);

    expect(() =>
      validateCacheMetadata({
        cacheName: SAMPLE_CACHE_NAME,
        expireTime: Infinity,
        fingerprint: 'abc',
        invocationsUsed: 1,
        contentsCount: 1,
      }),
    ).toThrow(RangeError);

    expect(() =>
      validateCacheMetadata({
        fingerprint: 'abc',
        contentsCount: 1,
        createdAt: NaN,
      }),
    ).toThrow(RangeError);
  });
});

describe('isCacheExpiringSoon', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns false when expireTime is undefined', () => {
    const metadata = createCacheMetadata({
      fingerprint: 'abc123',
      contentsCount: 2,
    });

    expect(isCacheExpiringSoon(metadata, 1000)).toBe(false);
  });

  it('checks the strict 120-second buffer around expireTime', () => {
    const metadata = createCacheMetadata({
      cacheName: SAMPLE_CACHE_NAME,
      expireTime: 1000,
      fingerprint: 'abc123',
      invocationsUsed: 1,
      contentsCount: 1,
    });

    expect(isCacheExpiringSoon(metadata, 400)).toBe(false);
    expect(isCacheExpiringSoon(metadata, 879)).toBe(false);
    expect(isCacheExpiringSoon(metadata, 880)).toBe(false);
    expect(isCacheExpiringSoon(metadata, 880.001)).toBe(true);
    expect(isCacheExpiringSoon(metadata, 940)).toBe(true);
  });

  it('uses the current system clock in seconds when nowSeconds is omitted', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1000 * 1000));

    const notExpiringSoon = createCacheMetadata({
      cacheName: SAMPLE_CACHE_NAME,
      expireTime: 1600,
      fingerprint: 'abc123',
      invocationsUsed: 1,
      contentsCount: 1,
    });
    const expiringSoon = createCacheMetadata({
      cacheName: SAMPLE_CACHE_NAME,
      expireTime: 1060,
      fingerprint: 'abc123',
      invocationsUsed: 1,
      contentsCount: 1,
    });

    expect(isCacheExpiringSoon(notExpiringSoon)).toBe(false);
    expect(isCacheExpiringSoon(expiringSoon)).toBe(true);
  });
});
