/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {HttpOptions} from '@google/genai';

/**
 * Configuration for Gemini context caching across requests.
 *
 * Unless an agent provides a pre-created cache via
 * `GenerateContentConfig.cachedContent`, caching begins on the second turn at
 * the earliest and requires the cacheable prefix to reach the model-specific
 * token minimum (2,048 tokens for Gemini 2.5 or 4,096 tokens for Gemini 3).
 * Requests targeting models that do not support explicit context caching are
 * sent without an explicit cache.
 */
export interface ContextCacheConfig {
  /**
   * Maximum number of invocations to reuse the same cache before refreshing
   * it.
   */
  readonly cacheIntervals: number;

  /**
   * Time-to-live for created caches in seconds.
   */
  readonly ttlSeconds: number;

  /**
   * Minimum prior-request prompt tokens required to enable caching.
   */
  readonly minTokens: number;

  /**
   * Optional HTTP options (`HttpOptions`) forwarded when creating caches
   * (for example, `timeout` in milliseconds).
   */
  readonly createHttpOptions?: HttpOptions;
}

const MIN_CACHE_INTERVALS = 1;
const MAX_CACHE_INTERVALS = 100;

/**
 * Validates numeric bounds on a {@link ContextCacheConfig}.
 *
 * @param config The configuration to validate.
 * @returns The validated configuration.
 * @throws {RangeError} When `cacheIntervals`, `ttlSeconds`, or `minTokens` is
 *     out of range or not an integer.
 */
export function validateContextCacheConfig(
  config: ContextCacheConfig,
): ContextCacheConfig {
  if (
    typeof config.cacheIntervals !== 'number' ||
    !Number.isInteger(config.cacheIntervals) ||
    config.cacheIntervals < MIN_CACHE_INTERVALS ||
    config.cacheIntervals > MAX_CACHE_INTERVALS
  ) {
    throw new RangeError(
      `cacheIntervals must be an integer between ${MIN_CACHE_INTERVALS} and ${MAX_CACHE_INTERVALS}.`,
    );
  }
  if (
    typeof config.ttlSeconds !== 'number' ||
    !Number.isInteger(config.ttlSeconds) ||
    config.ttlSeconds <= 0
  ) {
    throw new RangeError('ttlSeconds must be a positive integer.');
  }
  if (
    typeof config.minTokens !== 'number' ||
    !Number.isInteger(config.minTokens) ||
    config.minTokens < 0
  ) {
    throw new RangeError('minTokens must be a non-negative integer.');
  }
  return config;
}

/**
 * Creates a validated {@link ContextCacheConfig} with default values.
 *
 * @param params Optional partial {@link ContextCacheConfig} overriding defaults.
 * @returns A {@link ContextCacheConfig} object with defaults populated.
 * @throws {RangeError} When `cacheIntervals`, `ttlSeconds`, or `minTokens` is
 *     out of range or not an integer.
 */
export function createContextCacheConfig(
  params: Partial<ContextCacheConfig> = {},
): ContextCacheConfig {
  return validateContextCacheConfig({
    ...params,
    cacheIntervals: params.cacheIntervals ?? 10,
    ttlSeconds: params.ttlSeconds ?? 1800,
    minTokens: params.minTokens ?? 0,
  });
}
