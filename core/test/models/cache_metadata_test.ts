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
} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {validateCachedContentName} from '../../src/models/cache_metadata.js';

const SAMPLE_CACHE_NAME =
  'projects/123/locations/us-central1/cachedContents/456';

describe('CacheMetadata', () => {
  it('creates active metadata with all required fields and undefined createdAt', () => {
    const nowMs = 1_700_000_000_000;
    const metadata = createCacheMetadata({
      cacheName: SAMPLE_CACHE_NAME,
      expireTime: nowMs + 1_800_000,
      fingerprint: 'abc123',
      invocationsUsed: 5,
      contentsCount: 3,
    });

    expect(metadata.cacheName).toBe(SAMPLE_CACHE_NAME);
    expect(metadata.expireTime).toBe(nowMs + 1_800_000);
    expect(metadata.fingerprint).toBe('abc123');
    expect(metadata.invocationsUsed).toBe(5);
    expect(metadata.contentsCount).toBe(3);
    expect(metadata.createdAt).toBeUndefined();
  });

  it('preserves optional createdAt when provided', () => {
    const nowMs = 1_700_000_000_000;
    const metadata = createCacheMetadata({
      cacheName: SAMPLE_CACHE_NAME,
      expireTime: nowMs + 1_800_000,
      fingerprint: 'abc123',
      invocationsUsed: 3,
      contentsCount: 2,
      createdAt: nowMs,
    });

    expect(metadata.createdAt).toBe(nowMs);
  });

  it('allows non-negative integer invocationsUsed and rejects invalid values', () => {
    const nowMs = 1_700_000_000_000;
    const zeroMeta = createCacheMetadata({
      cacheName: SAMPLE_CACHE_NAME,
      expireTime: nowMs + 1_800_000,
      fingerprint: 'abc123',
      invocationsUsed: 0,
      contentsCount: 1,
    });
    expect(zeroMeta.invocationsUsed).toBe(0);

    const positiveMeta = createCacheMetadata({
      cacheName: SAMPLE_CACHE_NAME,
      expireTime: nowMs + 1_800_000,
      fingerprint: 'abc123',
      invocationsUsed: 10,
      contentsCount: 1,
    });
    expect(positiveMeta.invocationsUsed).toBe(10);

    for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        createCacheMetadata({
          cacheName: SAMPLE_CACHE_NAME,
          expireTime: nowMs + 1_800_000,
          fingerprint: 'abc123',
          invocationsUsed: invalid,
          contentsCount: 1,
        }),
      ).toThrow(RangeError);
    }
  });

  it('allows non-negative integer contentsCount and rejects invalid values', () => {
    const nowMs = 1_700_000_000_000;
    const zeroMeta = createCacheMetadata({
      cacheName: SAMPLE_CACHE_NAME,
      expireTime: nowMs + 1_800_000,
      fingerprint: 'abc123',
      invocationsUsed: 1,
      contentsCount: 0,
    });
    expect(zeroMeta.contentsCount).toBe(0);

    const positiveMeta = createCacheMetadata({
      cacheName: SAMPLE_CACHE_NAME,
      expireTime: nowMs + 1_800_000,
      fingerprint: 'abc123',
      invocationsUsed: 1,
      contentsCount: 10,
    });
    expect(positiveMeta.contentsCount).toBe(10);

    for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        createCacheMetadata({
          cacheName: SAMPLE_CACHE_NAME,
          expireTime: nowMs + 1_800_000,
          fingerprint: 'abc123',
          invocationsUsed: 1,
          contentsCount: invalid,
        }),
      ).toThrow(RangeError);
    }
  });

  it('allows fingerprint-only creation and rejects missing fingerprint or contentsCount', () => {
    const fingerprintOnly = createCacheMetadata({
      fingerprint: 'abc123',
      contentsCount: 5,
    });

    expect(fingerprintOnly.cacheName).toBeUndefined();
    expect(fingerprintOnly.expireTime).toBeUndefined();
    expect(fingerprintOnly.invocationsUsed).toBeUndefined();
    expect(fingerprintOnly.createdAt).toBeUndefined();
    expect(fingerprintOnly.fingerprint).toBe('abc123');
    expect(fingerprintOnly.contentsCount).toBe(5);

    expect(() => Reflect.apply(createCacheMetadata, undefined, [null])).toThrow(
      InputValidationError,
    );
    expect(() =>
      createCacheMetadata({fingerprint: '', contentsCount: 2}),
    ).toThrow(InputValidationError);
    expect(() =>
      Reflect.apply(createCacheMetadata, undefined, [{contentsCount: 2}]),
    ).toThrow(InputValidationError);
    expect(() =>
      Reflect.apply(createCacheMetadata, undefined, [{fingerprint: 'abc123'}]),
    ).toThrow(InputValidationError);
  });

  it('rejects partially populated active cache fields and invalid timestamps', () => {
    const nowMs = 1_700_000_000_000;
    const partialCases: CacheMetadata[] = [
      {
        cacheName: SAMPLE_CACHE_NAME,
        fingerprint: 'abc',
        contentsCount: 1,
      },
      {
        cacheName: SAMPLE_CACHE_NAME,
        expireTime: nowMs + 1_800_000,
        fingerprint: 'abc',
        contentsCount: 1,
      },
      {
        fingerprint: 'abc',
        invocationsUsed: 3,
        contentsCount: 1,
      },
    ];

    for (const partial of partialCases) {
      expect(() => createCacheMetadata(partial)).toThrow(InputValidationError);
    }

    expect(() =>
      createCacheMetadata({
        cacheName: '',
        expireTime: nowMs + 1_800_000,
        fingerprint: 'abc',
        invocationsUsed: 1,
        contentsCount: 1,
      }),
    ).toThrow(InputValidationError);

    expect(() =>
      createCacheMetadata({
        fingerprint: 'abc',
        contentsCount: 1,
        createdAt: nowMs,
      }),
    ).toThrow(InputValidationError);

    expect(() =>
      createCacheMetadata({
        cacheName: SAMPLE_CACHE_NAME,
        expireTime: Number.NaN,
        fingerprint: 'abc',
        invocationsUsed: 1,
        contentsCount: 1,
      }),
    ).toThrow(RangeError);

    expect(() =>
      createCacheMetadata({
        cacheName: SAMPLE_CACHE_NAME,
        expireTime: nowMs + 1_800_000,
        fingerprint: 'abc',
        invocationsUsed: 1,
        contentsCount: 1,
        createdAt: Number.POSITIVE_INFINITY,
      }),
    ).toThrow(RangeError);
  });

  it('freezes created CacheMetadata objects', () => {
    const metadata = createCacheMetadata({
      cacheName: SAMPLE_CACHE_NAME,
      expireTime: 1_700_001_800_000,
      fingerprint: 'abc123',
      invocationsUsed: 5,
      contentsCount: 3,
    });

    expect(Object.isFrozen(metadata)).toBe(true);
    expect(Reflect.set(metadata, 'invocationsUsed', 10)).toBe(false);
    expect(metadata.invocationsUsed).toBe(5);
  });

  it('reports whether cache is expiring soon within a 2-minute buffer', () => {
    const nowMs = 1_700_000_000_000;
    const futureMetadata = createCacheMetadata({
      cacheName: SAMPLE_CACHE_NAME,
      expireTime: nowMs + 600_000,
      fingerprint: 'abc123',
      invocationsUsed: 1,
      contentsCount: 1,
    });
    expect(isCacheExpiringSoon(futureMetadata, nowMs)).toBe(false);

    const soonMetadata = createCacheMetadata({
      cacheName: SAMPLE_CACHE_NAME,
      expireTime: nowMs + 60_000,
      fingerprint: 'abc123',
      invocationsUsed: 1,
      contentsCount: 1,
    });
    expect(isCacheExpiringSoon(soonMetadata, nowMs)).toBe(true);

    const exactBoundary = createCacheMetadata({
      cacheName: SAMPLE_CACHE_NAME,
      expireTime: nowMs + 120_000,
      fingerprint: 'abc123',
      invocationsUsed: 1,
      contentsCount: 1,
    });
    expect(isCacheExpiringSoon(exactBoundary, nowMs)).toBe(false);

    const fingerprintOnly = createCacheMetadata({
      fingerprint: 'abc123',
      contentsCount: 2,
    });
    expect(isCacheExpiringSoon(fingerprintOnly, nowMs)).toBe(false);
  });

  it('formats active and fingerprint-only metadata summaries and extracts the cache ID', () => {
    const nowMs = 1_700_000_000_000;
    const active = createCacheMetadata({
      cacheName: 'projects/123/locations/us-central1/cachedContents/test456',
      expireTime: nowMs + 1_800_000,
      fingerprint: 'abc123',
      invocationsUsed: 7,
      contentsCount: 4,
    });

    const activeSummary = formatCacheMetadata(active, nowMs);
    expect(activeSummary).toContain('test456');
    expect(activeSummary).toContain('used 7 invocations');
    expect(activeSummary).toContain('cached 4 contents');
    expect(activeSummary).toContain('expires in 30.0min');

    const extracted = createCacheMetadata({
      cacheName:
        'projects/123/locations/us-central1/cachedContents/extractedId',
      expireTime: nowMs + 1_800_000,
      fingerprint: 'abc123',
      invocationsUsed: 1,
      contentsCount: 2,
    });
    expect(formatCacheMetadata(extracted, nowMs)).toContain('extractedId');

    const fingerprintOnly = createCacheMetadata({
      fingerprint: '1234567890abcdef',
      contentsCount: 3,
    });
    expect(formatCacheMetadata(fingerprintOnly, nowMs)).toBe(
      'Fingerprint-only: 3 contents, fingerprint=12345678...',
    );
  });

  it('handles fresh, reused, and expiring cache lifecycle scenarios', () => {
    const nowMs = 1_700_000_000_000;
    const freshCache = createCacheMetadata({
      cacheName: 'projects/123/locations/us-central1/cachedContents/fresh123',
      expireTime: nowMs + 1_800_000,
      fingerprint: 'freshFingerprint',
      invocationsUsed: 1,
      contentsCount: 5,
      createdAt: nowMs,
    });
    expect(freshCache.invocationsUsed).toBe(1);
    expect(isCacheExpiringSoon(freshCache, nowMs)).toBe(false);

    const usedCache = createCacheMetadata({
      cacheName: 'projects/123/locations/us-central1/cachedContents/used456',
      expireTime: nowMs + 600_000,
      fingerprint: 'usedFingerprint',
      invocationsUsed: 8,
      contentsCount: 3,
      createdAt: nowMs - 1_200_000,
    });
    expect(usedCache.invocationsUsed).toBe(8);
    expect(isCacheExpiringSoon(usedCache, nowMs)).toBe(false);

    const expiringCache = createCacheMetadata({
      cacheName:
        'projects/123/locations/us-central1/cachedContents/expiring789',
      expireTime: nowMs + 60_000,
      fingerprint: 'expiringFingerprint',
      invocationsUsed: 15,
      contentsCount: 10,
    });
    expect(isCacheExpiringSoon(expiringCache, nowMs)).toBe(true);
  });

  it('accepts all four @google/genai cached content resource name formats', () => {
    const nowMs = 1_700_000_000_000;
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
        expireTime: nowMs + 1_800_000,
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
    const nowMs = 1_700_000_000_000;
    expect(() =>
      createCacheMetadata({
        cacheName: invalid,
        expireTime: nowMs + 1_800_000,
        fingerprint: 'abc123',
        invocationsUsed: 1,
        contentsCount: 1,
      }),
    ).toThrow(InputValidationError);
  });
});
