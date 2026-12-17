/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {CompactedEvent} from '../events/compacted_event.js';
import type {Event} from '../events/event.js';

/**
 * A unique symbol to identify {@link BaseEventsSummarizer} implementations
 * across multiple package copies.
 */
const BASE_EVENTS_SUMMARIZER_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.baseEventsSummarizer',
);

/**
 * Type guard to check if an object is a {@link BaseEventsSummarizer}.
 *
 * @param obj The value to inspect.
 * @returns True if `obj` is a {@link BaseEventsSummarizer}, false otherwise.
 */
export function isBaseEventsSummarizer(
  obj: unknown,
): obj is BaseEventsSummarizer {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BASE_EVENTS_SUMMARIZER_SIGNATURE_SYMBOL in obj &&
    obj[BASE_EVENTS_SUMMARIZER_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Base class for summarizing a window of session events into a single
 * {@link CompactedEvent}.
 */
export abstract class BaseEventsSummarizer {
  readonly [BASE_EVENTS_SUMMARIZER_SIGNATURE_SYMBOL] = true;

  /**
   * Summarizes a list of events into a single {@link CompactedEvent}.
   *
   * @param events The events to summarize, ordered chronologically.
   * @param abortSignal Optional signal to cancel summarization.
   * @returns A new {@link CompactedEvent} covering the summarized range, or
   *   `undefined` when no summary was produced.
   */
  abstract maybeSummarizeEvents(
    events: readonly Event[],
    abortSignal?: AbortSignal,
  ): Promise<CompactedEvent | undefined>;
}
