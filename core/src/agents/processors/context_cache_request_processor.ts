/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Event} from '../../events/event.js';
import {
  type CacheMetadata,
  createCacheMetadata,
  formatCacheMetadata,
} from '../../models/cache_metadata.js';
import type {LlmRequest} from '../../models/llm_request.js';
import {logger} from '../../utils/logger.js';
import {type InvocationContext, requireAgent} from '../invocation_context.js';
import {BaseLlmRequestProcessor} from './base_llm_processor.js';

const CONTEXT_CACHE_REQUEST_PROCESSOR_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.contextCacheRequestProcessor',
);

interface FindCacheInfoParams {
  readonly events: readonly Event[];
  readonly agentName: string;
  readonly currentInvocationId: string;
}

interface CacheInfoFromEvents {
  readonly cacheMetadata?: CacheMetadata;
  readonly previousTokenCount?: number;
}

function findCacheInfoFromEvents({
  events,
  agentName,
  currentInvocationId,
}: FindCacheInfoParams): CacheInfoFromEvents {
  let cacheMetadata: CacheMetadata | undefined;
  let previousTokenCount: number | undefined;

  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.author !== agentName) {
      continue;
    }

    if (cacheMetadata === undefined && event.cacheMetadata !== undefined) {
      const storedMetadata = event.cacheMetadata;
      if (
        event.invocationId &&
        event.invocationId !== currentInvocationId &&
        storedMetadata.cacheName !== undefined
      ) {
        if (storedMetadata.invocationsUsed === undefined) {
          throw new Error(
            'Active cache metadata must include invocationsUsed.',
          );
        }
        cacheMetadata = createCacheMetadata({
          ...storedMetadata,
          invocationsUsed: storedMetadata.invocationsUsed + 1,
        });
      } else {
        cacheMetadata = createCacheMetadata(storedMetadata);
      }
    }

    if (previousTokenCount === undefined) {
      const promptTokenCount =
        event.usageMetadata?.initialPromptTokenCount ??
        event.usageMetadata?.promptTokenCount;
      if (promptTokenCount !== undefined) {
        previousTokenCount = promptTokenCount;
      }
    }

    if (cacheMetadata !== undefined && previousTokenCount !== undefined) {
      break;
    }
  }

  return {cacheMetadata, previousTokenCount};
}

/**
 * Checks whether an object is a {@link ContextCacheRequestProcessor}.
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
 * Request processor that populates context caching fields on {@link LlmRequest}.
 *
 * Copies {@link InvocationContext.contextCacheConfig} onto the request and
 * scans session events in reverse for the current agent's latest
 * {@link CacheMetadata} and prior prompt token count. Model-specific cache
 * managers such as {@link GeminiContextCacheManager} handle cache creation,
 * reuse, and cleanup.
 */
export class ContextCacheRequestProcessor extends BaseLlmRequestProcessor {
  readonly [CONTEXT_CACHE_REQUEST_PROCESSOR_SIGNATURE_SYMBOL] = true;

  /**
   * Populates `cacheConfig`, `cacheMetadata`, and `cacheableContentsTokenCount`
   * on `llmRequest` when context caching is configured for the invocation.
   *
   * @param invocationContext The current invocation context.
   * @param llmRequest The request to populate with context caching fields.
   */
  // eslint-disable-next-line require-yield -- BaseLlmRequestProcessor mandates an AsyncGenerator signature.
  override async *runAsync(
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
  ): AsyncGenerator<Event, void, void> {
    if (!invocationContext.contextCacheConfig) {
      return;
    }

    const agentName = requireAgent(invocationContext).name;
    llmRequest.cacheConfig = invocationContext.contextCacheConfig;

    const events = invocationContext.session?.events;
    const {cacheMetadata, previousTokenCount} = events?.length
      ? findCacheInfoFromEvents({
          events,
          agentName,
          currentInvocationId: invocationContext.invocationId,
        })
      : {};

    if (cacheMetadata !== undefined) {
      llmRequest.cacheMetadata = cacheMetadata;
      logger.debug(
        `Found cache metadata for agent ${agentName}: ${formatCacheMetadata(cacheMetadata)}`,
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
 * Shared singleton instance of {@link ContextCacheRequestProcessor}.
 */
export const CONTEXT_CACHE_REQUEST_PROCESSOR =
  new ContextCacheRequestProcessor();
