/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Content} from '@google/genai';

import {
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
} from '../agents/framework_function_calls.js';
import {isLlmAgent} from '../agents/llm_agent.js';
import {filterRewoundEvents} from '../agents/processors/content_processor_utils.js';
import {
  getCompactionRanges,
  hasVisibleCompactedParts,
  isCompactionEvent,
  isEventCompaction,
} from '../context/compaction_utils.js';
import {type CompactedEvent} from '../events/compacted_event.js';
import {
  type Event,
  getFunctionCalls,
  getFunctionResponses,
} from '../events/event.js';
import {createEventActions} from '../events/event_actions.js';
import type {Session} from '../sessions/session.js';
import {Aclosing} from '../utils/context_utils.js';
import {formatError, isInvocationCancellation} from '../utils/error_utils.js';
import {logger} from '../utils/logger.js';
import type {RunnableRoot} from '../workflow/run_node_as_invocation.js';
import type {App} from './app.js';
import {
  createEventsCompactionConfig,
  type EventsCompactionConfig,
} from './events_compaction_config.js';
import {LlmEventSummarizer} from './llm_event_summarizer.js';

const CLIENT_FUNCTION_CALL_NAMES: ReadonlySet<string> = new Set([
  REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
]);

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

/** Parameters for {@link runCompactionForSlidingWindowConfig}. */
export interface RunCompactionForSlidingWindowConfigParams {
  /** Sliding-window compaction configuration; omitted disables compaction. */
  readonly config?: EventsCompactionConfig;
  /** Session whose events are inspected for compaction. */
  readonly session: Session;
  /** Root agent or workflow used to construct a default summarizer. */
  readonly agent: RunnableRoot;
  /** Optional signal to cancel compaction and summarization. */
  readonly abortSignal?: AbortSignal;
}

/** Parameters for {@link runCompactionForSlidingWindow}. */
export interface RunCompactionForSlidingWindowParams {
  /** Application providing `eventsCompactionConfig` and `rootAgent`. */
  readonly app: App;
  /** Session whose events are inspected for compaction. */
  readonly session: Session;
  /** Optional signal to cancel compaction and summarization. */
  readonly abortSignal?: AbortSignal;
}

function getEventFunctionCallIds(event: Event): Set<string> {
  const ids = new Set<string>();
  for (const functionCall of getFunctionCalls(event)) {
    if (functionCall.id) {
      ids.add(functionCall.id);
    }
  }
  return ids;
}

function getEventFunctionResponseIds(event: Event): Set<string> {
  const ids = new Set<string>();
  for (const functionResponse of getFunctionResponses(event)) {
    if (functionResponse.id) {
      ids.add(functionResponse.id);
    }
  }
  return ids;
}

function getEventResolvedResponseIds(event: Event): Set<string> {
  const pendingInEvent = new Set<string>();
  if (event.actions) {
    for (const id of Object.keys(
      event.actions.requestedToolConfirmations ?? {},
    )) {
      pendingInEvent.add(id);
    }
    for (const id of Object.keys(event.actions.requestedAuthConfigs ?? {})) {
      pendingInEvent.add(id);
    }
  }

  const resolved = new Set<string>();
  for (const id of getEventFunctionResponseIds(event)) {
    if (!pendingInEvent.has(id)) {
      resolved.add(id);
    }
  }
  return resolved;
}

function getProvablyDeadCallIds(
  events: readonly Event[],
  allEvents: readonly Event[],
  newestInvocationId?: string,
): Set<string> {
  const protectedIds = new Set<string>();
  const answeredIds = new Set<string>();

  for (const event of allEvents) {
    const isNewestOrUnscoped =
      !event.invocationId || event.invocationId === newestInvocationId;

    if (event.longRunningToolIds?.length) {
      if (isNewestOrUnscoped) {
        for (const id of event.longRunningToolIds) {
          protectedIds.add(id);
        }
      } else {
        const syntheticHitlIds = new Set<string>();
        for (const fc of getFunctionCalls(event)) {
          if (fc.id && fc.name && CLIENT_FUNCTION_CALL_NAMES.has(fc.name)) {
            syntheticHitlIds.add(fc.id);
          }
        }
        for (const id of event.longRunningToolIds) {
          if (!syntheticHitlIds.has(id)) {
            protectedIds.add(id);
          }
        }
      }
    }

    if (isNewestOrUnscoped && event.actions) {
      for (const id of Object.keys(
        event.actions.requestedToolConfirmations ?? {},
      )) {
        protectedIds.add(id);
      }
      for (const id of Object.keys(event.actions.requestedAuthConfigs ?? {})) {
        protectedIds.add(id);
      }
    }

    for (const id of getEventResolvedResponseIds(event)) {
      answeredIds.add(id);
    }
  }

  const deadIds = new Set<string>();
  for (const event of events) {
    if (newestInvocationId && event.invocationId === newestInvocationId) {
      continue;
    }
    for (const callId of getEventFunctionCallIds(event)) {
      if (!protectedIds.has(callId) && !answeredIds.has(callId)) {
        deadIds.add(callId);
      }
    }
  }
  return deadIds;
}

function measureSelfContainedPrefix(
  events: readonly Event[],
  deadIds: ReadonlySet<string>,
): number {
  const openIds = new Set<string>();
  let safeLength = 0;

  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    for (const id of getEventFunctionResponseIds(event)) {
      openIds.delete(id);
    }
    for (const id of getEventFunctionCallIds(event)) {
      if (!deadIds.has(id)) {
        openIds.add(id);
      }
    }
    if (event.actions) {
      for (const id of Object.keys(
        event.actions.requestedToolConfirmations ?? {},
      )) {
        if (!deadIds.has(id)) {
          openIds.add(id);
        }
      }
      for (const id of Object.keys(event.actions.requestedAuthConfigs ?? {})) {
        if (!deadIds.has(id)) {
          openIds.add(id);
        }
      }
    }
    if (openIds.size === 0) {
      safeLength = index + 1;
    }
  }

  return safeLength;
}

/** Options for {@link longestSelfContainedPrefix}. */
export interface LongestSelfContainedPrefixOptions {
  /** Full session history used to detect provably dead calls. */
  readonly allEvents?: readonly Event[];
  /**
   * Optional timestamp floor (`lastCompactedEndTimestamp`). When provided, an
   * invocation-boundary early return only applies if the strict prefix already
   * includes at least one event strictly after this timestamp; otherwise the
   * dead-call recovery pass still runs so an orphaned call after an overlap
   * window cannot permanently stall compaction.
   */
  readonly afterTimestamp?: number;
}

/**
 * Returns the longest prefix of `events` that leaves no open function calls,
 * tool confirmations, or auth requests unanswered.
 *
 * When `options.allEvents` is supplied and the strict pass either stops
 * mid-invocation or makes no progress past `options.afterTimestamp`, a second
 * pass ignores provably dead calls from older invocations that are neither
 * answered anywhere in `allEvents` nor protected long-running calls,
 * preventing an orphaned call from blocking all future compactions.
 *
 * @param events Candidate compaction window.
 * @param options Optional full session history and progress timestamp floor.
 * @returns Longest safe prefix of `events` to summarize.
 */
export function longestSelfContainedPrefix(
  events: readonly Event[],
  options?: LongestSelfContainedPrefixOptions,
): Event[] {
  const safeLength = measureSelfContainedPrefix(events, EMPTY_STRING_SET);
  if (safeLength === events.length) {
    return [...events];
  }
  const allEvents = options?.allEvents;
  if (allEvents === undefined) {
    return events.slice(0, safeLength);
  }

  const afterTimestamp = options?.afterTimestamp;
  const strictPrefixHasProgress =
    afterTimestamp === undefined ||
    events
      .slice(0, safeLength)
      .some((event) => event.timestamp > afterTimestamp);

  if (
    safeLength > 0 &&
    strictPrefixHasProgress &&
    events[safeLength - 1].invocationId !== events[safeLength].invocationId
  ) {
    return events.slice(0, safeLength);
  }

  let newestInvocationId: string | undefined;
  for (let index = allEvents.length - 1; index >= 0; index--) {
    const event = allEvents[index];
    if (event.invocationId && !isCompactionEvent(event)) {
      newestInvocationId = event.invocationId;
      break;
    }
  }

  const deadIds = getProvablyDeadCallIds(events, allEvents, newestInvocationId);
  if (deadIds.size === 0) {
    return events.slice(0, safeLength);
  }

  return events.slice(
    0,
    Math.max(safeLength, measureSelfContainedPrefix(events, deadIds)),
  );
}

function normalizeCompactedEvent(
  event: CompactedEvent,
  eventsToCompact: readonly Event[],
): CompactedEvent | undefined {
  if (isEventCompaction(event.actions?.compaction)) {
    return hasVisibleCompactedParts(event.actions.compaction.compactedContent)
      ? event
      : undefined;
  }
  const startTimestamp =
    typeof event.startTime === 'number'
      ? event.startTime
      : eventsToCompact[0]?.timestamp;
  const endTimestamp =
    typeof event.endTime === 'number'
      ? event.endTime
      : eventsToCompact[eventsToCompact.length - 1]?.timestamp;
  if (typeof startTimestamp !== 'number' || typeof endTimestamp !== 'number') {
    return undefined;
  }
  const {content, ...rest} = event;
  let compactedContent: Content;
  if (hasVisibleCompactedParts(content)) {
    compactedContent = {...content, role: 'model'};
  } else if (
    typeof event.compactedContent === 'string' &&
    event.compactedContent.length > 0
  ) {
    compactedContent = {
      role: 'model',
      parts: [{text: event.compactedContent}],
    };
  } else {
    return undefined;
  }
  return {
    ...rest,
    startTime: startTimestamp,
    endTime: endTimestamp,
    actions: createEventActions({
      ...(event.actions ?? {}),
      compaction: {
        startTimestamp,
        endTimestamp,
        compactedContent,
      },
    }),
  };
}

/**
 * Runs sliding-window event compaction for the provided compaction config and
 * yields the resulting {@link CompactedEvent} if compaction was triggered.
 *
 * The caller is responsible for appending any yielded event to the session
 * service so persistence stays synchronized with the runner lifecycle.
 *
 * @param params Compaction configuration, session, root agent, and abort
 *   signal.
 * @yields The synthesized {@link CompactedEvent} when compaction succeeds.
 */
export async function* runCompactionForSlidingWindowConfig({
  config,
  session,
  agent,
  abortSignal,
}: RunCompactionForSlidingWindowConfigParams): AsyncGenerator<
  CompactedEvent,
  void,
  void
> {
  if (abortSignal?.aborted || config === undefined) {
    return;
  }

  const normalizedConfig = createEventsCompactionConfig(config);
  const events = filterRewoundEvents(session.events).filter(
    (event) => event.isolationScope === undefined,
  );
  if (events.length === 0) {
    return;
  }

  const compactionRanges = getCompactionRanges(events);
  let lastCompactedEndTimestamp: number | undefined;
  for (const range of compactionRanges) {
    if (
      range.startTime <= range.endTime &&
      (lastCompactedEndTimestamp === undefined ||
        range.endTime > lastCompactedEndTimestamp)
    ) {
      lastCompactedEndTimestamp = range.endTime;
    }
  }

  const invocationLatestTimestamps = new Map<string, number>();
  for (const event of events) {
    if (event.invocationId && !isCompactionEvent(event)) {
      const existing = invocationLatestTimestamps.get(event.invocationId);
      invocationLatestTimestamps.set(
        event.invocationId,
        existing === undefined
          ? event.timestamp
          : Math.max(existing, event.timestamp),
      );
    }
  }

  const uniqueInvocationIds = [...invocationLatestTimestamps.keys()];
  const newInvocationIds = uniqueInvocationIds.filter((invocationId) => {
    const latestTimestamp = invocationLatestTimestamps.get(invocationId);
    if (latestTimestamp === undefined) {
      return false;
    }
    return (
      lastCompactedEndTimestamp === undefined ||
      latestTimestamp > lastCompactedEndTimestamp
    );
  });

  if (newInvocationIds.length < normalizedConfig.compactionInterval) {
    return;
  }

  const endInvId = newInvocationIds[newInvocationIds.length - 1];
  const firstNewInvId = newInvocationIds[0];
  const firstNewInvIdx = uniqueInvocationIds.indexOf(firstNewInvId);
  const startIdx = Math.max(0, firstNewInvIdx - normalizedConfig.overlapSize);
  const startInvId = uniqueInvocationIds[startIdx];

  let lastEventIdx = -1;
  for (let index = events.length - 1; index >= 0; index--) {
    if (
      !isCompactionEvent(events[index]) &&
      events[index].invocationId === endInvId
    ) {
      lastEventIdx = index;
      break;
    }
  }

  let firstEventStartInvIdx = -1;
  if (lastEventIdx !== -1) {
    for (let index = 0; index <= lastEventIdx; index++) {
      if (
        !isCompactionEvent(events[index]) &&
        events[index].invocationId === startInvId
      ) {
        firstEventStartInvIdx = index;
        break;
      }
    }
  }

  if (firstEventStartInvIdx === -1 || lastEventIdx === -1) {
    return;
  }

  const candidateEvents = events
    .slice(firstEventStartInvIdx, lastEventIdx + 1)
    .filter((event) => !isCompactionEvent(event));
  const eventsToCompact = longestSelfContainedPrefix(candidateEvents, {
    allEvents: events,
    afterTimestamp: lastCompactedEndTimestamp,
  });
  if (
    eventsToCompact.length === 0 ||
    (lastCompactedEndTimestamp !== undefined &&
      !eventsToCompact.some(
        (event) => event.timestamp > lastCompactedEndTimestamp,
      ))
  ) {
    return;
  }

  let summarizer = normalizedConfig.summarizer;
  if (summarizer === undefined) {
    if (!isLlmAgent(agent)) {
      throw new Error(
        'No LlmAgent model available for event compaction summarizer.',
      );
    }
    summarizer = new LlmEventSummarizer({llm: agent.canonicalModel});
  }

  let compactedEvent: CompactedEvent | undefined;
  try {
    compactedEvent = await summarizer.maybeSummarizeEvents(
      eventsToCompact,
      abortSignal,
    );
  } catch (error: unknown) {
    if (isInvocationCancellation(error, abortSignal)) {
      throw error;
    }
    logger.warn(
      'Event compaction failed; continuing with uncompacted history:',
      formatError(error),
    );
    return;
  }

  logger.debug('Event compactor finished.');
  if (compactedEvent !== undefined && !abortSignal?.aborted) {
    const normalized = normalizeCompactedEvent(compactedEvent, eventsToCompact);
    if (normalized !== undefined) {
      yield normalized;
    }
  }
}

/**
 * Runs sliding-window event compaction using an {@link App}'s
 * `eventsCompactionConfig` and `rootAgent`.
 *
 * @param params Application, session, and optional abort signal.
 * @yields The synthesized {@link CompactedEvent} when compaction succeeds.
 */
export async function* runCompactionForSlidingWindow({
  app,
  session,
  abortSignal,
}: RunCompactionForSlidingWindowParams): AsyncGenerator<
  CompactedEvent,
  void,
  void
> {
  for await (const compactedEvent of new Aclosing(
    runCompactionForSlidingWindowConfig({
      config: app.eventsCompactionConfig,
      session,
      agent: app.rootAgent,
      abortSignal,
    }),
  )) {
    yield compactedEvent;
  }
}
