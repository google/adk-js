/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {TaskArtifactUpdateEvent, TaskStatusUpdateEvent} from '@a2a-js/sdk';
import {
  AgentExecutor,
  ExecutionEventBus,
  RequestContext,
} from '@a2a-js/sdk/server';
import type {Content} from '@google/genai';
import {RunConfig} from '../agents/run_config.js';
import {Event as AdkEvent} from '../events/event.js';
import {isRunner, Runner, RunnerConfig} from '../runner/runner.js';
import {Aclosing} from '../utils/context_utils.js';
import {getErrorMessage} from '../utils/error_utils.js';
import {
  assertAllowedContentFileUris,
  assertAllowedInboundUserParts,
  type FileUriPolicy,
  resolveFileUriPolicy,
} from '../utils/file_uri_policy.js';
import {logger} from '../utils/logger.js';
import {
  createTask,
  createTaskFailedEvent,
  createTaskWorkingEvent,
  isTaskArtifactUpdateEvent,
} from './a2a_event.js';
import {
  type AdkEventToA2AEventsConverter,
  convertEventToA2AEvents,
} from './event_converter_utils.js';
import {
  getFinalTaskStatusUpdate,
  getUnansweredRequestEvent,
} from './event_processor_utils.js';
import {createExecutorContext, ExecutorContext} from './executor_context.js';
import {getA2ASessionMetadata} from './metadata_converter_utils.js';
import {
  type A2APartToGenAIPartConverter,
  type GenAIPartToA2APartConverter,
  toA2APart,
  toGenAIPart,
} from './part_converter_utils.js';
import {
  type A2ARequestToAgentRunRequestConverter,
  type AgentRunRequest,
  convertA2ARequestToAgentRunRequest,
  resolveA2aUserId,
} from './request_converter_utils.js';

/**
 * Represents a runner or a configuration for a runner.
 *
 * The executor resolves it one time, on the first request, and reuses the
 * resulting runner: a function is called one time, not one time per request.
 */
export type RunnerOrRunnerConfig =
  | Runner
  | RunnerConfig
  | (() => Runner | RunnerConfig)
  | (() => Promise<Runner | RunnerConfig>);

/**
 * Callback called before execution starts.
 */
export type BeforeExecuteCallback = (
  reqCtx: RequestContext,
  a2aMetadata?: Record<string, unknown>,
) => Promise<void>;

/**
 * Callback called after each A2A event returned by the event converter is ready
 * to publish. Receives the `TaskArtifactUpdateEvent` for artifact updates and
 * `undefined` for other A2A event kinds.
 */
export type AfterEventCallback = (
  ctx: ExecutorContext,
  adkEvent: AdkEvent,
  a2aEvent?: TaskArtifactUpdateEvent,
) => Promise<void>;

/**
 * Callback called after execution resolved into a completed or failed task.
 */
export type AfterExecuteCallback = (
  ctx: ExecutorContext,
  finalA2aEvent: TaskStatusUpdateEvent,
  err?: Error,
) => Promise<void>;

/**
 * Configuration for the Executor.
 */
export interface AgentExecutorConfig {
  runner: RunnerOrRunnerConfig;
  runConfig?: RunConfig;
  beforeExecuteCallback?: BeforeExecuteCallback;
  afterEventCallback?: AfterEventCallback;
  afterExecuteCallback?: AfterExecuteCallback;
  /**
   * Optional custom converter from an A2A `Part` to one or more GenAI `Part`
   * values for incoming requests and paused-task checks.
   */
  a2aPartConverter?: A2APartToGenAIPartConverter;
  /**
   * Optional custom converter from a GenAI `Part` to one or more A2A `Part`
   * values for outgoing artifact and paused-task status updates.
   */
  genAIPartConverter?: GenAIPartToA2APartConverter;
  /**
   * Optional custom converter mapping an A2A `RequestContext` to an
   * {@link AgentRunRequest}.
   */
  requestConverter?: A2ARequestToAgentRunRequestConverter;
  /**
   * Optional custom converter mapping an ADK `Event` to zero or more
   * {@link A2AEvent} values.
   */
  eventConverter?: AdkEventToA2AEventsConverter;
  /**
   * Policy deciding whether inbound `fileData.fileUri` references from A2A
   * callers may reach the runner. Defaults to `denyAllFileUris`.
   *
   * Validation runs before session lookup or creation; disallowed URIs fail
   * the task (`status.state === 'failed'`), including follow-up requests
   * targeting an existing paused (`input-required`) task, rather than
   * substituting a placeholder as `RemoteA2AAgent` does.
   */
  fileUriPolicy?: FileUriPolicy;
}

/**
 * AgentExecutor invokes an ADK agent and translates session events to A2A events.
 */
export class A2AAgentExecutor implements AgentExecutor {
  private runnerPromise?: Promise<Runner>;
  private warnedUnauthenticatedUserName = false;
  private readonly fileUriPolicy: FileUriPolicy;

  constructor(private readonly config: AgentExecutorConfig) {
    this.fileUriPolicy = resolveFileUriPolicy(
      config.fileUriPolicy,
      'A2AAgentExecutor fileUriPolicy',
    );
  }

  async execute(
    ctx: RequestContext,
    eventBus: ExecutionEventBus,
  ): Promise<void> {
    const a2aUserMessage = ctx.userMessage;
    if (!a2aUserMessage) {
      throw new Error('message not provided');
    }

    const adkRunner = await this.resolveRunner();
    let executorContext: ExecutorContext | undefined;
    let runRequest: AgentRunRequest | undefined;
    let coercedNewMessage: Content | undefined;
    let taskPublished = Boolean(ctx.task);

    try {
      const a2aPartConverter = this.config.a2aPartConverter ?? toGenAIPart;
      const genAIPartConverter = this.config.genAIPartConverter ?? toA2APart;
      const requestConverter =
        this.config.requestConverter ?? convertA2ARequestToAgentRunRequest;
      const eventConverter =
        this.config.eventConverter ?? convertEventToA2AEvents;

      runRequest = requestConverter(ctx, a2aPartConverter);
      const userId = requireUserId(runRequest);
      let ignoredUnauthenticatedUserName = false;
      const defaultUserId = resolveA2aUserId(ctx, () => {
        ignoredUnauthenticatedUserName = true;
      });
      if (ignoredUnauthenticatedUserName && userId === defaultUserId) {
        this.warnUnauthenticatedUserNameOnce();
      }

      coercedNewMessage =
        runRequest.newMessage !== undefined
          ? {...runRequest.newMessage, role: 'user'}
          : undefined;
      const genAIUserMessage: Content = coercedNewMessage ?? {
        role: 'user',
        parts: [],
      };
      assertAllowedInboundUserParts(genAIUserMessage);
      await assertAllowedContentFileUris(genAIUserMessage, this.fileUriPolicy, {
        source: 'a2a',
        appName: adkRunner.appName,
        userId,
        ...(runRequest.sessionId ? {sessionId: runRequest.sessionId} : {}),
      });

      const session = await adkRunner.sessionService.getOrCreateSession({
        appName: adkRunner.appName,
        userId,
        ...(runRequest.sessionId ? {sessionId: runRequest.sessionId} : {}),
      });
      const sessionId = session.id;
      const configCustomMetadata = this.config.runConfig?.customMetadata;
      const requestCustomMetadata = runRequest.runConfig?.customMetadata;
      const runConfig: RunConfig = {
        ...this.config.runConfig,
        ...runRequest.runConfig,
        ...(configCustomMetadata || requestCustomMetadata
          ? {
              customMetadata: {
                ...configCustomMetadata,
                ...requestCustomMetadata,
              },
            }
          : {}),
        // Marked remote so the run knows this message came from a peer rather
        // than from the operator: a human-in-the-loop gate is not answerable
        // over A2A unless the deployment opts in.
        remoteDelivered: true,
      };
      const a2aMetadata = runConfig.a2aMetadata;
      executorContext = createExecutorContext({
        session,
        userContent: genAIUserMessage,
        requestContext: ctx,
        a2aMetadata,
      });

      if (this.config.beforeExecuteCallback) {
        await this.config.beforeExecuteCallback(ctx, a2aMetadata);
      }

      const unansweredRequestEvent = getUnansweredRequestEvent({
        taskId: ctx.taskId,
        contextId: ctx.contextId,
        task: ctx.task,
        sessionEvents: session.events,
        genAIContent: genAIUserMessage,
        a2aPartConverter: this.config.a2aPartConverter,
        genAIPartConverter: this.config.genAIPartConverter,
      });
      if (unansweredRequestEvent) {
        await this.publishFinalTaskStatus({
          executorContext,
          eventBus,
          event: {
            ...unansweredRequestEvent,
            metadata: getA2ASessionMetadata(executorContext),
          },
        });

        return;
      }

      if (!taskPublished) {
        eventBus.publish(
          createTask({
            taskId: ctx.taskId,
            contextId: ctx.contextId,
            message: a2aUserMessage,
            metadata: getA2ASessionMetadata(executorContext),
          }),
        );
        taskPublished = true;
      }

      eventBus.publish(
        createTaskWorkingEvent({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          metadata: getA2ASessionMetadata(executorContext),
        }),
      );

      const adkEvents: AdkEvent[] = [];
      const partialArtifactIds = new Map<string, string>();
      for await (const adkEvent of new Aclosing(
        adkRunner.runAsync({
          userId,
          sessionId,
          ...(runRequest.invocationId !== undefined
            ? {invocationId: runRequest.invocationId}
            : {}),
          ...(coercedNewMessage !== undefined
            ? {newMessage: coercedNewMessage}
            : {}),
          ...(runRequest.stateDelta !== undefined
            ? {stateDelta: runRequest.stateDelta}
            : {}),
          runConfig,
        }),
      )) {
        adkEvents.push(adkEvent);

        const a2aEvents = eventConverter({
          adkEvent,
          executorContext,
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          partConverter: genAIPartConverter,
          partialArtifactIds,
        });
        for (const a2aEvent of a2aEvents) {
          await this.config.afterEventCallback?.(
            executorContext,
            adkEvent,
            isTaskArtifactUpdateEvent(a2aEvent) ? a2aEvent : undefined,
          );

          eventBus.publish(a2aEvent);
        }
      }

      await this.publishFinalTaskStatus({
        executorContext,
        eventBus,
        event: getFinalTaskStatusUpdate(adkEvents, executorContext, {
          partConverter: this.config.genAIPartConverter,
        }),
      });
    } catch (e: unknown) {
      const error = e instanceof Error ? e : new Error(getErrorMessage(e));
      const finalContext: ExecutorContext = executorContext ?? {
        userId: runRequest?.userId ? runRequest.userId : resolveA2aUserId(ctx),
        // Leave sessionId empty when requestConverter omitted it (no session was
        // created); only fall back to ctx.contextId when requestConverter threw
        // before returning a request.
        sessionId: runRequest ? (runRequest.sessionId ?? '') : ctx.contextId,
        appName: adkRunner.appName,
        readonlyState: {},
        events: [],
        userContent: coercedNewMessage ?? {
          role: 'user',
          parts: [],
        },
        requestContext: ctx,
        a2aMetadata: {
          ...this.config.runConfig,
          ...runRequest?.runConfig,
        }.a2aMetadata,
      };
      const sessionMetadata = getA2ASessionMetadata(finalContext);

      if (!taskPublished) {
        eventBus.publish(
          createTask({
            taskId: ctx.taskId,
            contextId: ctx.contextId,
            message: a2aUserMessage,
            metadata: sessionMetadata,
          }),
        );
      }

      await this.publishFinalTaskStatus({
        executorContext: finalContext,
        eventBus,
        error,
        event: createTaskFailedEvent({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          error: new Error(`Agent run failed: ${error.message}`),
          metadata: sessionMetadata,
        }),
      });
    }
  }

  // Task cancellation is not supported in this implementation yet.
  async cancelTask(_taskId: string): Promise<void> {
    throw new Error('Task cancellation is not supported yet.');
  }

  /**
   * Resolves the configured runner one time and shares it between requests,
   * concurrent ones included. A failed resolution is not kept, so the next
   * request tries again.
   */
  private resolveRunner(): Promise<Runner> {
    if (!this.runnerPromise) {
      const runnerPromise = getAdkRunner(this.config.runner);
      this.runnerPromise = runnerPromise;
      runnerPromise.catch(() => {
        if (this.runnerPromise === runnerPromise) {
          this.runnerPromise = undefined;
        }
      });
    }

    return this.runnerPromise;
  }

  private warnUnauthenticatedUserNameOnce(): void {
    if (this.warnedUnauthenticatedUserName) {
      return;
    }
    this.warnedUnauthenticatedUserName = true;
    logger.warn(
      'Ignoring the user name of an unauthenticated A2A caller. Requests ' +
        'without an authenticated user run as A2A_USER_<contextId>, so ' +
        'sessions, state, artifacts and memory stored under an unverified ' +
        'name are no longer used.',
    );
  }

  /**
   * Writes the final status event to the queue.
   */
  private async publishFinalTaskStatus({
    executorContext,
    eventBus,
    event,
    error,
  }: {
    executorContext: ExecutorContext;
    eventBus: ExecutionEventBus;
    event: TaskStatusUpdateEvent;
    error?: Error;
  }): Promise<void> {
    try {
      await this.config.afterExecuteCallback?.(executorContext, event, error);
    } catch (e: unknown) {
      logger.error('Error in afterExecuteCallback:', e);
    }

    eventBus.publish(event);
  }
}

function requireUserId(runRequest: AgentRunRequest | undefined): string {
  if (!runRequest?.userId) {
    throw new Error('The A2A request converter returned no userId.');
  }
  return runRequest.userId;
}

/**
 * Resolves the runner from the provided runner or runner config.
 */
async function getAdkRunner(
  runnerOrConfig: RunnerOrRunnerConfig,
): Promise<Runner> {
  if (typeof runnerOrConfig === 'function') {
    const result = await runnerOrConfig();

    return getAdkRunner(result);
  }

  if (isRunner(runnerOrConfig)) {
    return runnerOrConfig;
  }

  return new Runner(runnerOrConfig);
}
