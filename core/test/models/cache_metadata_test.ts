/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CacheMetadata,
  InputValidationError,
  createCacheMetadata,
  formatCacheMetadata,
  isCacheExpiringSoon,
  validateCacheMetadata,
} from '@google/adk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {validateCachedContentName} from '../../src/models/cache_metadata.js';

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
    ).toThrow(InputValidationError);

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

  it('rejects empty fingerprint and createdAt on fingerprint-only metadata', () => {
    expect(() =>
      createCacheMetadata({fingerprint: '', contentsCount: 2}),
    ).toThrow(InputValidationError);

    expect(() =>
      createCacheMetadata({
        fingerprint: 'abc',
        contentsCount: 1,
        createdAt: 1_700_000_000,
      }),
    ).toThrow(InputValidationError);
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

  it('accepts all four @google/genai cached content resource name formats', () => {
    const nowSeconds = 1_700_000_000;
    const validCases = [
      {
        input: 'abc123',
        parsed: {name: 'abc123', cacheId: 'abc123'},
      },
      {
        input: 'cache-id_1.v2',
        parsed: {name: 'cache-id_1.v2', cacheId: 'cache-id_1.v2'},
      },
      {
        input: 'cachedContents/abc123',
        parsed: {name: 'cachedContents/abc123', cacheId: 'abc123'},
      },
      {
        input: 'cachedContents/cache-id_1.v2',
        parsed: {
          name: 'cachedContents/cache-id_1.v2',
          cacheId: 'cache-id_1.v2',
        },
      },
      {
        input: 'locations/us-central1/cachedContents/123',
        parsed: {
          name: 'locations/us-central1/cachedContents/123',
          location: 'us-central1',
          cacheId: '123',
        },
      },
      {
        input: 'locations/europe-west4/cachedContents/cache-id_1.v2',
        parsed: {
          name: 'locations/europe-west4/cachedContents/cache-id_1.v2',
          location: 'europe-west4',
          cacheId: 'cache-id_1.v2',
        },
      },
      {
        input: 'projects/my-project/locations/us-central1/cachedContents/456',
        parsed: {
          name: 'projects/my-project/locations/us-central1/cachedContents/456',
          projectId: 'my-project',
          location: 'us-central1',
          cacheId: '456',
        },
      },
      {
        input:
          'projects/123456789/locations/europe-west4/cachedContents/cache-789',
        parsed: {
          name: 'projects/123456789/locations/europe-west4/cachedContents/cache-789',
          projectId: '123456789',
          location: 'europe-west4',
          cacheId: 'cache-789',
        },
      },
    ];

    for (const {input, parsed} of validCases) {
      expect(validateCachedContentName(input)).toEqual(parsed);
      const metadata = createCacheMetadata({
        cacheName: input,
        expireTime: nowSeconds + 1800,
        fingerprint: 'abc123',
        invocationsUsed: 1,
        contentsCount: 2,
      });
      expect(metadata.cacheName).toBe(input);
    }
  });

  it.each([
    '..',
    '.',
    'a..b',
    '.hidden',
    '123?alt=json',
    '123#fragment',
    '123%2f456',
    '123:delete',
    'a'.repeat(129),
    'cachedContents/..',
    'cachedContents/.',
    'cachedContents/../models/gemini-2.5-flash',
    'cachedContents/a..b',
    'cachedContents/.hidden',
    'locations/us-central1/models/123',
    'locations/us..central1/cachedContents/123',
    'locations/us-central1/cachedContents/..',
    'locations/us-central1/cachedContents/123/extra',
    'projects/my-project/locations/us-central1/cachedContents/../models/123',
    'projects/my..project/locations/us-central1/cachedContents/123',
    'cachedContents/123?alt=json',
    'cachedContents/123#fragment',
    'cachedContents/123%2f456',
    'cachedContents/123\\456',
    'cachedContents/123\n456',
    'cachedContents/123\x00',
    'cachedContents/123:delete',
    'cachedContents/123 456',
    'models/gemini-2.5-flash',
    'projects/my-project/locations/us-central1/models/gemini-2.5-flash',
    'projects/my-project/locations/us-central1/cachedContents/123/extra',
    '/cachedContents/123',
    'cachedContents/123/',
  ])('rejects invalid cacheName %s with InputValidationError', (invalid) => {
    const nowSeconds = 1_700_000_000;
    expect(() =>
      createCacheMetadata({
        cacheName: invalid,
        expireTime: nowSeconds + 1800,
        fingerprint: 'abc123',
        invocationsUsed: 1,
        contentsCount: 1,
      }),
    ).toThrow(InputValidationError);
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

  it('handles fresh, reused, and expiring cache lifecycle scenarios', () => {
    const nowSeconds = 1_700_000_000;
    const freshCache = createCacheMetadata({
      cacheName: 'projects/123/locations/us-central1/cachedContents/fresh123',
      expireTime: nowSeconds + 1800,
      fingerprint: 'freshFingerprint',
      invocationsUsed: 1,
      contentsCount: 5,
      createdAt: nowSeconds,
    });
    expect(freshCache.invocationsUsed).toBe(1);
    expect(isCacheExpiringSoon(freshCache, nowSeconds)).toBe(false);

    const usedCache = createCacheMetadata({
      cacheName: 'projects/123/locations/us-central1/cachedContents/used456',
      expireTime: nowSeconds + 600,
      fingerprint: 'usedFingerprint',
      invocationsUsed: 8,
      contentsCount: 3,
      createdAt: nowSeconds - 1200,
    });
    expect(usedCache.invocationsUsed).toBe(8);
    expect(isCacheExpiringSoon(usedCache, nowSeconds)).toBe(false);

    const expiringCache = createCacheMetadata({
      cacheName:
        'projects/123/locations/us-central1/cachedContents/expiring789',
      expireTime: nowSeconds + 60,
      fingerprint: 'expiringFingerprint',
      invocationsUsed: 15,
      contentsCount: 10,
    });
    expect(isCacheExpiringSoon(expiringCache, nowSeconds)).toBe(true);
  });
});

describe('formatCacheMetadata', () => {
  it('formats active and fingerprint-only metadata summaries and extracts the cache ID', () => {
    const nowSeconds = 1_700_000_000;
    const active = createCacheMetadata({
      cacheName: 'projects/123/locations/us-central1/cachedContents/test456',
      expireTime: nowSeconds + 1800,
      fingerprint: 'abc123',
      invocationsUsed: 7,
      contentsCount: 4,
    });

    const activeSummary = formatCacheMetadata(active, nowSeconds);
    expect(activeSummary).toContain('test456');
    expect(activeSummary).toContain('used 7 invocations');
    expect(activeSummary).toContain('cached 4 contents');
    expect(activeSummary).toContain('expires in 30.0min');

    const extracted = createCacheMetadata({
      cacheName:
        'projects/123/locations/us-central1/cachedContents/extractedId',
      expireTime: nowSeconds + 1800,
      fingerprint: 'abc123',
      invocationsUsed: 1,
      contentsCount: 2,
    });
    expect(formatCacheMetadata(extracted, nowSeconds)).toContain('extractedId');

    const fingerprintOnly = createCacheMetadata({
      fingerprint: '1234567890abcdef',
      contentsCount: 3,
    });
    expect(formatCacheMetadata(fingerprintOnly, nowSeconds)).toBe(
      'Fingerprint-only: 3 contents, fingerprint=12345678...',
    );
  });
});
