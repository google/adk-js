/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type ContextCacheConfig,
  type ResolvedContextCacheConfig,
  createContextCacheConfig,
  formatCacheTtlString,
} from '@google/adk';
import type {HttpOptions} from '@google/genai';
import {describe, expect, it} from 'vitest';

describe('createContextCacheConfig', () => {
  it('applies defaults when called with no arguments or an empty object', () => {
    const expected: ResolvedContextCacheConfig = {
      cacheIntervals: 10,
      ttlSeconds: 1800,
      minTokens: 0,
    };

    expect(createContextCacheConfig()).toEqual(expected);
    expect(createContextCacheConfig({})).toEqual(expected);
    expect(createContextCacheConfig().createHttpOptions).toBeUndefined();
  });

  it('preserves valid custom values and isolates a frozen copy of createHttpOptions', () => {
    const createHttpOptions: HttpOptions = {
      timeout: 10000,
      headers: {'x-cache-test': 'true'},
    };
    const config = createContextCacheConfig({
      cacheIntervals: 15,
      ttlSeconds: 3600,
      minTokens: 1024,
      createHttpOptions,
    });

    expect(config.cacheIntervals).toBe(15);
    expect(config.ttlSeconds).toBe(3600);
    expect(config.minTokens).toBe(1024);
    expect(config.createHttpOptions).toEqual(createHttpOptions);
    expect(config.createHttpOptions).not.toBe(createHttpOptions);
    expect(Object.isFrozen(config.createHttpOptions)).toBe(true);

    createHttpOptions.timeout = 99;
    createHttpOptions.headers!['x-cache-test'] = 'mutated';
    expect(config.createHttpOptions?.timeout).toBe(10000);
    expect(config.createHttpOptions?.headers).toEqual({
      'x-cache-test': 'true',
    });
    expect(Object.isFrozen(config.createHttpOptions?.headers)).toBe(true);
    expect(() => {
      (config.createHttpOptions as HttpOptions).timeout = 99;
    }).toThrow(TypeError);
    expect(() => {
      (config.createHttpOptions?.headers as Record<string, string>)[
        'x-cache-test'
      ] = 'mutated';
    }).toThrow(TypeError);
  });

  it('deeply clones and freezes nested objects and arrays in createHttpOptions while preserving non-plain values', () => {
    const customFetch: NonNullable<HttpOptions['fetch']> = (input, init) =>
      fetch(input, init);
    const customUrl = new URL('https://example.com/cache');
    const nestedExtra = {nested: {flag: true}, items: [{count: 1}, 'two']};
    const httpStatusCodes = [429, 503];
    const createHttpOptions: HttpOptions = {
      headers: {'x-api-key': 'test-token'},
      extraBody: {...nestedExtra, endpoint: customUrl},
      retryOptions: {attempts: 3, httpStatusCodes},
      fetch: customFetch,
    };

    const config = createContextCacheConfig({createHttpOptions});
    const frozenOptions = config.createHttpOptions!;

    expect(frozenOptions.fetch).toBe(customFetch);
    expect(frozenOptions.extraBody?.['endpoint']).toBe(customUrl);
    expect(Object.isFrozen(frozenOptions.extraBody)).toBe(true);
    expect(Object.isFrozen(frozenOptions.extraBody?.['nested'])).toBe(true);
    expect(Object.isFrozen(frozenOptions.extraBody?.['items'])).toBe(true);
    expect(Object.isFrozen(frozenOptions.retryOptions)).toBe(true);
    expect(Object.isFrozen(frozenOptions.retryOptions?.httpStatusCodes)).toBe(
      true,
    );

    createHttpOptions.headers!['x-api-key'] = 'changed';
    nestedExtra.nested.flag = false;
    (nestedExtra.items[0] as {count: number}).count = 99;
    httpStatusCodes.push(500);

    expect(frozenOptions.headers).toEqual({'x-api-key': 'test-token'});
    expect(frozenOptions.extraBody?.['nested']).toEqual({flag: true});
    expect(frozenOptions.extraBody?.['items']).toEqual([{count: 1}, 'two']);
    expect(frozenOptions.retryOptions?.httpStatusCodes).toEqual([429, 503]);

    expect(() => {
      (frozenOptions.extraBody?.['nested'] as {flag: boolean}).flag = false;
    }).toThrow(TypeError);
    expect(() => {
      (frozenOptions.retryOptions?.httpStatusCodes as number[]).push(500);
    }).toThrow(TypeError);
  });

  it('rejects circular references in createHttpOptions', () => {
    const extraBody: Record<string, unknown> = {};
    extraBody['self'] = extraBody;

    expect(() =>
      createContextCacheConfig({createHttpOptions: {extraBody}}),
    ).toThrow(TypeError);
  });

  it('returns a frozen immutable configuration object', () => {
    const config = createContextCacheConfig({
      cacheIntervals: 5,
      ttlSeconds: 600,
      minTokens: 2048,
    });

    expect(Object.isFrozen(config)).toBe(true);
    expect(() => {
      (config as ContextCacheConfig).ttlSeconds = 900;
    }).toThrow(TypeError);
  });

  it('reuses an existing resolved configuration without re-cloning while validating derived copies', () => {
    const first = createContextCacheConfig({
      ttlSeconds: 900,
      minTokens: 512,
      createHttpOptions: {
        headers: {'x-nested': '1'},
        retryOptions: {httpStatusCodes: [429]},
      },
    });
    const second = createContextCacheConfig(first);

    expect(second).toBe(first);
    expect(Object.isFrozen(second)).toBe(true);
    expect(Object.isFrozen(second.createHttpOptions)).toBe(true);
    expect(Object.isFrozen(second.createHttpOptions?.headers)).toBe(true);
    expect(
      Object.isFrozen(second.createHttpOptions?.retryOptions?.httpStatusCodes),
    ).toBe(true);
    expect(() => createContextCacheConfig({...first, ttlSeconds: -1})).toThrow(
      RangeError,
    );
  });

  it('validates cacheIntervals boundaries and integer constraints', () => {
    expect(createContextCacheConfig({cacheIntervals: 1}).cacheIntervals).toBe(
      1,
    );
    expect(createContextCacheConfig({cacheIntervals: 100}).cacheIntervals).toBe(
      100,
    );

    expect(() => createContextCacheConfig({cacheIntervals: 0})).toThrow(
      RangeError,
    );
    expect(() => createContextCacheConfig({cacheIntervals: 101})).toThrow(
      RangeError,
    );
    expect(() => createContextCacheConfig({cacheIntervals: -1})).toThrow(
      RangeError,
    );
    expect(() => createContextCacheConfig({cacheIntervals: 1.5})).toThrow(
      RangeError,
    );
    expect(() => createContextCacheConfig({cacheIntervals: NaN})).toThrow(
      RangeError,
    );
    expect(() => createContextCacheConfig({cacheIntervals: Infinity})).toThrow(
      RangeError,
    );
    expect(() => createContextCacheConfig({cacheIntervals: -Infinity})).toThrow(
      RangeError,
    );
    expect(() =>
      createContextCacheConfig({
        cacheIntervals: '10' as unknown as number,
      }),
    ).toThrow(RangeError);
  });

  it('validates ttlSeconds as a finite positive safe integer', () => {
    expect(createContextCacheConfig({ttlSeconds: 1}).ttlSeconds).toBe(1);
    expect(createContextCacheConfig({ttlSeconds: 86400}).ttlSeconds).toBe(
      86400,
    );
    expect(
      createContextCacheConfig({ttlSeconds: Number.MAX_SAFE_INTEGER})
        .ttlSeconds,
    ).toBe(Number.MAX_SAFE_INTEGER);

    expect(() => createContextCacheConfig({ttlSeconds: 0})).toThrow(RangeError);
    expect(() => createContextCacheConfig({ttlSeconds: -1})).toThrow(
      RangeError,
    );
    expect(() => createContextCacheConfig({ttlSeconds: 1.5})).toThrow(
      RangeError,
    );
    expect(() => createContextCacheConfig({ttlSeconds: NaN})).toThrow(
      RangeError,
    );
    expect(() => createContextCacheConfig({ttlSeconds: Infinity})).toThrow(
      RangeError,
    );
    expect(() => createContextCacheConfig({ttlSeconds: 1e21})).toThrow(
      RangeError,
    );
    expect(() =>
      createContextCacheConfig({ttlSeconds: Number.MAX_SAFE_INTEGER + 1}),
    ).toThrow(RangeError);
    expect(() =>
      createContextCacheConfig({ttlSeconds: '1800' as unknown as number}),
    ).toThrow(RangeError);
  });

  it('validates minTokens as a finite non-negative safe integer', () => {
    expect(createContextCacheConfig({minTokens: 0}).minTokens).toBe(0);
    expect(createContextCacheConfig({minTokens: 1024}).minTokens).toBe(1024);

    expect(() => createContextCacheConfig({minTokens: -1})).toThrow(RangeError);
    expect(() => createContextCacheConfig({minTokens: 1.5})).toThrow(
      RangeError,
    );
    expect(() => createContextCacheConfig({minTokens: NaN})).toThrow(
      RangeError,
    );
    expect(() => createContextCacheConfig({minTokens: Infinity})).toThrow(
      RangeError,
    );
    expect(() => createContextCacheConfig({minTokens: 1e21})).toThrow(
      RangeError,
    );
    expect(() =>
      createContextCacheConfig({minTokens: Number.MAX_SAFE_INTEGER + 1}),
    ).toThrow(RangeError);
    expect(() =>
      createContextCacheConfig({minTokens: '0' as unknown as number}),
    ).toThrow(RangeError);
  });

  it('rejects non-plain-object createHttpOptions values', () => {
    expect(() =>
      createContextCacheConfig({
        createHttpOptions: null as unknown as HttpOptions,
      }),
    ).toThrow(TypeError);
    expect(() =>
      createContextCacheConfig({
        createHttpOptions: [] as unknown as HttpOptions,
      }),
    ).toThrow(TypeError);
    expect(() =>
      createContextCacheConfig({
        createHttpOptions: 'bad' as unknown as HttpOptions,
      }),
    ).toThrow(TypeError);
    expect(() =>
      createContextCacheConfig({
        createHttpOptions: new Date() as unknown as HttpOptions,
      }),
    ).toThrow(TypeError);
  });

  it('rejects unknown keys such as snake-cased ttl_seconds', () => {
    expect(() =>
      createContextCacheConfig({
        ttl_seconds: 60,
      } as unknown as ContextCacheConfig),
    ).toThrow(/Unknown ContextCacheConfig option 'ttl_seconds'/);
    expect(() =>
      createContextCacheConfig({
        cacheIntervals: 10,
        extraField: 'notAllowed',
      } as unknown as ContextCacheConfig),
    ).toThrow(/Unknown ContextCacheConfig option 'extraField'/);
    expect(() =>
      createContextCacheConfig(
        JSON.parse('{"__proto__":{}}') as ContextCacheConfig,
      ),
    ).toThrow(/Unknown ContextCacheConfig option '__proto__'/);
  });

  it('rejects non-plain-object configuration inputs', () => {
    expect(() =>
      createContextCacheConfig(null as unknown as ContextCacheConfig),
    ).toThrow(TypeError);
    expect(() =>
      createContextCacheConfig([] as unknown as ContextCacheConfig),
    ).toThrow(TypeError);
    expect(() =>
      createContextCacheConfig('invalid' as unknown as ContextCacheConfig),
    ).toThrow(TypeError);
    expect(() =>
      createContextCacheConfig(123 as unknown as ContextCacheConfig),
    ).toThrow(TypeError);
    expect(() =>
      createContextCacheConfig(new Date() as unknown as ContextCacheConfig),
    ).toThrow(TypeError);
  });

  it('supports realistic development, production, and conservative profiles', () => {
    const devConfig = createContextCacheConfig({
      cacheIntervals: 5,
      ttlSeconds: 600,
      minTokens: 0,
    });
    expect(devConfig).toEqual({
      cacheIntervals: 5,
      ttlSeconds: 600,
      minTokens: 0,
    });

    const prodConfig = createContextCacheConfig({
      cacheIntervals: 20,
      ttlSeconds: 7200,
      minTokens: 2048,
    });
    expect(prodConfig).toEqual({
      cacheIntervals: 20,
      ttlSeconds: 7200,
      minTokens: 2048,
    });

    const conservativeConfig = createContextCacheConfig({
      cacheIntervals: 3,
      ttlSeconds: 300,
      minTokens: 4096,
    });
    expect(conservativeConfig).toEqual({
      cacheIntervals: 3,
      ttlSeconds: 300,
      minTokens: 4096,
    });
  });
});

describe('formatCacheTtlString', () => {
  it('formats default and custom ttlSeconds values with an s suffix', () => {
    expect(formatCacheTtlString({})).toBe('1800s');
    expect(formatCacheTtlString({ttlSeconds: 1800})).toBe('1800s');
    expect(formatCacheTtlString({ttlSeconds: 3600})).toBe('3600s');
    expect(formatCacheTtlString({ttlSeconds: Number.MAX_SAFE_INTEGER})).toBe(
      `${Number.MAX_SAFE_INTEGER}s`,
    );
  });

  it('rejects invalid ttlSeconds and non-object inputs', () => {
    expect(() => formatCacheTtlString({ttlSeconds: 0})).toThrow(RangeError);
    expect(() => formatCacheTtlString({ttlSeconds: -1})).toThrow(RangeError);
    expect(() => formatCacheTtlString({ttlSeconds: 1.5})).toThrow(RangeError);
    expect(() => formatCacheTtlString({ttlSeconds: NaN})).toThrow(RangeError);
    expect(() => formatCacheTtlString({ttlSeconds: 1e21})).toThrow(RangeError);
    expect(() =>
      formatCacheTtlString({ttlSeconds: Number.MAX_SAFE_INTEGER + 1}),
    ).toThrow(RangeError);
    expect(() =>
      formatCacheTtlString({ttl_seconds: 60} as unknown as ContextCacheConfig),
    ).toThrow(/Unknown ContextCacheConfig option/);
    expect(() =>
      formatCacheTtlString(undefined as unknown as ContextCacheConfig),
    ).toThrow(TypeError);
    expect(() =>
      formatCacheTtlString(null as unknown as ContextCacheConfig),
    ).toThrow(TypeError);
  });
});
