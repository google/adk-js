/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InvocationContext, requireAgent} from '../agents/invocation_context.js';
import {getContents} from '../agents/processors/content_processor_utils.js';
import {isCompactedEvent} from '../events/compacted_event.js';
import {Event} from '../events/event.js';
import {BaseContextCompactor} from './base_context_compactor.js';
import {
  applyCompactionRanges,
  calculateRetainStartIndex,
} from './compaction_utils.js';
import {BaseSummarizer} from './summarizers/base_summarizer.js';

/** Rough estimate used when no usage metadata is available. */
const CHARS_PER_TOKEN = 4;

export interface TokenBasedContextCompactorOptions {
  /**
   * Prompt-size threshold (in tokens) that triggers compaction. Compared
   * against the most recently observed LLM request size
   * (`usageMetadata.promptTokenCount`), falling back to a character-based
   * estimate of the effective contents when no usage metadata is available.
   */
  tokenThreshold: number;
  /**
   * The minimum number of raw events to keep at the end of the session.
   * Compaction will not affect these tail events (unless needed for tool splits).
   */
  eventRetentionSize: number;
  /** The summarizer used to create the compacted event content. */
  summarizer: BaseSummarizer;
}

/**
 * A context compactor that uses token count to determine when to compact events.
 * Oldest events are summarized into a CompactedEvent when the session
 * history exceeds the token threshold.
 */
export class TokenBasedContextCompactor implements BaseContextCompactor {
  private readonly tokenThreshold: number;
  private readonly eventRetentionSize: number;
  private readonly summarizer: BaseSummarizer;

  constructor(options: TokenBasedContextCompactorOptions) {
    this.tokenThreshold = options.tokenThreshold;
    this.eventRetentionSize = options.eventRetentionSize;
    this.summarizer = options.summarizer;
  }

  shouldCompact(
    invocationContext: InvocationContext,
  ): boolean | Promise<boolean> {
    const events = invocationContext.session.events;
    const activeEvents = applyCompactionRanges(
      events,
      invocationContext.isolationScope,
    );
    const rawEvents = activeEvents.filter((e) => !isCompactedEvent(e));

    if (rawEvents.length <= this.eventRetentionSize) {
      return false;
    }

    const retainStartIndex = calculateRetainStartIndex(
      rawEvents,
      this.eventRetentionSize,
    );
    if (retainStartIndex === 0) {
      return false;
    }

    const promptTokenCount = latestPromptTokenCount(
      activeEvents,
      invocationContext,
    );
    if (promptTokenCount === undefined) {
      return false;
    }

    return promptTokenCount > this.tokenThreshold;
  }

  async compact(invocationContext: InvocationContext): Promise<void> {
    const events = invocationContext.session.events;
    const activeEvents = applyCompactionRanges(
      events,
      invocationContext.isolationScope,
    );
    const rawEvents: Event[] = [];
    const rawEventIndices: number[] = [];
    for (let i = 0; i < activeEvents.length; i++) {
      if (!isCompactedEvent(activeEvents[i])) {
        rawEvents.push(activeEvents[i]);
        rawEventIndices.push(i);
      }
    }

    if (rawEvents.length <= this.eventRetentionSize) {
      return;
    }

    const retainStartIndex = calculateRetainStartIndex(
      rawEvents,
      this.eventRetentionSize,
    );

    if (retainStartIndex === 0) {
      // Cannot compact if we have to retain everything
      return;
    }

    const splitIndex =
      retainStartIndex < rawEventIndices.length
        ? rawEventIndices[retainStartIndex]
        : activeEvents.length;
    const eventsToCompact = activeEvents.slice(0, splitIndex);

    const compactedEvent = await this.summarizer.summarize(eventsToCompact);

    // Provide default actions and metadata if the summarizer omits it
    if (!compactedEvent.actions) {
      compactedEvent.actions = {
        stateDelta: {},
        artifactDelta: {},
        requestedAuthConfigs: {},
        requestedToolConfirmations: {},
      };
    }

    compactedEvent.isolationScope ??= invocationContext.isolationScope;
    invocationContext.session.events.push(compactedEvent);
  }
}

/**
 * Returns the most recently observed prompt token count, if available.
 *
 * Each model response's `usageMetadata.promptTokenCount` is the measured size
 * of the entire request that produced it (system instruction + tools + full
 * history), so the latest one is used directly. These values must not be
 * summed across events: each already includes all prior history, so a sum
 * grows with call count rather than context size.
 *
 * For a generation that @google/genai resumed after continuation pauses,
 * promptTokenCount is summed over every resumed request, each of which resent
 * the prompt, so `initialPromptTokenCount` is used instead when present.
 */
function latestPromptTokenCount(
  activeEvents: Event[],
  invocationContext: InvocationContext,
): number | undefined {
  for (let i = activeEvents.length - 1; i >= 0; i--) {
    if (isCompactedEvent(activeEvents[i])) {
      // Usage on a compaction summary measures the summarizer prompt, and any
      // earlier counts describe a prompt the summary already replaced.
      break;
    }
    const usage = activeEvents[i].usageMetadata;
    const count = usage?.initialPromptTokenCount ?? usage?.promptTokenCount;
    if (count !== undefined) {
      return count;
    }
  }
  return estimatePromptTokenCount(activeEvents, invocationContext);
}

/**
 * Returns an approximate prompt token count from the active events.
 *
 * Mirrors the effective content-building path used by the content request
 * processor, so the estimate aligns with what would actually be sent to the
 * LLM (it cannot account for the system instruction or tool schemas, which
 * are not derivable from session events).
 */
function estimatePromptTokenCount(
  activeEvents: Event[],
  invocationContext: InvocationContext,
): number | undefined {
  const contents = getContents(
    activeEvents,
    requireAgent(invocationContext).name,
    invocationContext.branch,
  );

  let totalChars = 0;
  for (const content of contents) {
    for (const part of content.parts ?? []) {
      if (part.text) {
        totalChars += part.text.length;
      }
      if (part.functionCall) {
        totalChars += JSON.stringify(part.functionCall).length;
      }
      if (part.functionResponse) {
        totalChars += JSON.stringify(part.functionResponse).length;
      }
    }
  }

  if (totalChars <= 0) {
    return undefined;
  }
  return Math.ceil(totalChars / CHARS_PER_TOKEN);
}
