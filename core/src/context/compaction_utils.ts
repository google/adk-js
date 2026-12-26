/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Content, Part} from '@google/genai';

import {isCompactedEvent} from '../events/compacted_event.js';
import {
  Event,
  getFunctionCalls,
  getFunctionResponses,
} from '../events/event.js';
import type {EventCompaction} from '../events/event_actions.js';
import {isLiveArtifactPart} from '../utils/content_utils.js';

const LEGACY_COMPACTION_MODE_METADATA_KEY = 'adkCompactionMode';
const LEGACY_RANGE_COMPACTION_MODE = 'range';

function isValidCompactedContent(value: unknown): value is Content {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  if (
    'role' in value &&
    value.role !== undefined &&
    typeof value.role !== 'string'
  ) {
    return false;
  }
  if ('parts' in value && value.parts !== undefined) {
    if (!Array.isArray(value.parts)) {
      return false;
    }
    for (const part of value.parts) {
      if (typeof part !== 'object' || part === null || Array.isArray(part)) {
        return false;
      }
    }
  }
  return true;
}

function isVisibleCompactionPart(part: Part): boolean {
  if (isLiveArtifactPart(part)) {
    return false;
  }
  if (
    part.functionCall ||
    part.functionResponse ||
    part.toolCall ||
    part.toolResponse
  ) {
    return true;
  }
  if (part.thought) {
    return false;
  }
  return Boolean(
    (typeof part.text === 'string' && part.text.length > 0) ||
    part.inlineData ||
    part.fileData ||
    part.executableCode ||
    part.codeExecutionResult,
  );
}

/**
 * Returns whether `content` is a valid `Content` payload with at least one
 * visible part that can be emitted to the model.
 *
 * @param content Compaction summary content to inspect.
 * @returns `true` when `content` contains at least one visible part.
 */
export function hasVisibleCompactedParts(
  content: Content | undefined,
): boolean {
  if (!isValidCompactedContent(content) || !content.parts) {
    return false;
  }
  return content.parts.some(isVisibleCompactionPart);
}

/**
 * Returns whether `value` is a valid {@link EventCompaction} payload with
 * numeric timestamp bounds and a valid `Content` `compactedContent`.
 *
 * @param value Value to inspect.
 * @returns `true` when `value` matches {@link EventCompaction}.
 */
export function isEventCompaction(value: unknown): value is EventCompaction {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'startTimestamp' in value &&
    typeof value.startTimestamp === 'number' &&
    'endTimestamp' in value &&
    typeof value.endTimestamp === 'number' &&
    'compactedContent' in value &&
    isValidCompactedContent(value.compactedContent)
  );
}

/**
 * Returns whether `event` represents a compacted summary, either via
 * `event.actions.compaction` or legacy `isCompacted: true`.
 *
 * @param event Event to inspect.
 * @returns `true` if `event` is a compaction event.
 */
export function isCompactionEvent(event: Event): boolean {
  return Boolean(event.actions?.compaction) || isCompactedEvent(event);
}

interface CompactionBounds {
  readonly startTime: number | undefined;
  readonly endTime: number | undefined;
  readonly isRange: boolean;
}

function getCompactionBounds(event: Event): CompactionBounds | undefined {
  const compaction = event.actions?.compaction;
  if (isEventCompaction(compaction)) {
    return {
      startTime: compaction.startTimestamp,
      endTime: compaction.endTimestamp,
      isRange: true,
    };
  }
  if (!isCompactedEvent(event)) {
    return undefined;
  }
  return {
    startTime:
      typeof event.startTime === 'number' ? event.startTime : undefined,
    endTime: typeof event.endTime === 'number' ? event.endTime : undefined,
    isRange:
      event.customMetadata?.[LEGACY_COMPACTION_MODE_METADATA_KEY] ===
      LEGACY_RANGE_COMPACTION_MODE,
  };
}

/**
 * Returns the start timestamp of a compaction event from `actions.compaction`
 * or a legacy {@link CompactedEvent}, or `undefined` when unavailable.
 *
 * @param event Event to inspect.
 * @returns Start timestamp in milliseconds, or `undefined`.
 */
export function getCompactionStartTimestamp(event: Event): number | undefined {
  return getCompactionBounds(event)?.startTime;
}

/**
 * Returns the end timestamp of a compaction event from `actions.compaction` or
 * a legacy {@link CompactedEvent}, or `undefined` when unavailable.
 *
 * @param event Event to inspect.
 * @returns End timestamp in milliseconds, or `undefined`.
 */
export function getCompactionEndTimestamp(event: Event): number | undefined {
  return getCompactionBounds(event)?.endTime;
}

/**
 * A non-subsumed compaction range produced by a compaction event.
 */
export interface CompactionRange {
  /** Original index of the compaction event in the input event array. */
  readonly index: number;
  /**
   * Effective start timestamp of the compacted range (`-Infinity` for legacy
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
 * Returns non-subsumed compaction ranges in their original event order.
 *
 * Events carrying `actions.compaction` (and legacy {@link CompactedEvent}s
 * marked with `customMetadata.adkCompactionMode === 'range'`) use
 * `[startTime, endTime]`; unmarked legacy {@link CompactedEvent} summaries use
 * `(-Infinity, endTime]` so they supersede earlier summaries and all raw events
 * through `endTime`. Any containing range supersedes ranges contained within
 * it, and identical ranges retain the latest event. Unscoped summaries only
 * subsume unscoped summaries, while summaries matching `currentIsolationScope`
 * subsume both scoped and unscoped summaries. Ranges with `NaN` bounds are
 * retained without superseding or being superseded by comparable ranges.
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
    const bounds = getCompactionBounds(event);
    if (bounds === undefined || bounds.endTime === undefined) {
      continue;
    }
    const startTime = bounds.isRange
      ? bounds.startTime
      : Number.NEGATIVE_INFINITY;
    if (startTime === undefined) {
      continue;
    }
    const endTime = bounds.endTime;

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
 * @deprecated Use {@link applyCompactionRanges} instead.
 * @param events The full history of events.
 * @param currentIsolationScope The scope of the caller. Events tagged with a
 *   different scope are withheld.
 * @returns The active events, starting with the latest compaction event if present.
 */
export function getActiveEvents(
  events: readonly Event[],
  currentIsolationScope?: string,
): Event[] {
  const visibleEvents = events.filter((event) =>
    isEventVisibleInIsolationScope(event, currentIsolationScope),
  );
  let latest: Event | undefined;
  let latestEndTime: number | undefined;
  for (let i = visibleEvents.length - 1; i >= 0; i--) {
    const endTime = getCompactionEndTimestamp(visibleEvents[i]);
    if (endTime !== undefined) {
      latest = visibleEvents[i];
      latestEndTime = endTime;
      break;
    }
  }
  if (!latest || latestEndTime === undefined) {
    return visibleEvents.filter((event) => !isCompactionEvent(event));
  }
  return [
    latest,
    ...visibleEvents.filter(
      (e) => !isCompactionEvent(e) && e.timestamp > latestEndTime,
    ),
  ];
}

/**
 * Filters the events to return active events after applying compaction ranges.
 *
 * Summaries carrying `actions.compaction` (or legacy
 * `customMetadata.adkCompactionMode === 'range'`) elide raw events within
 * `[startTime, endTime]`, while unmarked legacy {@link CompactedEvent}
 * summaries elide all covered history through `endTime`. Unscoped summaries
 * only elide unscoped raw events; summaries matching `currentIsolationScope`
 * elide both shared and same-scope events. Any compacted `functionCall` event
 * referenced by a surviving `functionResponse` (along with compacted parallel
 * sibling responses) is re-injected before that response so tool call/response
 * pairing stays valid.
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
    return visibleEvents.filter((event) => !isCompactionEvent(event));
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
    if (isCompactionEvent(event)) {
      if (retainedIndexes.has(index)) {
        const endTimestamp = getCompactionEndTimestamp(event);
        if (endTimestamp !== undefined) {
          positioned.push({position: endTimestamp, index, event});
        }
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
 * ensuring we don't split between a function call and its response or leave a
 * retained event hidden behind the compacted timestamp boundary.
 *
 * Three checks protect the split:
 * - Adjacent pairs: while the event before the split contains a function call
 *   and the event at the split contains a function response, move the split
 *   earlier.
 * - Non-adjacent pairs: extend the retained tail back to the nearest preceding
 *   call for every retained response ID, following any dependencies that
 *   extension exposes. This matches the content builder, which pairs calls and
 *   responses by ID alone after filtering by scope and branch, so a call on a
 *   sub-agent branch answered by an unbranched user response is still kept.
 * - Timestamp boundary: because `applyCompactionRanges` hides raw events with
 *   `startTime <= timestamp <= endTime`, move the split earlier while any event
 *   before the split has a finite timestamp greater than or equal to the
 *   earliest finite timestamp in the retained suffix.
 *
 * The checks repeat until a pass makes no further adjustment so moving the
 * split for a timestamp tie cannot orphan a newly exposed function response.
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
  if (Number.isNaN(eventRetentionSize)) {
    return 0;
  }

  let retainStartIndex = Math.max(
    0,
    Math.floor(rawEvents.length - eventRetentionSize),
  );
  if (retainStartIndex === 0) {
    return 0;
  }
  if (retainStartIndex >= rawEvents.length) {
    return rawEvents.length;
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

  // Track the maximum finite timestamp in every compacted prefix so a backwards
  // clock step earlier in the prefix cannot overlap the retained suffix even
  // when a summarizer derives endTime from the maximum timestamp.
  const prefixMaxTimestamp: number[] = new Array(rawEvents.length);
  let runningMaxTimestamp = -Infinity;
  for (let i = 0; i < rawEvents.length; i++) {
    const ts = rawEvents[i].timestamp;
    if (Number.isFinite(ts) && ts > runningMaxTimestamp) {
      runningMaxTimestamp = ts;
    }
    prefixMaxTimestamp[i] = runningMaxTimestamp;
  }

  let minRetainedTimestamp = Infinity;
  let minTrackedFrom = rawEvents.length;
  let depsScannedFrom = rawEvents.length;

  const updateMinRetainedTimestamp = (fromIndex: number) => {
    for (let i = fromIndex; i < minTrackedFrom; i++) {
      const ts = rawEvents[i].timestamp;
      if (Number.isFinite(ts) && ts < minRetainedTimestamp) {
        minRetainedTimestamp = ts;
      }
    }
    if (fromIndex < minTrackedFrom) {
      minTrackedFrom = fromIndex;
    }
  };

  while (retainStartIndex > 0) {
    const startOfPass = retainStartIndex;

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

    if (retainStartIndex === 0) {
      break;
    }

    // Extending the retained tail may expose more responses whose calls also
    // need to be retained, including when the original split was a state event.
    // The loop bound shrinks as `retainStartIndex` moves backwards; that is
    // intentional, and is what follows chained dependencies exposed by the
    // extension (a newly retained call may itself answer an earlier response).
    for (let index = depsScannedFrom - 1; index >= retainStartIndex; index--) {
      retainStartIndex = Math.min(retainStartIndex, callDependencies[index]);
    }
    depsScannedFrom = Math.min(depsScannedFrom, retainStartIndex);

    // Keep every compacted event's timestamp strictly earlier than every
    // retained event's timestamp so `applyCompactionRanges` does not hide
    // retained events that share the same millisecond (or fall behind a clock
    // step) with the compacted prefix.
    updateMinRetainedTimestamp(retainStartIndex);
    while (
      retainStartIndex > 0 &&
      prefixMaxTimestamp[retainStartIndex - 1] >= minRetainedTimestamp
    ) {
      retainStartIndex--;
      const ts = rawEvents[retainStartIndex].timestamp;
      if (Number.isFinite(ts) && ts < minRetainedTimestamp) {
        minRetainedTimestamp = ts;
      }
      minTrackedFrom = retainStartIndex;
    }

    if (retainStartIndex === startOfPass) {
      break;
    }
  }

  return retainStartIndex;
}
