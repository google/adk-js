/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type ContextCacheConfig,
  createContextCacheConfig,
  type ResolvedContextCacheConfig,
} from '../agents/context_cache_config.js';
import {logger} from '../utils/logger.js';
import type {LlmRequest} from './llm_request.js';

/**
 * Longest prefix cache lifetime supported by prefix-marking models (1 hour).
 * Shorter TTLs map to the standard short-lived cache tier.
 */
const ONE_HOUR_TTL_SECONDS = 3600;

/**
 * Resolves the normalized {@link ResolvedContextCacheConfig} governing an LLM
 * request, or returns `undefined` when caching is disabled or skipped.
 *
 * When `llmRequest.cacheableContentsTokenCount` is known (including `0`) and
 * falls below `minTokens`, caching is skipped and `undefined` is returned. When
 * `cacheableContentsTokenCount` is `undefined` (before the first measured
 * turn), the resolved config is returned.
 *
 * @param llmRequest Request whose cache configuration is being resolved.
 * @returns Normalized cache config to honor, or `undefined` to skip caching.
 */
export function resolveCacheConfig(
  llmRequest: LlmRequest,
): ResolvedContextCacheConfig | undefined {
  if (llmRequest.cacheConfig == null) {
    return undefined;
  }

  const cacheConfig = createContextCacheConfig(llmRequest.cacheConfig);
  const previousPromptTokens = llmRequest.cacheableContentsTokenCount;
  if (
    previousPromptTokens !== undefined &&
    previousPromptTokens !== null &&
    previousPromptTokens < cacheConfig.minTokens
  ) {
    logger.debug(
      `Skipping cache breakpoints: the previous prompt of ${previousPromptTokens} tokens is below the configured minimum of ${cacheConfig.minTokens}.`,
    );
    return undefined;
  }

  return cacheConfig;
}

/**
 * Validates a {@link ContextCacheConfig} and reports whether the configured
 * cache lifetime qualifies for the one-hour prefix-caching tier rather than
 * the short-lived default tier.
 *
 * @param cacheConfig Context cache configuration to validate and inspect.
 * @returns `true` when `ttlSeconds` (defaulting to `1800`) is at least `3600`.
 */
export function useOneHourTtl(cacheConfig: ContextCacheConfig): boolean {
  if (cacheConfig === undefined) {
    throw new TypeError('ContextCacheConfig must be a plain object.');
  }
  const {ttlSeconds} = createContextCacheConfig(cacheConfig);
  return ttlSeconds >= ONE_HOUR_TTL_SECONDS;
}
