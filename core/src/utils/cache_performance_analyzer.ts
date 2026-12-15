/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {SessionNotFoundError} from '../errors/session_not_found_error.js';
import type {Event} from '../events/event.js';
import type {CacheMetadata} from '../models/cache_metadata.js';
import type {BaseSessionService} from '../sessions/base_session_service.js';
import type {CompositeSessionKey} from '../sessions/session.js';

const CACHE_PERFORMANCE_ANALYZER_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.cachePerformanceAnalyzer',
);

/**
 * Checks whether a value is a {@link CachePerformanceAnalyzer} instance.
 *
 * @param obj The value to inspect.
 * @returns `true` if `obj` is a {@link CachePerformanceAnalyzer} instance.
 */
export function isCachePerformanceAnalyzer(
  obj: unknown,
): obj is CachePerformanceAnalyzer {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    CACHE_PERFORMANCE_ANALYZER_SIGNATURE_SYMBOL in obj &&
    obj[CACHE_PERFORMANCE_ANALYZER_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Options for constructing a {@link CachePerformanceAnalyzer}.
 */
export interface CachePerformanceAnalyzerOptions {
  /** The session service used to fetch session event histories. */
  readonly sessionService: BaseSessionService;
}

/**
 * Parameters for analyzing an agent's context cache performance in a session.
 */
export interface AnalyzeAgentCachePerformanceParams extends CompositeSessionKey {
  /** The name of the agent whose cache performance to analyze. */
  readonly agentName: string;
}

/**
 * Result returned when an agent has no recorded context cache metadata in a
 * session.
 */
export interface NoCacheDataPerformanceAnalysis {
  /** Indicates that no cache metadata was found for the target agent. */
  readonly status: 'no_cache_data';
}

/**
 * Aggregated context cache performance metrics for an agent in a session.
 */
export interface ActiveCachePerformanceAnalysis {
  /** Indicates that cache metadata was found for the target agent. */
  readonly status: 'active';

  /** Number of events for the agent that carry context cache metadata. */
  readonly requestsWithCache: number;

  /** Average maximum invocations used per distinct active cache instance. */
  readonly avgInvocationsUsed: number;

  /**
   * Resource name of the most recent cache entry, or omitted when the latest
   * entry is fingerprint-only.
   */
  readonly latestCache?: string;

  /** Number of distinct active cache resource names observed for the agent. */
  readonly cacheRefreshes: number;

  /** Total invocations across all distinct active cache instances. */
  readonly totalInvocations: number;

  /** Total prompt tokens across all usage-bearing events for the agent. */
  readonly totalPromptTokens: number;

  /** Total cached content tokens across all usage-bearing events for the agent. */
  readonly totalCachedTokens: number;

  /** Percentage of prompt tokens served from cache (`0` when no prompt tokens). */
  readonly cacheHitRatioPercent: number;

  /**
   * Percentage of usage-bearing requests that had cached content tokens (`0`
   * when no requests).
   */
  readonly cacheUtilizationRatioPercent: number;

  /** Average cached content tokens per usage-bearing request (`0` when none). */
  readonly avgCachedTokensPerRequest: number;

  /** Total number of usage-bearing events processed for the agent. */
  readonly totalRequests: number;

  /** Number of usage-bearing events with positive cached content token counts. */
  readonly requestsWithCacheHits: number;
}

/**
 * Result returned by {@link CachePerformanceAnalyzer.analyzeAgentCachePerformance}.
 */
export type CachePerformanceAnalysis =
  NoCacheDataPerformanceAnalysis | ActiveCachePerformanceAnalysis;

/**
 * Extracts {@link CacheMetadata} entries in chronological order from session
 * events, optionally filtered to a single agent.
 *
 * @param events The session events to scan.
 * @param agentName Optional agent name to filter by; when omitted, entries from
 *     all agents are included.
 * @returns Chronological array of matching {@link CacheMetadata} entries.
 */
export function extractAgentCacheHistory(
  events: readonly Event[],
  agentName?: string,
): CacheMetadata[] {
  const cacheHistory: CacheMetadata[] = [];
  for (const event of events) {
    if (
      event.cacheMetadata != null &&
      (agentName === undefined || event.author === agentName)
    ) {
      cacheHistory.push(event.cacheMetadata);
    }
  }
  return cacheHistory;
}

/**
 * Analyzes context cache performance metrics from a session's event history.
 */
export class CachePerformanceAnalyzer {
  /**
   * Signature symbol identifying {@link CachePerformanceAnalyzer} instances
   * across package copies.
   */
  readonly [CACHE_PERFORMANCE_ANALYZER_SIGNATURE_SYMBOL] = true;

  /** The session service used to load sessions for analysis. */
  readonly sessionService: BaseSessionService;

  /**
   * Creates a {@link CachePerformanceAnalyzer} backed by `sessionService`.
   *
   * @param options Configuration containing the session service.
   * @throws {TypeError} When `options` or `options.sessionService` is missing
   *     or invalid.
   */
  constructor(options: CachePerformanceAnalyzerOptions) {
    if (
      typeof options !== 'object' ||
      options === null ||
      Array.isArray(options) ||
      typeof options.sessionService !== 'object' ||
      options.sessionService === null ||
      typeof options.sessionService.getSession !== 'function'
    ) {
      throw new TypeError(
        'CachePerformanceAnalyzer requires a sessionService.',
      );
    }
    this.sessionService = options.sessionService;
  }

  /**
   * Computes context cache reuse, refresh, and token efficiency metrics for an
   * agent within a session.
   *
   * @param params Composite session key and target agent name.
   * @returns Either a no-cache-data status or active performance metrics.
   * @throws {TypeError} When `params` is not a non-null object or
   *     `params.agentName` is not a string.
   * @throws {SessionNotFoundError} When the requested session does not exist.
   */
  async analyzeAgentCachePerformance(
    params: AnalyzeAgentCachePerformanceParams,
  ): Promise<CachePerformanceAnalysis> {
    if (
      typeof params !== 'object' ||
      params === null ||
      Array.isArray(params) ||
      typeof params.agentName !== 'string'
    ) {
      throw new TypeError(
        'analyzeAgentCachePerformance requires a parameter object with a string agentName.',
      );
    }

    const session = await this.sessionService.getSession({
      sessionId: params.sessionId,
      appName: params.appName,
      userId: params.userId,
    });
    if (session == null) {
      throw new SessionNotFoundError(`Session not found: ${params.sessionId}`);
    }

    const cacheHistory = extractAgentCacheHistory(
      session.events,
      params.agentName,
    );
    if (cacheHistory.length === 0) {
      return {status: 'no_cache_data'};
    }

    let totalPromptTokens = 0;
    let totalCachedTokens = 0;
    let requestsWithCacheHits = 0;
    let totalRequests = 0;

    for (const event of session.events) {
      if (event.author === params.agentName && event.usageMetadata) {
        totalRequests += 1;
        const promptTokenCount = event.usageMetadata.promptTokenCount;
        if (promptTokenCount != null && promptTokenCount > 0) {
          totalPromptTokens += promptTokenCount;
        }
        const cachedContentTokenCount =
          event.usageMetadata.cachedContentTokenCount;
        if (cachedContentTokenCount != null && cachedContentTokenCount > 0) {
          totalCachedTokens += cachedContentTokenCount;
          requestsWithCacheHits += 1;
        }
      }
    }

    const cacheHitRatioPercent =
      totalPromptTokens > 0 ? (totalCachedTokens / totalPromptTokens) * 100 : 0;
    const cacheUtilizationRatioPercent =
      totalRequests > 0 ? (requestsWithCacheHits / totalRequests) * 100 : 0;
    const avgCachedTokensPerRequest =
      totalRequests > 0 ? totalCachedTokens / totalRequests : 0;

    // Each response carries the cumulative counter for its cache, not an
    // additional invocation count, so keep the maximum counter per cache name.
    const cacheInvocations = new Map<string, number>();
    const uniqueCacheNames = new Set<string>();
    for (const cache of cacheHistory) {
      if (cache.cacheName != null) {
        uniqueCacheNames.add(cache.cacheName);
        if (cache.invocationsUsed != null) {
          const previousMax = cacheInvocations.get(cache.cacheName) ?? 0;
          cacheInvocations.set(
            cache.cacheName,
            Math.max(previousMax, cache.invocationsUsed),
          );
        }
      }
    }

    let totalInvocations = 0;
    for (const invocations of cacheInvocations.values()) {
      totalInvocations += invocations;
    }

    const avgInvocationsUsed =
      cacheInvocations.size > 0 ? totalInvocations / cacheInvocations.size : 0;
    const latestCache = cacheHistory[cacheHistory.length - 1]?.cacheName;

    return {
      status: 'active',
      requestsWithCache: cacheHistory.length,
      avgInvocationsUsed,
      ...(latestCache != null ? {latestCache} : {}),
      cacheRefreshes: uniqueCacheNames.size,
      totalInvocations,
      totalPromptTokens,
      totalCachedTokens,
      cacheHitRatioPercent,
      cacheUtilizationRatioPercent,
      avgCachedTokensPerRequest,
      totalRequests,
      requestsWithCacheHits,
    };
  }
}
