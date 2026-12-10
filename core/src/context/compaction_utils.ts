/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CompactedEvent,
  isCompactedEvent,
} from '../events/compacted_event.js';
import {
  Event,
  getFunctionCalls,
  getFunctionResponses,
} from '../events/event.js';

const COMPACTION_MODE_METADATA_KEY = 'adkCompactionMode';
const RANGE_COMPACTION_MODE = 'range';

/**
 * Returns whether a {@link CompactedEvent} uses range-based compaction
 * semantics (`[startTime, endTime]`) rather than cumulative prefix-cutoff
 * semantics (`(-Infinity, endTime]`).
 */
export function isRangeCompactedEvent(event: CompactedEvent): boolean {
  return (
    event.customMetadata?.[COMPACTION_MODE_METADATA_KEY] ===
    RANGE_COMPACTION_MODE
  );
}

/**
 * Returns a {@link CompactedEvent} marked for range-based prompt assembly,
 * without mutating the input event.
 */
export function markRangeCompactedEvent(event: CompactedEvent): CompactedEvent {
  if (isRangeCompactedEvent(event)) {
    return event;
  }
  return {
    ...event,
    customMetadata: {
      ...(event.customMetadata ?? {}),
      [COMPACTION_MODE_METADATA_KEY]: RANGE_COMPACTION_MODE,
    },
  };
}

/**
 * A non-subsumed compaction range produced by a {@link CompactedEvent}.
 */
export interface CompactionRange {
  /** Original index of the {@link CompactedEvent} in the input event array. */
  readonly index: number;
  /**
   * Effective start timestamp of the compacted range (`-Infinity` for
   * cumulative summaries that replace all prior history up to `endTime`).
   */
  readonly startTime: number;
  /** End timestamp of the compacted range. */
  readonly endTime: number;
}

interface ScopedCompactionRange extends CompactionRange {
  readonly isolationScope: string | undefined;
}

function compareNumbers(a: number, b: number): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function mergeCoverageRanges(
  ranges: readonly CompactionRange[],
): Array<{start: number; end: number}> {
  const validRanges = ranges
    .filter((range) => range.startTime <= range.endTime)
    .sort(
      (a, b) =>
        compareNumbers(a.startTime, b.startTime) ||
        compareNumbers(a.endTime, b.endTime),
    );
  const coverage: Array<{start: number; end: number}> = [];
  for (const range of validRanges) {
    const last = coverage[coverage.length - 1];
    if (last !== undefined && range.startTime <= last.end) {
      last.end = Math.max(last.end, range.endTime);
    } else {
      coverage.push({start: range.startTime, end: range.endTime});
    }
  }
  return coverage;
}

function isTimestampCompacted(
  timestamp: number,
  coverage: ReadonlyArray<{start: number; end: number}>,
): boolean {
  if (Number.isNaN(timestamp) || coverage.length === 0) {
    return false;
  }
  let low = 0;
  let high = coverage.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (coverage[mid].start <= timestamp) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  const intervalIndex = low - 1;
  return intervalIndex >= 0 && timestamp <= coverage[intervalIndex].end;
}

/**
 * Re-injects compacted `functionCall` events (and their compacted parallel
 * sibling responses) referenced by surviving `functionResponse` events.
 *
 * Ownership is resolved in `sourceEvents` order by object identity so reused
 * call IDs always pair with the latest preceding call.
 */
function recoverCompactedFunctionCalls(
  activeEvents: Event[],
  sourceEvents: readonly Event[],
): Event[] {
  if (!activeEvents.some((event) => getFunctionResponses(event).length > 0)) {
    return activeEvents;
  }

  const presentEvents = new Set<Event>(activeEvents);
  const latestCallById = new Map<string, Event>();
  const callByResponse = new Map<Event, Map<string, Event>>();
  const responseByCall = new Map<Event, Map<string, Event>>();
  const survivingResponses = new Map<Event, Set<string>>();

  for (const event of sourceEvents) {
    for (const functionResponse of getFunctionResponses(event)) {
      const responseId = functionResponse.id;
      if (!responseId) {
        continue;
      }
      const callEvent = latestCallById.get(responseId);
      if (callEvent === undefined) {
        continue;
      }
      let responseCalls = callByResponse.get(event);
      if (responseCalls === undefined) {
        responseCalls = new Map<string, Event>();
        callByResponse.set(event, responseCalls);
      }
      responseCalls.set(responseId, callEvent);

      if (presentEvents.has(event)) {
        let survivingIds = survivingResponses.get(callEvent);
        if (survivingIds === undefined) {
          survivingIds = new Set<string>();
          survivingResponses.set(callEvent, survivingIds);
        }
        survivingIds.add(responseId);
      }

      let callResponses = responseByCall.get(callEvent);
      if (callResponses === undefined) {
        callResponses = new Map<string, Event>();
        responseByCall.set(callEvent, callResponses);
      }
      const existing = callResponses.get(responseId);
      if (existing === undefined || event.timestamp >= existing.timestamp) {
        callResponses.set(responseId, event);
      }
    }

    for (const functionCall of getFunctionCalls(event)) {
      if (functionCall.id) {
        latestCallById.set(functionCall.id, event);
      }
    }
  }

  const result: Event[] = [];
  const reinjectedCalls = new Set<Event>();
  const reinjectedResponses = new Set<Event>();

  for (const event of activeEvents) {
    const responseCalls = callByResponse.get(event);
    if (responseCalls !== undefined) {
      for (const functionResponse of getFunctionResponses(event)) {
        const responseId = functionResponse.id;
        if (!responseId) {
          continue;
        }
        const callEvent = responseCalls.get(responseId);
        if (
          callEvent === undefined ||
          presentEvents.has(callEvent) ||
          reinjectedCalls.has(callEvent)
        ) {
          continue;
        }
        result.push(callEvent);
        reinjectedCalls.add(callEvent);

        const callResponses = responseByCall.get(callEvent);
        const survivingIds = survivingResponses.get(callEvent);
        for (const siblingCall of getFunctionCalls(callEvent)) {
          if (!siblingCall.id || survivingIds?.has(siblingCall.id)) {
            continue;
          }
          const siblingResponse = callResponses?.get(siblingCall.id);
          if (
            siblingResponse !== undefined &&
            !presentEvents.has(siblingResponse) &&
            !reinjectedResponses.has(siblingResponse)
          ) {
            result.push(siblingResponse);
            reinjectedResponses.add(siblingResponse);
          }
        }
      }
    }
    result.push(event);
  }

  return reinjectedCalls.size > 0 ? result : activeEvents;
}

/**
 * Returns non-subsumed {@link CompactedEvent} ranges in their original event
 * order.
 *
 * Range-marked summaries use `[startTime, endTime]`; unmarked cumulative
 * summaries use `(-Infinity, endTime]` so they supersede earlier summaries and
 * all raw events through `endTime`. Any containing range supersedes ranges
 * contained within it, and identical ranges retain the latest event. Unscoped
 * summaries only subsume unscoped summaries, while summaries matching
 * `currentIsolationScope` subsume both scoped and unscoped summaries. Ranges
 * with `NaN` bounds are retained without superseding or being superseded by
 * comparable ranges.
 *
 * @param events Chronological list of events to inspect.
 * @param currentIsolationScope Optional caller scope used to allow same-scope
 *   summaries to subsume unscoped summaries.
 * @returns Non-subsumed compaction ranges in event order.
 */
export function getCompactionRanges(
  events: readonly Event[],
  currentIsolationScope?: string,
): CompactionRange[] {
  const ranges: ScopedCompactionRange[] = [];
  const comparable: ScopedCompactionRange[] = [];
  const retained = new Set<number>();

  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    if (!isCompactedEvent(event)) {
      continue;
    }
    const endTime = event.endTime;
    if (typeof endTime !== 'number') {
      continue;
    }
    const rangeScoped = isRangeCompactedEvent(event);
    if (rangeScoped && typeof event.startTime !== 'number') {
      continue;
    }
    const startTime = rangeScoped ? event.startTime : Number.NEGATIVE_INFINITY;
    const item: ScopedCompactionRange = {
      index,
      startTime,
      endTime,
      isolationScope: event.isolationScope,
    };
    ranges.push(item);
    if (Number.isNaN(startTime) || Number.isNaN(endTime)) {
      retained.add(index);
    } else {
      comparable.push(item);
    }
  }

  comparable.sort(
    (a, b) =>
      compareNumbers(a.startTime, b.startTime) ||
      compareNumbers(b.endTime, a.endTime) ||
      (b.isolationScope !== undefined ? 1 : 0) -
        (a.isolationScope !== undefined ? 1 : 0) ||
      b.index - a.index,
  );

  let maxUnscopedEnd: number | undefined;
  const maxScopedEndByScope = new Map<string, number>();

  for (const {index, endTime, isolationScope} of comparable) {
    if (isolationScope === undefined) {
      if (maxUnscopedEnd === undefined || endTime > maxUnscopedEnd) {
        retained.add(index);
        maxUnscopedEnd = endTime;
      }
      continue;
    }

    const maxScopedEnd = maxScopedEndByScope.get(isolationScope);
    if (maxScopedEnd === undefined || endTime > maxScopedEnd) {
      retained.add(index);
      maxScopedEndByScope.set(isolationScope, endTime);
      if (
        currentIsolationScope !== undefined &&
        isolationScope === currentIsolationScope &&
        (maxUnscopedEnd === undefined || endTime > maxUnscopedEnd)
      ) {
        maxUnscopedEnd = endTime;
      }
    }
  }

  return ranges
    .filter((item) => retained.has(item.index))
    .map(({index, startTime, endTime}) => ({index, startTime, endTime}));
}

/**
 * Filters the events to return only the active events since the latest compaction.
 * If no compaction has occurred, returns all visible events.
 *
 * @param events The full history of events.
 * @param currentIsolationScope The scope of the caller. Events tagged with a
 *   different scope are withheld.
 * @returns The active events, starting with the latest CompactedEvent if present.
 */
export function getActiveEvents(
  events: readonly Event[],
  currentIsolationScope?: string,
): Event[] {
  const visibleEvents = events.filter((event) =>
    isEventVisibleInIsolationScope(event, currentIsolationScope),
  );
  const latest = visibleEvents.filter(isCompactedEvent).pop();
  return latest
    ? [
        latest,
        ...visibleEvents.filter(
          (e) => !isCompactedEvent(e) && e.timestamp > latest.endTime,
        ),
      ]
    : visibleEvents;
}

/**
 * Filters the events to return active events after applying compaction ranges.
 *
 * Range-marked {@link CompactedEvent}s elide raw events within `[startTime,
 * endTime]`, while unmarked cumulative summaries elide all covered history
 * through `endTime`. Unscoped summaries only elide unscoped raw events;
 * summaries matching `currentIsolationScope` elide both shared and same-scope
 * events. Any compacted `functionCall` event referenced by a surviving
 * `functionResponse` (along with compacted parallel sibling responses) is
 * re-injected before that response so tool call/response pairing stays valid.
 *
 * @param events The full history of events.
 * @param currentIsolationScope The scope of the caller. Events tagged with a
 *   different scope are withheld.
 * @returns The active events with compaction applied in chronological order.
 */
export function applyCompactionRanges(
  events: readonly Event[],
  currentIsolationScope?: string,
): Event[] {
  const visibleEvents = events.filter((event) =>
    isEventVisibleInIsolationScope(event, currentIsolationScope),
  );
  const compactionRanges = getCompactionRanges(
    visibleEvents,
    currentIsolationScope,
  );
  if (compactionRanges.length === 0) {
    return visibleEvents.filter((event) => !isCompactedEvent(event));
  }

  const scopedRanges = compactionRanges.filter(
    (range) => visibleEvents[range.index].isolationScope !== undefined,
  );
  const unscopedCoverage = mergeCoverageRanges(compactionRanges);
  const scopedCoverage = mergeCoverageRanges(scopedRanges);

  const retainedIndexes = new Set(compactionRanges.map((range) => range.index));
  const positioned: Array<{position: number; index: number; event: Event}> = [];

  for (let index = 0; index < visibleEvents.length; index++) {
    const event = visibleEvents[index];
    if (isCompactedEvent(event)) {
      if (retainedIndexes.has(index)) {
        positioned.push({position: event.endTime, index, event});
      }
      continue;
    }
    const coverage =
      event.isolationScope === undefined ? unscopedCoverage : scopedCoverage;
    if (!isTimestampCompacted(event.timestamp, coverage)) {
      positioned.push({position: event.timestamp, index, event});
    }
  }

  positioned.sort((a, b) => {
    const aNaN = Number.isNaN(a.position);
    const bNaN = Number.isNaN(b.position);
    if (aNaN && bNaN) {
      return a.index - b.index;
    }
    if (aNaN) {
      return 1;
    }
    if (bNaN) {
      return -1;
    }
    return compareNumbers(a.position, b.position) || a.index - b.index;
  });

  return recoverCompactedFunctionCalls(
    positioned.map((item) => item.event),
    visibleEvents,
  );
}

/**
 * Whether an event is visible to a caller's isolation scope.
 * Untagged events are shared history; tagged events are visible only to their
 * own scope. An unscoped caller therefore sees only shared history.
 */
export function isEventVisibleInIsolationScope(
  event: Event,
  currentIsolationScope?: string,
): boolean {
  return (
    event.isolationScope === undefined ||
    event.isolationScope === currentIsolationScope
  );
}

/**
 * Determines the baseline index to retain from active raw events,
 * ensuring we don't split between a function call and its response.
 *
 * Two checks protect a pair, mirroring the two places that can otherwise
 * observe half of it:
 * - Adjacent pairs: while the event before the split contains a function call
 *   and the event at the split contains a function response, move the split
 *   earlier.
 * - Non-adjacent pairs: extend the retained tail back to the nearest preceding
 *   call for every retained response ID, following any dependencies that
 *   extension exposes. This matches the content builder, which pairs calls and
 *   responses by ID alone after filtering by scope and branch, so a call on a
 *   sub-agent branch answered by an unbranched user response is still kept.
 *
 * @param rawEvents The active raw events to consider for compaction. They are
 *   already filtered to the caller's isolation scope.
 * @param eventRetentionSize The minimum number of raw events to keep at the end of the session.
 * @returns The index in `rawEvents` at which to split. Events before this index will be compacted.
 */
export function calculateRetainStartIndex(
  rawEvents: Event[],
  eventRetentionSize: number,
): number {
  let retainStartIndex = Math.max(0, rawEvents.length - eventRetentionSize);

  // Prevent splitting between an adjacent tool call and its response.
  while (retainStartIndex > 0) {
    const eventToRetain = rawEvents[retainStartIndex];
    const previousEvent = rawEvents[retainStartIndex - 1];

    if (
      getFunctionResponses(eventToRetain).length > 0 &&
      getFunctionCalls(previousEvent).length > 0
    ) {
      retainStartIndex--;
    } else {
      // No conflict, safe to split here.
      break;
    }
  }

  // State-only events can separate a call from its response. Pair by response
  // ID alone, exactly like `rearrangeEventsForLatestFunctionResponse`, and
  // record each response's nearest preceding call. Branch and scope tags are
  // not part of the key: `rawEvents` is scope-filtered, the branch is filtered
  // by the content builder, and a user response to a sub-agent call carries no
  // branch at all.
  const latestCalls = new Map<string, number>();
  const callDependencies = rawEvents.map((event, index) => {
    let earliestCall = index;
    for (const response of getFunctionResponses(event)) {
      if (response.id === undefined) continue;
      const callIndex = latestCalls.get(response.id);
      if (callIndex !== undefined) {
        earliestCall = Math.min(earliestCall, callIndex);
      }
    }
    // Register calls after responses so a later reuse of an ID cannot match
    // a response that came before it.
    for (const call of getFunctionCalls(event)) {
      if (call.id === undefined) continue;
      latestCalls.set(call.id, index);
    }
    return earliestCall;
  });

  // Extending the retained tail may expose more responses whose calls also
  // need to be retained, including when the original split was a state event.
  // The loop bound shrinks as `retainStartIndex` moves backwards; that is
  // intentional, and is what follows chained dependencies exposed by the
  // extension (a newly retained call may itself answer an earlier response).
  for (let index = rawEvents.length - 1; index >= retainStartIndex; index--) {
    retainStartIndex = Math.min(retainStartIndex, callDependencies[index]);
  }

  return retainStartIndex;
}
