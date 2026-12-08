/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Task, TaskStatusUpdateEvent} from '@a2a-js/sdk';
import {Content as GenAIContent, Part as GenAIPart} from '@google/genai';
import {REQUEST_CREDENTIAL_FUNCTION_CALL_NAME} from '../agents/framework_function_calls.js';
import {
  getPendingUserInputRequests,
  getUserInputRequests,
} from '../agents/user_input_request.js';
import {Event as AdkEvent} from '../events/event.js';
import {createEventActions} from '../events/event_actions.js';
import {
  createTaskAuthRequiredEvent,
  createTaskCompletedEvent,
  createTaskFailedEvent,
  createTaskInputRequiredEvent,
  isAuthRequiredTaskStatusUpdateEvent,
  isInputRequiredTaskStatusUpdateEvent,
} from './a2a_event.js';
import {ExecutorContext} from './executor_context.js';
import {
  getA2AEventMetadata,
  getA2AEventMetadataFromActions,
  getA2ASessionMetadata,
} from './metadata_converter_utils.js';
import {
  type A2APartToGenAIPartConverter,
  type GenAIPartToA2APartConverter,
  toA2AParts,
  toGenAIParts,
} from './part_converter_utils.js';

/**
 * Processes a list of ADK events and determines the final task status update event.
 * If any of the ADK events contain an error, a TaskFailedEvent is returned immediately.
 * If there are no errors, it checks for pending long-running function calls. If one of them is a credential
 * request, it returns a TaskAuthRequiredEvent; if there are others, it returns a TaskInputRequiredEvent.
 * If there are no pending calls, it returns a TaskCompletedEvent.
 *
 * @param adkEvents - The list of ADK events to process.
 * @param context - The executor context containing relevant information for processing the events.
 * @param options - Optional conversion settings, including a custom `GenAIPartToA2APartConverter`.
 * @returns A TaskStatusUpdateEvent representing the final status of the task after processing the ADK events.
 */
export function getFinalTaskStatusUpdate(
  adkEvents: AdkEvent[],
  context: ExecutorContext,
  options?: {partConverter?: GenAIPartToA2APartConverter},
): TaskStatusUpdateEvent {
  const finalEventActions = createEventActions();

  for (const adkEvent of adkEvents) {
    if (adkEvent.errorCode || adkEvent.errorMessage) {
      return createTaskFailedEvent({
        taskId: context.requestContext.taskId,
        contextId: context.requestContext.contextId,
        error: new Error(adkEvent.errorMessage || adkEvent.errorCode),
        metadata: {
          ...getA2AEventMetadata(adkEvent, context),
          ...getA2AEventMetadataFromActions(finalEventActions),
        },
      });
    }

    finalEventActions.escalate =
      finalEventActions.escalate || adkEvent.actions?.escalate;

    if (adkEvent.actions?.transferToAgent) {
      finalEventActions.transferToAgent = adkEvent.actions.transferToAgent;
    }
  }

  const pausedEvent = scanForPausedTaskEvent(
    adkEvents,
    context,
    options?.partConverter,
  );
  if (pausedEvent) {
    return {
      ...pausedEvent,
      metadata: {
        ...pausedEvent.metadata,
        ...getA2AEventMetadataFromActions(finalEventActions),
      },
    };
  }

  return createTaskCompletedEvent({
    taskId: context.requestContext.taskId,
    contextId: context.requestContext.contextId,
    metadata: {
      ...getA2ASessionMetadata(context),
      ...getA2AEventMetadataFromActions(finalEventActions),
    },
  });
}

function scanForPausedTaskEvent(
  adkEvents: AdkEvent[],
  context: ExecutorContext,
  partConverter?: GenAIPartToA2APartConverter,
): TaskStatusUpdateEvent | undefined {
  const pendingParts: GenAIPart[] = [];
  const pendingFunctionCallIds = new Set<string>();

  for (const adkEvent of adkEvents) {
    if (adkEvent.partial || !adkEvent.content?.parts?.length) {
      continue;
    }

    for (const genAIPart of adkEvent.content.parts) {
      const longRunningFunctionCallId = getLongRunnningFunctionCallId(
        genAIPart,
        adkEvent.longRunningToolIds,
        pendingParts,
      );
      if (!longRunningFunctionCallId) {
        continue;
      }

      const isAlreadyAdded = pendingFunctionCallIds.has(
        longRunningFunctionCallId,
      );
      if (isAlreadyAdded) {
        continue;
      }

      pendingParts.push(genAIPart);
      pendingFunctionCallIds.add(longRunningFunctionCallId);
    }
  }

  if (pendingParts.length === 0) {
    return undefined;
  }

  const createPausedEvent = pendingParts.some(
    (part) => part.functionCall?.name === REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
  )
    ? createTaskAuthRequiredEvent
    : createTaskInputRequiredEvent;

  return createPausedEvent({
    taskId: context.requestContext.taskId,
    contextId: context.requestContext.contextId,
    parts: toA2AParts(pendingParts, [...pendingFunctionCallIds], partConverter),
    metadata: getA2ASessionMetadata(context),
  });
}

function getLongRunnningFunctionCallId(
  genAIPart: GenAIPart,
  longRunningToolIds: string[] = [],
  pendingParts: GenAIPart[] = [],
): string | undefined {
  const functionCallId = genAIPart.functionCall?.id;
  const functionResponseId = genAIPart.functionResponse?.id;
  if (!functionCallId && !functionResponseId) {
    return;
  }

  if (functionCallId && longRunningToolIds.includes(functionCallId)) {
    return functionCallId;
  }

  if (functionResponseId && longRunningToolIds.includes(functionResponseId)) {
    return functionResponseId;
  }

  for (const part of pendingParts) {
    if (part.functionCall?.id === functionResponseId) {
      return functionResponseId;
    }
  }

  return;
}

/**
 * Returns an input-required status update when the incoming message leaves a
 * pending request unanswered.
 *
 * A pause belongs to the conversation, not to the task that happened to raise
 * it: the ADK session is keyed by `contextId`, and a client picks its own task
 * ids. Scoping this to `ctx.task` alone let a caller step around an open gate
 * by starting a new task in the same context and going on talking to an agent
 * that is supposed to be waiting on a human. Pending requests are therefore
 * read from the session as well as from the task, and each one has to be
 * answered before the agent runs again.
 */
export function getUnansweredRequestEvent(options: {
  taskId: string;
  contextId: string;
  task?: Task;
  sessionEvents: AdkEvent[];
  genAIContent: GenAIContent;
  a2aPartConverter?: A2APartToGenAIPartConverter;
  genAIPartConverter?: GenAIPartToA2APartConverter;
}): TaskStatusUpdateEvent | undefined {
  const {
    taskId,
    contextId,
    task,
    sessionEvents,
    genAIContent,
    a2aPartConverter,
    genAIPartConverter,
  } = options;
  const pending = pendingRequestParts(task, sessionEvents, a2aPartConverter);

  const answered = new Set(
    (genAIContent?.parts ?? [])
      .map((part) => part.functionResponse?.id)
      .filter((id): id is string => !!id),
  );
  const missingId = [...pending.keys()].find((id) => !answered.has(id));
  if (!missingId) {
    return undefined;
  }

  return createTaskInputRequiredEvent({
    taskId: task?.id ?? taskId,
    contextId: task?.contextId ?? contextId,
    parts: [
      ...toA2AParts([...pending.values()], undefined, genAIPartConverter),
      {
        kind: 'text',
        text: `No input provided for function call id ${missingId}`,
        metadata: {
          validation_error: true,
        },
      },
    ],
  });
}

/**
 * The requests still awaiting an answer, by the id that answers them: the ones
 * the task is showing, plus every unanswered `adk_request_*` call in the
 * session.
 *
 * Deliberately not `longRunningToolIds`, which marks any tool declared
 * `isLongRunning` — a run that merely used one is not waiting on a person, and
 * a long-running tool that returns nothing leaves its call unanswered forever,
 * which would wedge the conversation shut. Same rule the workflow rehydration
 * path states at `workflow/utils/rehydration_utils.ts`.
 */
function pendingRequestParts(
  task: Task | undefined,
  sessionEvents: AdkEvent[],
  a2aPartConverter?: A2APartToGenAIPartConverter,
): Map<string, GenAIPart> {
  const pending = new Map<string, GenAIPart>();

  if (
    task &&
    (isInputRequiredTaskStatusUpdateEvent(task) ||
      isAuthRequiredTaskStatusUpdateEvent(task)) &&
    task.status.message
  ) {
    for (const part of toGenAIParts(
      task.status.message.parts,
      a2aPartConverter,
    )) {
      if (part.functionCall?.id) {
        pending.set(part.functionCall.id, part);
      }
    }
  }

  const nonPartialEvents = sessionEvents.filter((event) => !event.partial);
  const pendingIds = new Set(
    getPendingUserInputRequests(nonPartialEvents).map(
      (request) => request.interruptId,
    ),
  );
  for (const event of nonPartialEvents) {
    for (const part of event.content?.parts ?? []) {
      const id = interruptIdOfPart(event, part);
      if (id && pendingIds.has(id)) {
        pending.set(id, part);
      }
    }
  }

  // The task's own parts are not filtered by the scan above, so sweep anything
  // the session has since answered.
  for (const event of nonPartialEvents) {
    for (const part of event.content?.parts ?? []) {
      if (part.functionResponse?.id) {
        pending.delete(part.functionResponse.id);
      }
    }
  }
  return pending;
}

/**
 * The id that answers this part, when the part is a request for user input.
 *
 * Defers to {@link getUserInputRequests} rather than reading `functionCall.id`:
 * the three request kinds do not agree on where the answering id lives (the
 * agent auth flow puts it in `args.function_call_id`), and that helper is where
 * the framework settles it.
 */
function interruptIdOfPart(
  event: AdkEvent,
  part: GenAIPart,
): string | undefined {
  if (!part.functionCall) {
    return undefined;
  }
  const [request] = getUserInputRequests({...event, content: {parts: [part]}});
  return request?.interruptId;
}
