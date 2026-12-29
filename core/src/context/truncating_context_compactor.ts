/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InvocationContext} from '../agents/invocation_context.js';
import {BaseContextCompactor} from './base_context_compactor.js';
import {
  calculateRetainStartIndex,
  isEventVisibleInIsolationScope,
} from './compaction_utils.js';

export interface TruncatingContextCompactorOptions {
  /** Target tail size. A retained tool response also keeps its matching call. */
  threshold: number;
  /** Keep the first X events in the history, which often act as the initial grounding prompt. */
  preserveLeadingEvents?: number;
}

/**
 * Truncates the oldest events without separating retained responses from their calls.
 */
export class TruncatingContextCompactor implements BaseContextCompactor {
  private readonly threshold: number;
  private readonly preserveLeadingEvents: number;

  constructor(options: TruncatingContextCompactorOptions) {
    this.threshold = Math.ceil(options.threshold);
    this.preserveLeadingEvents = options.preserveLeadingEvents ?? 0;
  }

  shouldCompact(invocationContext: InvocationContext): boolean {
    return this.indicesToRemove(invocationContext).length > 0;
  }

  compact(invocationContext: InvocationContext): void {
    const events = invocationContext.session.events;
    for (const index of this.indicesToRemove(invocationContext).reverse()) {
      events.splice(index, 1);
    }
  }

  private indicesToRemove(invocationContext: InvocationContext): number[] {
    const events = invocationContext.session.events;
    const visibleIndices = events.flatMap((event, index) =>
      isEventVisibleInIsolationScope(event, invocationContext.isolationScope)
        ? [index]
        : [],
    );
    const candidates = visibleIndices.slice(
      Math.max(0, this.preserveLeadingEvents),
    );
    if (candidates.length <= this.threshold) return [];

    // With no retained tail there are no responses to protect.
    if (this.threshold <= 0) return candidates;

    const split = calculateRetainStartIndex(
      candidates.map((index) => events[index]),
      this.threshold,
    );
    return candidates.slice(0, split);
  }
}
