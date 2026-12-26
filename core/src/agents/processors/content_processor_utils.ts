/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {Content, createUserContent, Part} from '@google/genai';
import {cloneDeep} from 'lodash-es';

import {isCompactedEvent} from '../../events/compacted_event.js';
import {
  AF_FUNCTION_CALL_ID_PREFIX,
  createEvent,
  Event,
  getFunctionCalls,
  getFunctionResponses,
} from '../../events/event.js';
import {isSegmentPrefix} from '../../utils/branch_trie.js';
import {isLiveArtifactPart} from '../../utils/content_utils.js';
import {logger} from '../../utils/logger.js';

import {
  hasVisibleCompactedParts,
  isCompactionEvent,
  isEventCompaction,
  isEventVisibleInIsolationScope,
} from '../../context/compaction_utils.js';
import {
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
} from '../framework_function_calls.js';

/** Returned by {@link safeStringify} when a value defeats every conversion. */
const UNSTRINGIFIABLE_VALUE = '<unstringifiable value>';

/**
 * Removes the client-generated function call IDs from a given content object.
 *
 * When sending content back to the server, these IDs are
 * specific to the client-side and should not be included in requests to the
 * model.
 */
export function removeClientFunctionCallId(content: Content): void {
  for (const part of content?.parts ?? []) {
    if (part.functionCall?.id?.startsWith(AF_FUNCTION_CALL_ID_PREFIX)) {
      part.functionCall.id = undefined;
    }
    if (part.functionResponse?.id?.startsWith(AF_FUNCTION_CALL_ID_PREFIX)) {
      part.functionResponse.id = undefined;
    }
  }
}

/**
 * Returns `events` with rewind marker events and rewound invocations removed.
 *
 * Iterates backward: when an event carries `actions.rewindBeforeInvocationId`,
 * that marker and every event back to the earliest event of that target
 * invocation (inclusive) are omitted.
 */
export function filterRewoundEvents(events: readonly Event[]): Event[] {
  if (
    !events.some((event) => Boolean(event.actions?.rewindBeforeInvocationId))
  ) {
    return [...events];
  }

  const firstIndexByInvocationId = new Map<string, number>();
  for (let idx = 0; idx < events.length; idx++) {
    const invocationId = events[idx].invocationId;
    if (invocationId && !firstIndexByInvocationId.has(invocationId)) {
      firstIndexByInvocationId.set(invocationId, idx);
    }
  }

  const kept: Event[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    const rewindTargetId = event.actions?.rewindBeforeInvocationId;
    if (rewindTargetId) {
      const rewindIdx = firstIndexByInvocationId.get(rewindTargetId);
      if (rewindIdx !== undefined && rewindIdx < i) {
        i = rewindIdx;
      }
    } else {
      kept.push(event);
    }
  }

  kept.reverse();
  return kept;
}

function buildContents(
  events: readonly Event[],
  agentName: string,
  currentBranch?: string,
  currentIsolationScope?: string,
  preserveFunctionCallIds = false,
): Content[] {
  const includedEvents = events.filter((event) =>
    isEventInContents(event, currentBranch, currentIsolationScope),
  );

  const filteredEvents: Event[] = [];

  for (const includedEvent of mergeTranscriptionEvents(includedEvents)) {
    if (isCompactionEvent(includedEvent)) {
      const converted = convertCompactedEvent(includedEvent, agentName);
      if (converted) {
        filteredEvents.push(converted);
      }
      continue;
    }

    const event = withoutLiveArtifactParts(includedEvent);
    if (isEventFromAnotherAgent(agentName, event)) {
      const converted = convertForeignEvent(event);
      if (converted) {
        filteredEvents.push(converted);
      }
    } else {
      filteredEvents.push(event);
    }
  }

  let resultEvents = rearrangeEventsForLatestFunctionResponse(filteredEvents);
  resultEvents =
    rearrangeEventsForAsyncFunctionResponsesInHistory(resultEvents);
  const contents = [];
  for (const event of resultEvents) {
    if (!event.content) {
      continue;
    }
    const content = cloneDeep(event.content);
    if (!preserveFunctionCallIds) {
      removeClientFunctionCallId(content);
    }
    contents.push(content);
  }
  return contents;
}

/**
 * Get the contents for the LLM request.
 *
 * @param events A list of all session events.
 * @param agentName The name of the agent.
 * @param currentBranch The current branch of the agent.
 * @param currentIsolationScope The isolation scope of the current node, if any.
 * @param preserveFunctionCallIds Whether to preserve client-generated
 *     `adk-*` function call and response IDs instead of stripping them.
 *
 * @returns A list of processed contents.
 */
export function getContents(
  events: Event[],
  agentName: string,
  currentBranch?: string,
  currentIsolationScope?: string,
  preserveFunctionCallIds = false,
): Content[] {
  return buildContents(
    filterRewoundEvents(events),
    agentName,
    currentBranch,
    currentIsolationScope,
    preserveFunctionCallIds,
  );
}

function isEventBelongsToBranch(event: Event, currentBranch?: string): boolean {
  return (
    !currentBranch ||
    !event.branch ||
    isSegmentPrefix(currentBranch, event.branch)
  );
}

function isRenderableCompactionEvent(event: Event): boolean {
  const compaction = event.actions?.compaction;
  if (isEventCompaction(compaction)) {
    return hasVisibleCompactedParts(compaction.compactedContent);
  }
  return isCompactedEvent(event);
}

/**
 * Whether {@link getContents} builds a content from the event: the event is
 * visible in the isolation scope, and it is a renderable compaction summary on
 * a visible branch or passes {@link shouldIncludeEventInContext}.
 */
function isEventInContents(
  event: Event,
  currentBranch?: string,
  currentIsolationScope?: string,
): boolean {
  return (
    isEventVisibleInIsolationScope(event, currentIsolationScope) &&
    (isCompactionEvent(event)
      ? isRenderableCompactionEvent(event) &&
        isEventBelongsToBranch(event, currentBranch)
      : shouldIncludeEventInContext(
          event,
          currentBranch,
          currentIsolationScope,
        ))
  );
}

/**
 * Whether the event is a transcription of live audio: it has no content, and
 * the text of what the user or the model said.
 */
function isTranscriptionEvent(event: Event): boolean {
  return (
    !event.content &&
    !!(event.inputTranscription?.text || event.outputTranscription?.text)
  );
}

/**
 * Returns the event without the parts that reference an artifact which a live
 * session saved for its own record. A model cannot resolve these references.
 * The same event is returned when it has no such part.
 */
function withoutLiveArtifactParts(event: Event): Event {
  if (!event.content?.parts?.some(isLiveArtifactPart)) {
    return event;
  }
  return createEvent({
    ...event,
    content: {
      ...event.content,
      parts: event.content.parts.filter((part) => !isLiveArtifactPart(part)),
    },
  });
}

/** Whether the event is a transcription of what the user said. */
function isInputTranscriptionEvent(event: Event): boolean {
  return isTranscriptionEvent(event) && !!event.inputTranscription?.text;
}

/**
 * Whether two transcription events are parts of one utterance: both are input
 * transcriptions, or both are output transcriptions with the same author.
 * What two agents said in sequence is two utterances.
 */
function isSameUtterance(event: Event, other: Event): boolean {
  if (!isTranscriptionEvent(event) || !isTranscriptionEvent(other)) {
    return false;
  }
  const isInput = isInputTranscriptionEvent(event);
  return (
    isInputTranscriptionEvent(other) === isInput &&
    (isInput || other.author === event.author)
  );
}

/**
 * Replaces each run of consecutive transcription events of one utterance (see
 * {@link isSameUtterance}) with one event. The content of that event is the
 * joined text, with the role `user` for an input transcription and `model`
 * for an output transcription.
 *
 * A live session stores what was said as transcription events without
 * content, and can store one utterance as several events.
 */
function mergeTranscriptionEvents(events: Event[]): Event[] {
  const mergedEvents: Event[] = [];
  let text = '';
  events.forEach((event, index) => {
    if (!isTranscriptionEvent(event)) {
      mergedEvents.push(event);
      return;
    }
    const isInput = isInputTranscriptionEvent(event);
    const nextEvent = events.at(index + 1);
    text +=
      (isInput
        ? event.inputTranscription?.text
        : event.outputTranscription?.text) ?? '';
    if (nextEvent && isSameUtterance(event, nextEvent)) {
      return;
    }
    mergedEvents.push(
      createEvent({
        ...event,
        inputTranscription: undefined,
        outputTranscription: undefined,
        content: {role: isInput ? 'user' : 'model', parts: [{text}]},
      }),
    );
    text = '';
  });
  return mergedEvents;
}

/**
 * Whether a part carries no visible context for the model.
 *
 * `functionCall`, `functionResponse`, server-side `toolCall`/`toolResponse`,
 * and `thoughtSignature` parts stay visible so tool pairings, server tool
 * records, and opaque reasoning signatures survive history rebuilds. Standalone
 * `thought` parts and parts with neither text nor non-text payloads are
 * invisible.
 */
function isInvisibleContextPart(part: Part): boolean {
  if (
    part.functionCall ||
    part.functionResponse ||
    part.thoughtSignature ||
    part.toolCall ||
    part.toolResponse
  ) {
    return false;
  }
  if (part.thought) {
    return true;
  }
  return !part.text && !hasNonTextPayload(part);
}

/**
 * Whether an event may appear in an LLM request at all: it carries content or
 * a transcription, belongs to the current branch and isolation scope, and is
 * not an internal auth/confirmation event or a reference to audio that a live
 * session saved.
 *
 * Shared by {@link getContents} and {@link getCurrentTurnContents} so the scan
 * for where a turn starts cannot settle on an event the build then drops —
 * which yields empty contents.
 */
function shouldIncludeEventInContext(
  event: Event,
  currentBranch?: string,
  currentIsolationScope?: string,
): boolean {
  if (
    !isTranscriptionEvent(event) &&
    (!event.content?.role ||
      !event.content.parts?.length ||
      event.content.parts.every(
        (part) => isLiveArtifactPart(part) || isInvisibleContextPart(part),
      ))
  ) {
    return false;
  }
  if (!isEventBelongsToBranch(event, currentBranch)) {
    return false;
  }
  if (!isEventVisibleInIsolationScope(event, currentIsolationScope)) {
    return false;
  }
  return (
    !isAuthEvent(event) &&
    !isToolConfirmationEvent(event) &&
    !isRequestInputEvent(event)
  );
}

/**
 * Whether the event is a workflow human-input interrupt or its reply.
 *
 * Like the auth and tool-confirmation interrupts alongside it, this exchange is
 * between the framework and the client, not something the model asked for. An
 * agent that never issued the call must not be shown its reply: the reply would
 * arrive as a function response with no matching call in view, which the
 * rearrange step rejects outright.
 */
function isRequestInputEvent(event: Event): boolean {
  if (!event.content?.parts) {
    return false;
  }
  for (const part of event.content.parts) {
    if (
      part.functionCall?.name === REQUEST_INPUT_FUNCTION_CALL_NAME ||
      part.functionResponse?.name === REQUEST_INPUT_FUNCTION_CALL_NAME
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Get contents for the current turn only (no conversation history).
 *
 * When include_contents='none', we want to include:
 * - The current user input
 * - Tool calls and responses from the current turn
 * But exclude conversation history from previous turns.
 *
 * In multi-agent scenarios, the "current turn" for an agent starts from an
 * actual user or from another agent.
 *
 * @param events A list of all session events.
 * @param agentName The name of the agent.
 * @param currentBranch The current branch of the agent.
 *
 * @returns A list of contents for the current turn only, preserving context
 *     needed for proper tool execution while excluding conversation history.
 */
export function getCurrentTurnContents(
  events: Event[],
  agentName: string,
  currentBranch?: string,
  currentIsolationScope?: string,
  preserveFunctionCallIds = false,
): Content[] {
  const activeEvents = filterRewoundEvents(events);

  // Find the latest event that starts the current turn and process from there.
  for (let i = activeEvents.length - 1; i >= 0; i--) {
    const event = activeEvents[i];
    if (
      isCompactionEvent(event) ||
      !shouldIncludeEventInContext(event, currentBranch, currentIsolationScope)
    ) {
      continue;
    }
    if (
      event.author === 'user' ||
      (isEventFromAnotherAgent(agentName, event) &&
        (isTranscriptionEvent(event) ||
          withoutLiveArtifactParts(event).content?.parts?.some(
            isVisibleForeignPart,
          )))
    ) {
      return buildContents(
        activeEvents.slice(
          turnStart(
            activeEvents,
            spokenTurnStart(
              activeEvents,
              i,
              currentBranch,
              currentIsolationScope,
            ),
          ),
        ),
        agentName,
        currentBranch,
        currentIsolationScope,
        preserveFunctionCallIds,
      );
    }
  }

  return [];
}

/**
 * Moves the start of a turn back to the first event of a spoken turn.
 *
 * A live session can store one utterance, of the user or of another agent, as
 * several transcription events, which {@link getContents} joins into one
 * content. The join runs after the events that a request leaves out are
 * removed, so the walk steps over those events and stops at the first event
 * that a request keeps and that is not a part of the same utterance.
 */
function spokenTurnStart(
  events: readonly Event[],
  anchor: number,
  currentBranch?: string,
  currentIsolationScope?: string,
): number {
  const anchorEvent = events[anchor];
  if (!isTranscriptionEvent(anchorEvent)) {
    return anchor;
  }
  let start = anchor;
  for (let i = anchor - 1; i >= 0; i--) {
    const event = events[i];
    if (!isEventInContents(event, currentBranch, currentIsolationScope)) {
      continue;
    }
    if (!isSameUtterance(anchorEvent, event)) {
      break;
    }
    start = i;
  }
  return start;
}

/**
 * Widens the turn window back over a function call the turn answers.
 *
 * A tool that paused for confirmation is called in one turn and answered in the
 * next, so the response falls inside the turn while the call that earned it
 * sits before it. Left split, the model is shown a result for a call it cannot
 * see — it re-issues the call, and the confirmation never resolves.
 */
function turnStart(events: readonly Event[], anchor: number): number {
  const answered = new Set<string>();
  for (const event of events.slice(anchor)) {
    for (const part of event.content?.parts ?? []) {
      if (part.functionResponse?.id) {
        answered.add(part.functionResponse.id);
      }
    }
  }
  if (answered.size === 0) {
    return anchor;
  }
  let start = anchor;
  for (let i = anchor - 1; i >= 0; i--) {
    const answersACall = (events[i].content?.parts ?? []).some((p) =>
      p.functionCall?.id ? answered.has(p.functionCall.id) : false,
    );
    if (answersACall) {
      start = i;
    }
  }
  return start;
}

/**
 * Whether an event belongs to a different isolation scope than the one asking
 * for it, and so must be withheld.
 *
 * A tagged event is visible only within its own scope; an untagged event is
 * shared history and visible everywhere. So an isolated node sees the ambient
 * conversation plus its own turns, while its peers never see those turns.
 */
/**
 * Whether the event is an auth event.
 *
 * An auth event is an event that contains a function call or response
 * related to requesting end-user credentials (EUC). These events are
 * skipped when constructing the content for the LLM request.
 */
function isAuthEvent(event: Event): boolean {
  if (!event.content?.parts) {
    return false;
  }
  for (const part of event.content.parts) {
    if (
      part.functionCall?.name === REQUEST_CREDENTIAL_FUNCTION_CALL_NAME ||
      part.functionResponse?.name === REQUEST_CREDENTIAL_FUNCTION_CALL_NAME
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether the event is a tool confirmation event.
 *
 * A tool confirmation event is an event that contains a function call or
 * response related to requesting confirmation for a tool call. These events
 * are skipped when constructing the content for the LLM request.
 */
function isToolConfirmationEvent(event: Event): boolean {
  if (!event.content?.parts) {
    return false;
  }
  for (const part of event.content.parts) {
    if (
      part.functionCall?.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME ||
      part.functionResponse?.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether the event is from another agent.
 */
function isEventFromAnotherAgent(agentName: string, event: Event): boolean {
  return !!agentName && event.author !== agentName && event.author !== 'user';
}

/**
 * Returns a copy of the part without its `text`, `thought` and
 * `thoughtSignature` fields.
 */
function withoutTextAndThought(part: Part): Part {
  const {
    text: _text,
    thought: _thought,
    thoughtSignature: _thoughtSignature,
    ...rest
  } = part;
  return rest;
}

/**
 * Whether the part has a non-nullish field other than `text`, `thought` and
 * `thoughtSignature`, such as `inlineData` or `fileData`.
 */
function hasNonTextPayload(part: Part): boolean {
  return Object.values(withoutTextAndThought(part)).some((v) => v != null);
}

/**
 * Whether a part from another agent's event produces visible context.
 *
 * Parts with a `functionCall` or `functionResponse` are always visible, because
 * they are summarized as plain text without thought metadata. Other thought
 * parts are invisible. Parts with no text and no other payload, such as
 * signature-only `{thoughtSignature}` parts, empty-text signature parts and
 * empty `{}` parts, are also invisible.
 */
function isVisibleForeignPart(part: Part): boolean {
  if (part.functionCall || part.functionResponse) {
    return true;
  }
  if (part.thought) {
    return false;
  }
  if (part.text) {
    return true;
  }
  return hasNonTextPayload(part);
}

/**
 * Formats an event authored by another agent to a user-content event.
 *
 * This is to provide another agent's output as context to the current agent,
 * so that current agent can continue to respond, such as summarizing previous
 * agent's reply, etc.
 *
 * @param event The event to convert.
 *
 * @returns The converted event, or `undefined` if no parts remain after
 *     excluding invisible parts.
 */
function convertForeignEvent(event: Event): Event | undefined {
  if (!event.content?.parts?.length) {
    return event;
  }

  const content: Content = {
    role: 'user',
    parts: [
      {
        text: 'For context:',
      },
    ],
  };

  for (const part of event.content.parts) {
    // Exclude thoughts and empty-text signature parts from the context, except
    // function calls and responses which are summarized as plain text without
    // thought metadata.
    // TODO - b/425992518: filtring should be configurable.
    if (!isVisibleForeignPart(part)) {
      continue;
    }
    if (part.functionCall) {
      if (!part.thought && part.text) {
        content.parts?.push({
          text: `[${event.author}] said: ${part.text}`,
        });
      }
      content.parts?.push({
        text: `[${event.author}] called tool \`${part.functionCall.name}\` with parameters: ${safeStringify(
          part.functionCall.args,
        )}`,
      });
    } else if (part.functionResponse) {
      if (!part.thought && part.text) {
        content.parts?.push({
          text: `[${event.author}] said: ${part.text}`,
        });
      }
      content.parts?.push({
        text: `[${event.author}] tool \`${part.functionResponse.name}\` returned result: ${safeStringify(
          part.functionResponse.response,
        )}`,
      });
    } else if (!part.thought && part.text) {
      content.parts?.push({
        text: `[${event.author}] said: ${part.text}`,
      });
    } else if (hasNonTextPayload(part)) {
      content.parts?.push(cloneDeep(withoutTextAndThought(part)));
    }
  }

  // Only the "For context:" preamble is present when all parts were filtered out.
  const preambleOnly = content.parts!.length === 1;
  if (preambleOnly) {
    return undefined;
  }

  return createEvent({
    invocationId: event.invocationId,
    author: 'user',
    content,
    branch: event.branch,
    timestamp: event.timestamp,
  });
}

/**
 * Merges a list of function_response events into one event.
 *
 * The key goal is to ensure:
 *  1. function_call and function_response are always of the same number.
 *  2. The function_call and function_response are consecutively in the content.
 *
 * @param events A list of function_response events.
 *
 * NOTE:
 * function_response_events must fulfill these requirements:
 * 1. The list is in increasing order of timestamp;
 * 2. the first event is the initial function_response event;
 * 3. all later events should contain at least one function_response part that
 * related to the function_call event. Caveat: This implementation doesn't
 * support when a parallel function_call event contains async function_call of
 * the same name.
 *
 * @returns
 *    A merged event, that is
 *      1. All later function_response will replace function_response part in
 *          the initial function_response event.
 *      2. All non-function_response parts will be appended to the part list of
 *          the initial function_response event.
 */
export function mergeFunctionResponseEvents(events: Event[]): Event {
  if (events.length === 0) {
    throw new Error('Cannot merge an empty list of events.');
  }

  const mergedEvent = createEvent({
    ...events[0],
    content: events[0].content ? cloneDeep(events[0].content) : undefined,
  });
  const partsInMergedEvent = mergedEvent.content?.parts;
  if (!partsInMergedEvent || partsInMergedEvent.length === 0) {
    throw new Error('There should be at least one function_response part.');
  }

  const partIndicesInMergedEvent = new Map<string, number>();
  for (let i = 0; i < partsInMergedEvent.length; i++) {
    const part = partsInMergedEvent[i];
    if (part.functionResponse && part.functionResponse.id) {
      partIndicesInMergedEvent.set(part.functionResponse.id, i);
    }
  }

  for (const event of events.slice(1)) {
    if (!event.content || !event.content.parts) {
      throw new Error('There should be at least one function_response part.');
    }
    for (const part of event.content.parts) {
      const clonedPart = cloneDeep(part);
      if (clonedPart.functionResponse && clonedPart.functionResponse.id) {
        const functionCallId = clonedPart.functionResponse.id;
        const existingIndex = partIndicesInMergedEvent.get(functionCallId);
        if (existingIndex !== undefined) {
          partsInMergedEvent[existingIndex] = clonedPart;
        } else {
          partsInMergedEvent.push(clonedPart);
          partIndicesInMergedEvent.set(
            functionCallId,
            partsInMergedEvent.length - 1,
          );
        }
      } else {
        partsInMergedEvent.push(clonedPart);
      }
    }
  }

  return mergedEvent;
}

/**
 * Rearrange the async functionResponse events in the history.
 */
function rearrangeEventsForLatestFunctionResponse(events: Event[]): Event[] {
  if (events.length < 2) {
    return events;
  }

  const latestEvent = events[events.length - 1];
  const functionResponses = getFunctionResponses(latestEvent);

  // No need to process, since the latest event is not functionResponse.
  if (!functionResponses?.length) {
    return events;
  }

  const functionResponsesIds = new Set<string>(
    functionResponses
      .filter((response): response is {id: string} => !!response.id)
      .map((response) => response.id),
  );

  // No need to rearrange if the second latest event already contains the
  // corresponding function calls for the latest function responses.
  const secondLatestEvent = events.at(-2);
  if (secondLatestEvent) {
    const functionCallsFromSecondLatest = getFunctionCalls(secondLatestEvent);
    if (functionCallsFromSecondLatest) {
      for (const functionCall of functionCallsFromSecondLatest) {
        if (functionCall.id && functionResponsesIds.has(functionCall.id)) {
          return events;
        }
      }
    }
  }

  // Look for corresponding function call event reversely.
  let match: {eventIdx: number; responseIds: Set<string>} | undefined;

  for (let idx = events.length - 2; idx >= 0; idx--) {
    const event = events[idx];
    const functionCalls = getFunctionCalls(event);
    if (!functionCalls?.length) {
      continue;
    }

    let matchedInEvent = false;
    for (const functionCall of functionCalls) {
      if (functionCall.id && functionResponsesIds.has(functionCall.id)) {
        const functionCallIds = new Set<string>(
          functionCalls.map((fc) => fc.id).filter((id): id is string => !!id),
        );

        // Check if functionResponsesIds is a subset of functionCallIds
        const isSubset = Array.from(functionResponsesIds).every((id) =>
          functionCallIds.has(id),
        );

        if (!isSubset) {
          throw new Error(
            'Last response event should only contain the responses for the' +
              ' function calls in the same function call event. Function' +
              ` call ids found : ${Array.from(functionCallIds).join(
                ', ',
              )}, function response` +
              ` ids provided: ${Array.from(functionResponsesIds).join(', ')}`,
          );
        }
        match = {eventIdx: idx, responseIds: functionCallIds};
        matchedInEvent = true;
        break;
      }
    }
    if (matchedInEvent) {
      break;
    }
  }

  if (!match) {
    const missingIds = Array.from(functionResponsesIds).join(', ');
    const errorMessage = `No function call event found for function responses ids: ${missingIds}`;
    logger.debug(
      `${errorMessage} (eventCount=${events.length}, eventIds=${events.map((event) => event.id).join(', ')})`,
    );
    throw new Error(errorMessage);
  }

  // Collect all function response events between the function call event
  // and the last function response event
  const functionResponseEvents: Event[] = [];
  const activeResponses = match.responseIds;
  for (let idx = match.eventIdx + 1; idx < events.length - 1; idx++) {
    const event = events[idx];
    const responses = getFunctionResponses(event);
    if (
      responses &&
      responses.some(
        (response) => response.id && activeResponses.has(response.id),
      )
    ) {
      functionResponseEvents.push(event);
    }
  }
  functionResponseEvents.push(events[events.length - 1]);

  const resultEvents = events.slice(0, match.eventIdx + 1);
  resultEvents.push(mergeFunctionResponseEvents(functionResponseEvents));

  return resultEvents;
}

/**
 * Narrows a function response event to the parts that answer one call event.
 *
 * A response event that answers the calls of a single call event is returned
 * unchanged. One that answers calls from several call events, such as a
 * message carrying the results of long-running tools called in different
 * model turns, is narrowed for each of them to the responses to its own calls.
 * The other parts (such as text) stay with the latest call event that takes
 * this event as its final response, so no part is sent twice.
 *
 * @param responseEvent The function response event.
 * @param callEventIndex The index of the call event.
 * @param callEventIndexById The index of the call event of each function call
 *     id in the history.
 * @param lastUsingCallEventIndex The index of the latest call event that takes
 *     `responseEvent` as its final response.
 */
function responsePartsForCallEvent(
  responseEvent: Event,
  callEventIndex: number,
  callEventIndexById: Map<string, number>,
  lastUsingCallEventIndex: number | undefined,
): Event {
  const parts = responseEvent.content?.parts;
  if (!parts) {
    return responseEvent;
  }
  const owningCallEventIndices = new Set<number>();
  for (const part of parts) {
    const id = part.functionResponse?.id;
    const owner = id ? callEventIndexById.get(id) : undefined;
    if (owner !== undefined) {
      owningCallEventIndices.add(owner);
    }
  }
  if (owningCallEventIndices.size <= 1) {
    return responseEvent;
  }

  const keepsOtherParts = callEventIndex === lastUsingCallEventIndex;
  return createEvent({
    ...responseEvent,
    content: {
      ...responseEvent.content,
      parts: parts.filter((part) => {
        const id = part.functionResponse?.id;
        const owner = id ? callEventIndexById.get(id) : undefined;
        return owner === undefined ? keepsOtherParts : owner === callEventIndex;
      }),
    },
  });
}

/**
 * Rearrange the events for the latest function_response.
 *
 * If the latest function_response is for an async function_call, all events
 * between the initial function_call and the latest function_response will be
 * removed.
 *
 * @param events A list of events.
 *
 * @returns A list of events with the latest function_response rearranged.
 */
function rearrangeEventsForAsyncFunctionResponsesInHistory(
  events: Event[],
): Event[] {
  const functionCallIdToResponseEventIndex: Map<string, number> = new Map();

  // First pass: Map function_call_id to the index of their
  // corresponding response events.
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    const functionResponses = getFunctionResponses(event);
    if (functionResponses?.length) {
      for (const functionResponse of functionResponses) {
        if (!functionResponse.id) {
          continue;
        }

        functionCallIdToResponseEventIndex.set(functionResponse.id, i);
      }
    }
  }

  // One response event can answer calls made in different model turns, for
  // example when a client sends the results of two long-running tools in one
  // message. Record the call event of each call id, and the latest call event
  // that takes each response event as its final response, so that each call
  // event is followed only by its own results.
  const callEventIndexById = new Map<string, number>();
  const lastUsingCallEventIndexByResponseEvent = new Map<number, number>();
  for (let i = 0; i < events.length; i++) {
    for (const functionCall of getFunctionCalls(events[i])) {
      if (!functionCall.id) {
        continue;
      }
      callEventIndexById.set(functionCall.id, i);
      const responseIndex = functionCallIdToResponseEventIndex.get(
        functionCall.id,
      );
      if (responseIndex !== undefined) {
        lastUsingCallEventIndexByResponseEvent.set(responseIndex, i);
      }
    }
  }

  const resultEvents: Event[] = [];

  // Second pass: Build the new ordered list of events.
  for (const [eventIndex, event] of events.entries()) {
    // If the event contains function responses, it will be handled when
    // its corresponding function_call is encountered, so skip it for now.
    if (getFunctionResponses(event).length > 0) {
      continue;
    }

    const functionCalls = getFunctionCalls(event);
    if (functionCalls?.length) {
      const functionResponseEventsIndices: Set<number> = new Set();
      for (const functionCall of functionCalls) {
        const functionCallId = functionCall.id;
        if (
          functionCallId &&
          functionCallIdToResponseEventIndex.has(functionCallId)
        ) {
          functionResponseEventsIndices.add(
            functionCallIdToResponseEventIndex.get(functionCallId)!,
          );
        }
      }

      resultEvents.push(event);

      if (functionResponseEventsIndices.size === 0) {
        continue;
      }

      const eventsToMerge = Array.from(functionResponseEventsIndices)
        .sort((a, b) => a - b)
        .map((responseIndex) =>
          responsePartsForCallEvent(
            events[responseIndex],
            eventIndex,
            callEventIndexById,
            lastUsingCallEventIndexByResponseEvent.get(responseIndex),
          ),
        )
        .filter((responseEvent) => responseEvent.content?.parts?.length);
      if (eventsToMerge.length === 0) {
        continue;
      }
      if (eventsToMerge.length === 1) {
        resultEvents.push(eventsToMerge[0]);
      } else {
        resultEvents.push(mergeFunctionResponseEvents(eventsToMerge));
      }
    } else {
      resultEvents.push(event);
    }
  }

  return resultEvents;
}

/**
 * Safely stringifies a value for inclusion in LLM-facing text.
 *
 * Always returns a string and never throws. `JSON.stringify` is typed as
 * returning `string` but yields `undefined` when `toJSON` yields nothing, and
 * it throws on a cycle or a BigInt. `String` throws on a null-prototype object
 * or a throwing `toString`.
 */
function safeStringify(obj: unknown): string {
  if (typeof obj === 'string') {
    return obj;
  }
  try {
    const json = JSON.stringify(obj);
    if (typeof json === 'string') {
      return json;
    }
  } catch {
    // Falls through to `String`, which renders a cycle as `[object Object]`.
  }
  try {
    return String(obj);
  } catch {
    return UNSTRINGIFIABLE_VALUE;
  }
}

/**
 * Formats a compaction event for LLM context: emits `actions.compaction` as
 * native `model` content attributed to `agentName || 'model'`, falling back to
 * legacy `CompactedEvent` user-role summary text when `actions.compaction` is
 * absent.
 *
 * @param event The compaction event to convert.
 * @param agentName Current agent name for summary attribution.
 * @returns The converted event, or `undefined` when no summary content exists.
 */
function convertCompactedEvent(
  event: Event,
  agentName: string,
): Event | undefined {
  const compaction = event.actions?.compaction;
  if (isEventCompaction(compaction)) {
    const compactedContent = compaction.compactedContent;
    if (!hasVisibleCompactedParts(compactedContent)) {
      return undefined;
    }
    return withoutLiveArtifactParts(
      createEvent({
        invocationId: event.invocationId,
        author: agentName || 'model',
        content: compactedContent.role
          ? compactedContent
          : {...compactedContent, role: 'model'},
        actions: event.actions,
        branch: event.branch,
        isolationScope: event.isolationScope,
        timestamp: compaction.endTimestamp,
      }),
    );
  }

  if (!isCompactedEvent(event)) {
    return undefined;
  }

  const content = createUserContent(
    `[Previous Context Summary]:\n${event.compactedContent}`,
  );

  return createEvent({
    invocationId: event.invocationId,
    author: 'user',
    content,
    branch: event.branch,
    isolationScope: event.isolationScope,
    timestamp: event.timestamp,
  });
}
