/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Part as A2APart,
  Message,
  Task,
  TaskArtifactUpdateEvent,
  TaskStatusUpdateEvent,
} from '@a2a-js/sdk';
import {
  CitationMetadata,
  createModelContent,
  createUserContent,
  Part as GenAIPart,
  GroundingMetadata,
  UsageMetadata,
} from '@google/genai';
import {Event as AdkEvent, createEvent} from '../events/event.js';
import {createEventActions} from '../events/event_actions.js';
import {withoutInternalMetadata} from '../events/internal_metadata.js';
import {randomUUID} from '../utils/env_aware_utils.js';
import {getErrorMessage} from '../utils/error_utils.js';
import {
  type FileUriPolicy,
  type FileUriPolicyContext,
  resolveFileUriPolicy,
  sanitizeContentFileUris,
} from '../utils/file_uri_policy.js';
import {logger} from '../utils/logger.js';
import {
  A2AEvent,
  createTaskArtifactUpdateEvent,
  getEventMetadata,
  getFailedTaskStatusUpdateEventError,
  isAuthRequiredTaskStatusUpdateEvent,
  isFailedTaskStatusUpdateEvent,
  isInputRequiredTaskStatusUpdateEvent,
  isMessage,
  isTask,
  isTaskArtifactUpdateEvent,
  isTaskStatusUpdateEvent,
  isTerminalTaskStatusUpdateEvent,
  MessageRole,
  TaskState,
} from './a2a_event.js';
import type {ExecutorContext} from './executor_context.js';
import {
  A2AMetadataKeys,
  getA2AEventMetadata,
} from './metadata_converter_utils.js';
import {
  type A2APartToGenAIPartConverter,
  type GenAIPartToA2APartConverter,
  normalizeConvertedParts,
  toA2APart,
  toA2AParts,
  toGenAIPart,
} from './part_converter_utils.js';

/**
 * Input parameters passed to an {@link AdkEventToA2AEventsConverter}.
 */
export interface AdkEventToA2AEventsConverterParams {
  /** Source ADK `Event` to convert. */
  readonly adkEvent: AdkEvent;
  /** Execution context carrying session and request metadata. */
  readonly executorContext: ExecutorContext;
  /** Target A2A task identifier. */
  readonly taskId: string;
  /** Target A2A context identifier. */
  readonly contextId: string;
  /** Converter from a GenAI `Part` to one or more A2A `Part` values. */
  readonly partConverter: GenAIPartToA2APartConverter;
  /** Per-author map tracking active streaming artifact IDs across partial chunks. */
  readonly partialArtifactIds?: Map<string, string>;
}

/**
 * Converts a single ADK `Event` into zero or more {@link A2AEvent} values to
 * publish on the A2A event bus.
 */
export type AdkEventToA2AEventsConverter = (
  params: AdkEventToA2AEventsConverterParams,
) => readonly A2AEvent[];

/**
 * Default converter that maps an ADK `Event` into zero or one A2A
 * `TaskArtifactUpdateEvent` values.
 *
 * @param params - Event, executor context, identifiers, and optional part
 *   converter and partial-artifact tracker.
 * @returns An array containing the converted `TaskArtifactUpdateEvent`, or an
 *   empty array when the event produces no A2A parts.
 */
export function convertEventToA2AEvents({
  adkEvent,
  executorContext,
  taskId,
  contextId,
  partConverter = toA2APart,
  partialArtifactIds,
}: Omit<AdkEventToA2AEventsConverterParams, 'partConverter'> & {
  readonly partConverter?: GenAIPartToA2APartConverter;
}): A2AEvent[] {
  const a2aParts = toA2AParts(
    adkEvent.content?.parts,
    adkEvent.longRunningToolIds,
    partConverter,
  );
  if (a2aParts.length === 0) {
    return [];
  }

  const author = adkEvent.author ?? '';
  const artifactId = partialArtifactIds?.get(author) ?? randomUUID();

  const a2aEvent = createTaskArtifactUpdateEvent({
    taskId,
    contextId,
    artifactId,
    parts: a2aParts,
    metadata: getA2AEventMetadata(adkEvent, executorContext),
    append: adkEvent.partial,
    lastChunk: !adkEvent.partial,
  });

  if (partialArtifactIds) {
    if (adkEvent.partial) {
      partialArtifactIds.set(author, artifactId);
    } else {
      partialArtifactIds.delete(author);
    }
  }

  return [a2aEvent];
}

/**
 * Converts a session Event to an A2A Message.
 *
 * @param event - The ADK event to convert.
 * @param options - Session metadata and optional `GenAIPartToA2APartConverter`.
 * @returns An A2A message with the event's parts and metadata.
 */
export function toA2AMessage(
  event: AdkEvent,
  {
    appName,
    userId,
    sessionId,
    partConverter,
  }: {
    appName: string;
    userId: string;
    sessionId: string;
    partConverter?: GenAIPartToA2APartConverter;
  },
): Message {
  return {
    kind: 'message',
    messageId: randomUUID(),
    role:
      event.author === MessageRole.USER ? MessageRole.USER : MessageRole.AGENT,
    parts: toA2AParts(
      event.content?.parts || [],
      event.longRunningToolIds,
      partConverter,
    ),
    metadata: getA2AEventMetadata(event, {appName, userId, sessionId}),
  };
}

/**
 * Converts an A2A Event to an ADK Session Event.
 *
 * @param event - The A2A event to convert (message, task, artifact update, or
 *   status update).
 * @param invocationId - The ADK invocation ID to attach to the resulting event.
 * @param agentName - The name of the agent to use as the event author.
 * @param branch - The local invocation's branch to attach to the resulting
 *   event. Must come from the caller's own `InvocationContext`, never from
 *   the A2A peer: see the comment on `createAdkEventFromMetadata` for why.
 * @param partConverter - Optional converter from an A2A `Part` to one or more
 *   GenAI `Part` values. Defaults to `toGenAIPart`.
 * @returns The converted ADK event, or `undefined` if the A2A event type
 *   produces no content.
 */
export function toAdkEvent(
  event: A2AEvent,
  invocationId: string,
  agentName: string,
  branch?: string,
  partConverter: A2APartToGenAIPartConverter = toGenAIPart,
): AdkEvent | undefined {
  if (isMessage(event)) {
    return messageToAdkEvent({
      msg: event,
      invocationId,
      agentName,
      branch,
      partConverter,
    });
  }

  if (isTask(event)) {
    return taskToAdkEvent({
      a2aTask: event,
      invocationId,
      agentName,
      branch,
      partConverter,
    });
  }

  if (isTaskArtifactUpdateEvent(event)) {
    return artifactUpdateToAdkEvent({
      a2aEvent: event,
      invocationId,
      agentName,
      branch,
      partConverter,
    });
  }

  if (isTaskStatusUpdateEvent(event)) {
    return event.final
      ? finalTaskStatusUpdateToAdkEvent({
          a2aEvent: event,
          invocationId,
          agentName,
          branch,
          partConverter,
        })
      : taskStatusUpdateToAdkEvent({
          a2aEvent: event,
          invocationId,
          agentName,
          branch,
          partConverter,
        });
  }

  return undefined;
}

function messageToAdkEvent({
  msg,
  invocationId,
  agentName,
  branch,
  partConverter,
}: {
  msg: Message;
  invocationId: string;
  agentName: string;
  branch?: string;
  partConverter: A2APartToGenAIPartConverter;
}): AdkEvent {
  const {parts, longRunningToolIds} = convertA2APartsToAdkParts(
    msg.parts ?? [],
    partConverter,
  );
  const content =
    parts.length === 0
      ? undefined
      : msg.role === MessageRole.USER
        ? createUserContent(parts)
        : createModelContent(parts);

  return {
    ...createAdkEventFromMetadata(msg),
    invocationId,
    // The role on a peer's message is the peer's own claim and must not decide
    // authorship: letting `user` through here lets a remote agent post events
    // that read as the local user's, which is a trust anchor elsewhere (tool
    // confirmations are approved only from user-authored events). Attribute the
    // event to the peer, the same way the task and status converters below do.
    author: agentName,
    branch,
    content,
    longRunningToolIds,
    turnComplete: true,
    partial: false,
  };
}

function artifactUpdateToAdkEvent({
  a2aEvent,
  invocationId,
  agentName,
  branch,
  partConverter,
}: {
  a2aEvent: TaskArtifactUpdateEvent;
  invocationId: string;
  agentName: string;
  branch?: string;
  partConverter: A2APartToGenAIPartConverter;
}): AdkEvent | undefined {
  const partsToConvert = a2aEvent.artifact?.parts || [];
  const isClosingChunk =
    Boolean(a2aEvent.lastChunk) &&
    !getEventMetadata(a2aEvent)[A2AMetadataKeys.PARTIAL];
  if (partsToConvert.length === 0 && !isClosingChunk) {
    return undefined;
  }

  const {parts, longRunningToolIds} =
    partsToConvert.length > 0
      ? convertA2APartsToAdkParts(partsToConvert, partConverter)
      : {parts: [], longRunningToolIds: []};
  if (parts.length === 0 && !isClosingChunk) {
    return undefined;
  }

  const partial =
    !!getEventMetadata(a2aEvent)[A2AMetadataKeys.PARTIAL] ||
    a2aEvent.append ||
    !a2aEvent.lastChunk;

  return {
    ...createAdkEventFromMetadata(a2aEvent),
    invocationId,
    author: agentName,
    branch,
    content: parts.length > 0 ? createModelContent(parts) : undefined,
    longRunningToolIds,
    partial,
  };
}

function finalTaskStatusUpdateToAdkEvent({
  a2aEvent,
  invocationId,
  agentName,
  branch,
  partConverter,
}: {
  a2aEvent: TaskStatusUpdateEvent;
  invocationId: string;
  agentName: string;
  branch?: string;
  partConverter: A2APartToGenAIPartConverter;
}): AdkEvent | undefined {
  const partsToConvert = a2aEvent.status.message?.parts || [];
  if (partsToConvert.length === 0) {
    return undefined;
  }

  const {parts, longRunningToolIds} = convertA2APartsToAdkParts(
    partsToConvert,
    partConverter,
  );
  const isFailedTask = isFailedTaskStatusUpdateEvent(a2aEvent);

  return {
    ...createAdkEventFromMetadata(a2aEvent),
    invocationId,
    author: agentName,
    branch,
    errorMessage: isFailedTask
      ? getFailedTaskStatusUpdateEventError(a2aEvent)
      : undefined,
    content:
      !isFailedTask && parts.length > 0 ? createModelContent(parts) : undefined,
    longRunningToolIds,
    turnComplete: true,
  };
}

function taskStatusUpdateToAdkEvent({
  a2aEvent,
  invocationId,
  agentName,
  branch,
  partConverter,
}: {
  a2aEvent: TaskStatusUpdateEvent;
  invocationId: string;
  agentName: string;
  branch?: string;
  partConverter: A2APartToGenAIPartConverter;
}): AdkEvent | undefined {
  const msg = a2aEvent.status.message;
  if (!msg) {
    return undefined;
  }

  const {parts, longRunningToolIds} = convertA2APartsToAdkParts(
    msg.parts ?? [],
    partConverter,
  );
  if (parts.length === 0) {
    return undefined;
  }

  return {
    ...createAdkEventFromMetadata(a2aEvent),
    invocationId,
    author: agentName,
    branch,
    content: createModelContent(parts),
    longRunningToolIds,
    turnComplete: false,
    partial: true,
  };
}

function taskToAdkEvent({
  a2aTask,
  invocationId,
  agentName,
  branch,
  partConverter,
}: {
  a2aTask: Task;
  invocationId: string;
  agentName: string;
  branch?: string;
  partConverter: A2APartToGenAIPartConverter;
}): AdkEvent | undefined {
  const parts: GenAIPart[] = [];
  const longRunningToolIdSet = new Set<string>();
  let hasSourceParts = false;

  if (a2aTask.artifacts) {
    for (const artifact of a2aTask.artifacts) {
      if ((artifact.parts?.length ?? 0) > 0) {
        hasSourceParts = true;
        const converted = convertA2APartsToAdkParts(
          artifact.parts,
          partConverter,
        );
        parts.push(...converted.parts);
        for (const id of converted.longRunningToolIds) {
          longRunningToolIdSet.add(id);
        }
      }
    }
  }

  if (a2aTask.status?.message) {
    const a2aParts = a2aTask.status.message.parts ?? [];
    if (a2aParts.length > 0) {
      hasSourceParts = true;
      const converted = convertA2APartsToAdkParts(a2aParts, partConverter);
      parts.push(...converted.parts);
      for (const id of converted.longRunningToolIds) {
        longRunningToolIdSet.add(id);
      }
    }
  }

  const isTerminal =
    isTerminalTaskStatusUpdateEvent(a2aTask) ||
    isInputRequiredTaskStatusUpdateEvent(a2aTask) ||
    isAuthRequiredTaskStatusUpdateEvent(a2aTask);
  const isFailed = isFailedTaskStatusUpdateEvent(a2aTask);

  if (!hasSourceParts && !isFailed) {
    // A final status update without a message clears the status message of
    // the task, so the output of the agent can remain only in the history.
    const historyParts = getLastAgentMessageParts(a2aTask.history);
    if (historyParts.length > 0) {
      const converted = convertA2APartsToAdkParts(historyParts, partConverter);
      parts.push(...converted.parts);
      for (const id of converted.longRunningToolIds) {
        longRunningToolIdSet.add(id);
      }
    }
  }

  if (parts.length === 0 && !isFailed) {
    return undefined;
  }

  const adkEvent: AdkEvent = {
    ...createAdkEventFromMetadata(a2aTask),
    invocationId,
    author: agentName,
    branch,
    content: isFailed ? undefined : createModelContent(parts),
    errorMessage: isFailed
      ? getFailedTaskStatusUpdateEventError(a2aTask)
      : undefined,
    longRunningToolIds: [...longRunningToolIdSet],
    turnComplete: isTerminal,
  };

  if (isFinishedTask(a2aTask)) {
    // The content is the final answer of the remote agent. When the remote
    // agent runs as a tool, the caller must not summarize the answer again.
    adkEvent.actions.skipSummarization = true;
  }

  return adkEvent;
}

/**
 * Returns the parts of the last message in the history that the agent wrote.
 * Messages from the user are skipped, so the request that started the task is
 * never read as output of the agent.
 */
function getLastAgentMessageParts(history: Message[] = []): A2APart[] {
  for (let index = history.length - 1; index >= 0; index--) {
    if (history[index].role === MessageRole.AGENT) {
      return history[index].parts ?? [];
    }
  }

  return [];
}

/**
 * Returns true when the task ended with a result: completed or canceled. A
 * paused, running or submitted task is not finished.
 */
function isFinishedTask(a2aTask: Task): boolean {
  return (
    a2aTask.status?.state === TaskState.COMPLETED ||
    a2aTask.status?.state === TaskState.CANCELED
  );
}

// EventActions fields a remote A2A peer may set on the event we emit
// for it. Every other field is dropped: see the comment at the call
// site in createAdkEventFromMetadata for why.
const PEER_SETTABLE_ACTION_FIELDS: ReadonlySet<string> = new Set(['escalate']);

function createAdkEventFromMetadata(a2aEvent: A2AEvent): AdkEvent {
  const metadata = a2aEvent.metadata || {};

  return createEvent({
    // `branch` is intentionally NOT restored from peer metadata here (unlike
    // the other fields below): it is the mechanism getContents() (see
    // content_processor_utils.ts) uses to keep sibling sub-agent branches'
    // conversation contexts isolated from each other. A remote A2A peer that
    // controls its own outgoing metadata could otherwise forge `adk_branch`
    // (set it to a shared ancestor branch, or omit it) to leak its content
    // into an unrelated sibling agent's LLM context. Every caller of the
    // `*ToAdkEvent` functions in this file force-sets `branch` from its own
    // local `InvocationContext` instead, the same way `author` is handled:
    // `author` is likewise never restored from peer metadata here, since every
    // converter sets it from the local context after the spread, so reading it
    // from metadata would be dead and read as if a peer could set the author.
    partial: metadata[A2AMetadataKeys.PARTIAL] as boolean,
    errorCode: metadata[A2AMetadataKeys.ERROR_CODE] as string,
    errorMessage: metadata[A2AMetadataKeys.ERROR_MESSAGE] as string,
    citationMetadata: metadata[
      A2AMetadataKeys.CITATION_METADATA
    ] as CitationMetadata,
    groundingMetadata: metadata[
      A2AMetadataKeys.GROUNDING_METADATA
    ] as GroundingMetadata,
    usageMetadata: metadata[A2AMetadataKeys.USAGE_METADATA] as UsageMetadata,
    // A remote peer cannot set ADK-internal keys on the events we emit for it.
    customMetadata: withoutInternalMetadata(
      metadata[A2AMetadataKeys.CUSTOM_METADATA] as Record<string, unknown>,
    ),
    // Only fields in PEER_SETTABLE_ACTION_FIELDS may be restored from
    // metadata a remote A2A peer controls. Every other action field either
    // mutates the caller's own session or drives the caller's own control
    // flow (e.g. `transferToAgent`, see llm_agent.ts), so it must never be
    // rebuilt from peer-supplied data. Filtering through an allowlist here
    // (rather than just omitting the unsafe field) means a future action
    // field is unsafe-by-default: adding it to `candidateActions` alone
    // does nothing until it's also added to the allowlist.
    actions: createEventActions(
      Object.fromEntries(
        Object.entries({
          escalate: !!metadata[A2AMetadataKeys.ESCALATE],
        }).filter(([key]) => PEER_SETTABLE_ACTION_FIELDS.has(key)),
      ),
    ),
  });
}

function convertA2APartsToAdkParts(
  a2aParts: readonly A2APart[],
  partConverter: A2APartToGenAIPartConverter,
): {parts: GenAIPart[]; longRunningToolIds: string[]} {
  const parts: GenAIPart[] = [];
  const longRunningToolIdSet = new Set<string>();

  for (const a2aPart of a2aParts) {
    try {
      const converted = normalizeConvertedParts(partConverter(a2aPart));
      if (converted.length === 0) {
        logger.warn(
          `Failed to convert A2A part of kind "${a2aPart.kind}", skipping.`,
        );
        continue;
      }

      if (a2aPart.metadata?.[A2AMetadataKeys.IS_LONG_RUNNING] === true) {
        for (const part of converted) {
          if (part.functionCall?.id) {
            longRunningToolIdSet.add(part.functionCall.id);
          }
        }
      }

      parts.push(...converted);
    } catch (e: unknown) {
      logger.error(`Failed to convert A2A part: ${getErrorMessage(e)}`, e);
    }
  }

  return {
    parts,
    longRunningToolIds: [...longRunningToolIdSet],
  };
}

/** Options for {@link enforceFileUriPolicyOnAdkEvent}. */
export interface EnforceFileUriPolicyOptions {
  /** Policy predicate deciding whether peer-supplied file URIs are allowed. */
  readonly policy?: FileUriPolicy;
  /** Caller context forwarded to `policy` alongside each part's `mimeType`. */
  readonly context?: Omit<FileUriPolicyContext, 'mimeType'>;
}

/**
 * Enforces a {@link FileUriPolicy} across an ADK event converted from a peer
 * A2A payload without mutating the input event.
 *
 * Replaces disallowed or malformed top-level `fileData` parts with
 * `{text: '[Blocked file URI]'}`, strips disallowed nested
 * `functionResponse.parts[].fileData` entries with sibling placeholder text
 * parts, and never echoes blocked URIs into warnings or replacement text.
 *
 * Note: When streaming artifact updates are aggregated by
 * `A2ARemoteAgentRunProcessor`, non-thought text parts are concatenated without
 * separators, so `{text: '[Blocked file URI]'}` adjacent to surrounding text
 * chunks merges directly into the aggregated text.
 */
export async function enforceFileUriPolicyOnAdkEvent(
  event: AdkEvent,
  options: EnforceFileUriPolicyOptions = {},
): Promise<AdkEvent> {
  const policy = resolveFileUriPolicy(
    options.policy,
    'enforceFileUriPolicyOnAdkEvent policy',
  );
  const content = event.content;
  if (!content) {
    return event;
  }

  const sanitizedContent = await sanitizeContentFileUris(content, {
    policy,
    context: options.context,
  });
  if (sanitizedContent === content) {
    return event;
  }

  return {
    ...event,
    content: sanitizedContent,
  };
}
