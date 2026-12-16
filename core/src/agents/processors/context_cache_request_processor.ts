/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  applyCompactionRanges,
  isCompactionEvent,
} from '../../context/compaction_utils.js';
import type {Event} from '../../events/event.js';
import type {CacheMetadata} from '../../models/cache_metadata.js';
import type {LlmRequest} from '../../models/llm_request.js';
import {isSegmentPrefix} from '../../utils/branch_trie.js';
import {logger} from '../../utils/logger.js';
import {type InvocationContext, requireAgent} from '../invocation_context.js';
import {BaseLlmRequestProcessor} from './base_llm_processor.js';
import {filterRewoundEvents} from './content_processor_utils.js';

interface ExtractedCacheInfo {
  cacheMetadata?: CacheMetadata;
  previousTokenCount?: number;
}

interface FindCacheInfoParams {
  events: Event[] | undefined;
  agentName: string;
  currentInvocationId: string;
  currentBranch?: string;
  currentIsolationScope?: string;
}

function findCacheInfoFromEvents({
  events,
  agentName,
  currentInvocationId,
  currentBranch,
  currentIsolationScope,
}: FindCacheInfoParams): ExtractedCacheInfo {
  if (!events || events.length === 0) {
    return {};
  }

  const activeEvents = applyCompactionRanges(
    filterRewoundEvents(events),
    currentIsolationScope,
  );
  let cacheMetadata: CacheMetadata | undefined;
  let previousTokenCount: number | undefined;

  for (let i = activeEvents.length - 1; i >= 0; i--) {
    const event = activeEvents[i];
    if (isCompactionEvent(event)) {
      continue;
    }
    if (event.author !== agentName) {
      continue;
    }
    if (
      currentBranch &&
      event.branch &&
      !isSegmentPrefix(currentBranch, event.branch)
    ) {
      continue;
    }

    if (cacheMetadata === undefined && event.cacheMetadata != null) {
      if (
        event.invocationId &&
        event.invocationId !== currentInvocationId &&
        event.cacheMetadata.cacheName !== undefined &&
        event.cacheMetadata.cacheName !== null
      ) {
        const invocationsUsed = event.cacheMetadata.invocationsUsed;
        if (
          typeof invocationsUsed !== 'number' ||
          !Number.isSafeInteger(invocationsUsed) ||
          invocationsUsed < 0
        ) {
          throw new Error(
            'Active cache metadata must include invocationsUsed.',
          );
        }
        cacheMetadata = {
          ...event.cacheMetadata,
          invocationsUsed: invocationsUsed + 1,
        };
      } else {
        cacheMetadata = {...event.cacheMetadata};
      }
    }

    const promptTokens =
      event.usageMetadata?.initialPromptTokenCount ??
      event.usageMetadata?.promptTokenCount;
    if (previousTokenCount === undefined && promptTokens != null) {
      previousTokenCount = promptTokens;
    }

    if (cacheMetadata !== undefined && previousTokenCount !== undefined) {
      break;
    }
  }

  return {cacheMetadata, previousTokenCount};
}

const CONTEXT_CACHE_REQUEST_PROCESSOR_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.contextCacheRequestProcessor',
);

/**
 * Type guard to check if an object is an instance of
 * {@link ContextCacheRequestProcessor}.
 *
 * @param obj The object to check.
 * @returns True if the object is an instance of
 *     {@link ContextCacheRequestProcessor}, false otherwise.
 */
export function isContextCacheRequestProcessor(
  obj: unknown,
): obj is ContextCacheRequestProcessor {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    CONTEXT_CACHE_REQUEST_PROCESSOR_SIGNATURE_SYMBOL in obj &&
    obj[CONTEXT_CACHE_REQUEST_PROCESSOR_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Request processor that populates context-caching configuration, prior cache
 * metadata, and the previous prompt token count on an {@link LlmRequest}.
 */
export class ContextCacheRequestProcessor extends BaseLlmRequestProcessor {
  /** A unique symbol to identify ContextCacheRequestProcessor instances. */
  readonly [CONTEXT_CACHE_REQUEST_PROCESSOR_SIGNATURE_SYMBOL] = true;
  /**
   * Attaches `contextCacheConfig`, clones the latest active, visible,
   * non-rewound, author-matched `cacheMetadata`, and records
   * `cacheableContentsTokenCount` on the request when context caching is
   * enabled on the invocation.
   *
   * @param invocationContext Current invocation context with cache settings
   *     and session history.
   * @param llmRequest Request mutated in place with caching fields.
   */
  // eslint-disable-next-line require-yield -- BaseLlmRequestProcessor mandates an AsyncGenerator signature even when no events are emitted.
  override async *runAsync(
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
  ): AsyncGenerator<Event, void, void> {
    if (!invocationContext.contextCacheConfig) {
      return;
    }

    const agentName = requireAgent(invocationContext).name;
    llmRequest.cacheConfig = invocationContext.contextCacheConfig;

    const {cacheMetadata, previousTokenCount} = findCacheInfoFromEvents({
      events: invocationContext.session?.events,
      agentName,
      currentInvocationId: invocationContext.invocationId,
      currentBranch: invocationContext.branch,
      currentIsolationScope: invocationContext.isolationScope,
    });

    if (cacheMetadata !== undefined) {
      llmRequest.cacheMetadata = cacheMetadata;
      logger.debug(
        `Found cache metadata for agent ${agentName} (fingerprint=${cacheMetadata.fingerprint}, contentsCount=${cacheMetadata.contentsCount})`,
      );
    }

    if (previousTokenCount !== undefined) {
      llmRequest.cacheableContentsTokenCount = previousTokenCount;
      logger.debug(
        `Found previous prompt token count for agent ${agentName}: ${previousTokenCount}`,
      );
    }

    logger.debug(`Context caching enabled for agent ${agentName}`);
  }
}

/**
 * Singleton instance of {@link ContextCacheRequestProcessor} used in
 * {@link LlmAgent} default request processing.
 */
export const CONTEXT_CACHE_REQUEST_PROCESSOR =
  new ContextCacheRequestProcessor();
