/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {HttpOptions} from '@google/genai';

/** Default number of invocations before refreshing an explicit cache. */
const DEFAULT_CACHE_INTERVALS = 10;

/** Minimum allowed value for `cacheIntervals`. */
const MIN_CACHE_INTERVALS = 1;

/** Maximum allowed value for `cacheIntervals`. */
const MAX_CACHE_INTERVALS = 100;

/** Default cache time-to-live in seconds (30 minutes). */
const DEFAULT_CACHE_TTL_SECONDS = 1800;

/** Default minimum prior-request prompt token count required to cache. */
const DEFAULT_CACHE_MIN_TOKENS = 0;

/** Allowed option keys on {@link ContextCacheConfig}. */
const ALLOWED_CONTEXT_CACHE_CONFIG_KEYS = new Set([
  'cacheIntervals',
  'ttlSeconds',
  'minTokens',
  'createHttpOptions',
]);

/**
 * Tracks frozen {@link ResolvedContextCacheConfig} instances produced by
 * {@link createContextCacheConfig} so repeated normalization in child
 * `InvocationContext` instances reuses the validated object directly.
 */
const RESOLVED_CONTEXT_CACHE_CONFIGS = new WeakMap<
  object,
  ResolvedContextCacheConfig
>();

/**
 * Configuration for context caching across all LLM agents in an app.
 *
 * Propagated onto `LlmRequest.cacheConfig`, where `ttlSeconds` and `minTokens`
 * apply to prefix-caching and explicit-cache backends, while `cacheIntervals`
 * and `createHttpOptions` apply only to explicit-cache backends that manage
 * server-side cache resources.
 */
export interface ContextCacheConfig {
  /**
   * Maximum number of invocations to reuse an explicit cache before refreshing
   * it; defaults to `10` and must be an integer between `1` and `100`.
   * Applies to backends that manage explicit server-side cache resources.
   */
  cacheIntervals?: number;

  /**
   * Time-to-live for cached content in seconds; defaults to `1800` (30
   * minutes) and must be a finite positive integer.
   */
  ttlSeconds?: number;

  /**
   * Minimum previous-request prompt token count required to enable caching;
   * defaults to `0` and must be a finite non-negative integer.
   */
  minTokens?: number;

  /**
   * Optional `@google/genai` `HttpOptions` for explicit cache-creation calls.
   * Applies to backends that manage explicit server-side cache resources.
   */
  createHttpOptions?: HttpOptions;
}

/**
 * Normalized, immutable context cache configuration produced by
 * {@link createContextCacheConfig}.
 */
export interface ResolvedContextCacheConfig {
  /** Maximum number of invocations to reuse an explicit cache before refreshing it. */
  readonly cacheIntervals: number;

  /** Time-to-live for cached content in seconds. */
  readonly ttlSeconds: number;

  /** Minimum previous-request prompt token count required to enable caching. */
  readonly minTokens: number;

  /** Optional `@google/genai` `HttpOptions` for explicit cache-creation calls. */
  readonly createHttpOptions?: HttpOptions;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneAndFreezePlainValue(
  value: unknown,
  ancestors: WeakSet<object> = new WeakSet(),
): unknown {
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new TypeError(
        'ContextCacheConfig.createHttpOptions must not contain circular references.',
      );
    }
    ancestors.add(value);
    try {
      return Object.freeze(
        value.map((item) => cloneAndFreezePlainValue(item, ancestors)),
      );
    } finally {
      ancestors.delete(value);
    }
  }
  if (isPlainObject(value)) {
    if (ancestors.has(value)) {
      throw new TypeError(
        'ContextCacheConfig.createHttpOptions must not contain circular references.',
      );
    }
    ancestors.add(value);
    try {
      const copy: Record<string, unknown> = {};
      if (Object.getPrototypeOf(value) === null) {
        Object.setPrototypeOf(copy, null);
      }
      for (const [key, entryValue] of Object.entries(value)) {
        Object.defineProperty(copy, key, {
          value: cloneAndFreezePlainValue(entryValue, ancestors),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return Object.freeze(copy);
    } finally {
      ancestors.delete(value);
    }
  }
  return value;
}

function cloneAndFreezeHttpOptions(options: HttpOptions): HttpOptions {
  const ancestors = new WeakSet<object>([options]);
  const copy: HttpOptions = {...options};
  if (Object.getPrototypeOf(options) === null) {
    Object.setPrototypeOf(copy, null);
  }
  for (const [key, entryValue] of Object.entries(options)) {
    Object.defineProperty(copy, key, {
      value: cloneAndFreezePlainValue(entryValue, ancestors),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return Object.freeze(copy);
}

function validateIntegerOption(
  value: unknown,
  field: string,
  min: number,
  max?: number,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new RangeError(
      `ContextCacheConfig.${field} must be a finite safe integer.`,
    );
  }
  if (value < min || (max !== undefined && value > max)) {
    if (max !== undefined) {
      throw new RangeError(
        `ContextCacheConfig.${field} must be between ${min} and ${max}, got ${value}.`,
      );
    }
    throw new RangeError(
      `ContextCacheConfig.${field} must be greater than or equal to ${min}, got ${value}.`,
    );
  }
  return value;
}

/**
 * Validates and normalizes a {@link ContextCacheConfig} with defaults into a
 * frozen {@link ResolvedContextCacheConfig}.
 *
 * @param params Optional partial or resolved context cache configuration.
 * @returns A frozen, normalized {@link ResolvedContextCacheConfig}.
 */
export function createContextCacheConfig(
  params?: ContextCacheConfig,
): ResolvedContextCacheConfig {
  if (params === undefined) {
    const resolved: ResolvedContextCacheConfig = Object.freeze({
      cacheIntervals: DEFAULT_CACHE_INTERVALS,
      ttlSeconds: DEFAULT_CACHE_TTL_SECONDS,
      minTokens: DEFAULT_CACHE_MIN_TOKENS,
    });
    RESOLVED_CONTEXT_CACHE_CONFIGS.set(resolved, resolved);
    return resolved;
  }

  if (typeof params === 'object' && params !== null) {
    const existing = RESOLVED_CONTEXT_CACHE_CONFIGS.get(params);
    if (existing !== undefined) {
      return existing;
    }
  }

  if (!isPlainObject(params)) {
    throw new TypeError('ContextCacheConfig must be a plain object.');
  }

  for (const key of Object.keys(params)) {
    if (!ALLOWED_CONTEXT_CACHE_CONFIG_KEYS.has(key)) {
      throw new Error(
        `Unknown ContextCacheConfig option '${key}'. Allowed options: ${[...ALLOWED_CONTEXT_CACHE_CONFIG_KEYS].join(', ')}.`,
      );
    }
  }

  const cacheIntervals =
    params.cacheIntervals !== undefined
      ? validateIntegerOption(
          params.cacheIntervals,
          'cacheIntervals',
          MIN_CACHE_INTERVALS,
          MAX_CACHE_INTERVALS,
        )
      : DEFAULT_CACHE_INTERVALS;

  const ttlSeconds =
    params.ttlSeconds !== undefined
      ? validateIntegerOption(params.ttlSeconds, 'ttlSeconds', 1)
      : DEFAULT_CACHE_TTL_SECONDS;

  const minTokens =
    params.minTokens !== undefined
      ? validateIntegerOption(params.minTokens, 'minTokens', 0)
      : DEFAULT_CACHE_MIN_TOKENS;

  if (
    params.createHttpOptions !== undefined &&
    !isPlainObject(params.createHttpOptions)
  ) {
    throw new TypeError(
      'ContextCacheConfig.createHttpOptions must be a plain object.',
    );
  }

  const resolved: ResolvedContextCacheConfig = Object.freeze({
    cacheIntervals,
    ttlSeconds,
    minTokens,
    ...(params.createHttpOptions !== undefined
      ? {createHttpOptions: cloneAndFreezeHttpOptions(params.createHttpOptions)}
      : {}),
  });
  RESOLVED_CONTEXT_CACHE_CONFIGS.set(resolved, resolved);
  return resolved;
}

/**
 * Validates a {@link ContextCacheConfig} and returns its TTL formatted as a
 * duration string (for example, `'1800s'`).
 *
 * @param config Context cache configuration containing `ttlSeconds`.
 * @returns Duration string formatted as `${ttlSeconds}s`.
 */
export function formatCacheTtlString(config: ContextCacheConfig): string {
  if (!isPlainObject(config)) {
    throw new TypeError('ContextCacheConfig must be a plain object.');
  }
  const {ttlSeconds} = createContextCacheConfig(config);
  return `${ttlSeconds}s`;
}
