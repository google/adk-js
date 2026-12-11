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
import {describeValueType, getErrorMessage} from '../utils/error_utils.js';
import {
  assertAllowedContentFileUris,
  denyAllFileUris,
  type FileUriPolicy,
  type FileUriPolicyContext,
} from '../utils/file_uri_policy.js';
import {logger} from '../utils/logger.js';
import {
  A2AEvent,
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
import {
  A2AMetadataKeys,
  getA2AEventMetadata,
} from './metadata_converter_utils.js';
import {
  type A2APartToGenAIPartConverter,
  type GenAIPartToA2APartConverter,
  normalizeConvertedParts,
  toA2AParts,
  toGenAIPart,
} from './part_converter_utils.js';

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

const BLOCKED_FILE_URI_TEXT = '[Blocked file URI]';

/**
 * Options for {@link enforceFileUriPolicyOnAdkEvent}.
 */
export interface EnforceFileUriPolicyOptions {
  /**
   * Policy deciding whether peer-supplied `fileData.fileUri` references
   * (including nested `functionResponse.parts`) are allowed. Defaults to
   * {@link denyAllFileUris}.
   */
  readonly policy?: FileUriPolicy;
  /**
   * Caller context passed to `policy` alongside each entry's `mimeType`.
   */
  readonly context?: Omit<FileUriPolicyContext, 'mimeType'>;
}

type SanitizedFunctionResponseResult =
  | {readonly malformed: true}
  | {
      readonly malformed?: false;
      readonly modified: boolean;
      readonly blockedCount: number;
      readonly value: Record<string, unknown>;
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function getOwn(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function hasNonNullishOwn(
  record: Record<string, unknown>,
  key: string,
): boolean {
  const value = getOwn(record, key);
  return value !== undefined && value !== null;
}

function buildFileDataProbe(
  record: Record<string, unknown>,
): Record<string, unknown> {
  const probe: Record<string, unknown> = {};
  if (hasNonNullishOwn(record, 'fileData')) {
    probe['fileData'] = getOwn(record, 'fileData');
  }
  if (hasNonNullishOwn(record, 'file_data')) {
    probe['file_data'] = getOwn(record, 'file_data');
  }
  return probe;
}

async function isFileDataProbeAllowed(
  probePart: Record<string, unknown>,
  policy: FileUriPolicy,
  context: Omit<FileUriPolicyContext, 'mimeType'> | undefined,
): Promise<boolean> {
  try {
    await assertAllowedContentFileUris({parts: [probePart]}, policy, context);
    return true;
  } catch {
    return false;
  }
}

async function sanitizeFunctionResponseField(
  rawFnResponse: unknown,
  policy: FileUriPolicy,
  context: Omit<FileUriPolicyContext, 'mimeType'> | undefined,
): Promise<SanitizedFunctionResponseResult> {
  if (!isPlainRecord(rawFnResponse)) {
    logger.warn(
      'Blocked malformed functionResponse payload from remote A2A peer.',
    );
    return {malformed: true};
  }

  const rawParts = getOwn(rawFnResponse, 'parts');
  if (rawParts === undefined || rawParts === null) {
    return {modified: false, blockedCount: 0, value: rawFnResponse};
  }
  if (!Array.isArray(rawParts)) {
    logger.warn(
      'Blocked malformed functionResponse.parts field from remote A2A peer.',
    );
    const cloned = {...rawFnResponse};
    delete cloned['parts'];
    return {modified: true, blockedCount: 1, value: cloned};
  }

  const keptParts: unknown[] = [];
  let blockedCount = 0;
  let modified = false;

  for (const nestedPart of rawParts) {
    if (!isPlainRecord(nestedPart)) {
      modified = true;
      blockedCount++;
      logger.warn(
        'Blocked malformed entry in functionResponse.parts from remote A2A peer.',
      );
      continue;
    }

    if (
      hasNonNullishOwn(nestedPart, 'fileData') ||
      hasNonNullishOwn(nestedPart, 'file_data')
    ) {
      const allowed = await isFileDataProbeAllowed(
        buildFileDataProbe(nestedPart),
        policy,
        context,
      );
      if (allowed) {
        keptParts.push(nestedPart);
      } else {
        modified = true;
        blockedCount++;
        logger.warn(
          'Blocked disallowed file URI in functionResponse.parts from remote A2A peer.',
        );
      }
      continue;
    }

    keptParts.push(nestedPart);
  }

  if (!modified) {
    return {modified: false, blockedCount: 0, value: rawFnResponse};
  }

  const cloned = {...rawFnResponse};
  if (keptParts.length > 0) {
    cloned['parts'] = keptParts;
  } else {
    delete cloned['parts'];
  }
  return {modified: true, blockedCount, value: cloned};
}

/**
 * Enforces {@link FileUriPolicy} on an ADK event converted from a remote A2A
 * peer response without mutating the input event.
 *
 * Top-level `fileData` parts whose URI is malformed or rejected by `policy` are
 * replaced with `{text: '[Blocked file URI]'}` without echoing the URI.
 * Disallowed or malformed `fileData` entries inside `functionResponse.parts`
 * are stripped (because `@google/genai` `FunctionResponsePart` permits only
 * `fileData` and `inlineData`), and a sibling `{text: '[Blocked file URI]'}`
 * part is appended for each blocked entry.
 */
export async function enforceFileUriPolicyOnAdkEvent(
  event: AdkEvent,
  options: EnforceFileUriPolicyOptions = {},
): Promise<AdkEvent> {
  if (options.policy !== undefined && typeof options.policy !== 'function') {
    throw new TypeError(
      `enforceFileUriPolicyOnAdkEvent policy must be a function, got ${describeValueType(options.policy)}.`,
    );
  }
  const policy = options.policy ?? denyAllFileUris;
  const parts = event.content?.parts;
  if (!parts || parts.length === 0) {
    return event;
  }

  const sanitizedParts: GenAIPart[] = [];
  let modified = false;

  for (const part of parts) {
    const candidate: unknown = part;
    if (!isPlainRecord(candidate)) {
      logger.warn('Blocked malformed part from remote A2A peer.');
      sanitizedParts.push({text: BLOCKED_FILE_URI_TEXT});
      modified = true;
      continue;
    }

    if (
      hasNonNullishOwn(candidate, 'fileData') ||
      hasNonNullishOwn(candidate, 'file_data')
    ) {
      const allowed = await isFileDataProbeAllowed(
        buildFileDataProbe(candidate),
        policy,
        options.context,
      );
      if (!allowed) {
        logger.warn('Blocked disallowed file URI from remote A2A peer.');
        sanitizedParts.push({text: BLOCKED_FILE_URI_TEXT});
        modified = true;
        continue;
      }
    }

    const updates: Record<string, unknown> = {};
    let partMalformed = false;
    let partModified = false;
    let partBlockedCount = 0;

    for (const fieldName of [
      'functionResponse',
      'function_response',
    ] as const) {
      if (!hasNonNullishOwn(candidate, fieldName)) {
        continue;
      }
      const result = await sanitizeFunctionResponseField(
        getOwn(candidate, fieldName),
        policy,
        options.context,
      );
      if (result.malformed) {
        partMalformed = true;
        break;
      }
      if (result.modified) {
        updates[fieldName] = result.value;
        partModified = true;
        partBlockedCount += result.blockedCount;
      }
    }

    if (partMalformed) {
      sanitizedParts.push({text: BLOCKED_FILE_URI_TEXT});
      modified = true;
      continue;
    }

    if (partModified) {
      const updatedPart: GenAIPart = {...part, ...updates};
      sanitizedParts.push(updatedPart);
      for (let i = 0; i < partBlockedCount; i++) {
        sanitizedParts.push({text: BLOCKED_FILE_URI_TEXT});
      }
      modified = true;
      continue;
    }

    sanitizedParts.push(part);
  }

  if (!modified || !event.content) {
    return event;
  }

  return {
    ...event,
    content: {
      ...event.content,
      parts: sanitizedParts,
    },
  };
}
