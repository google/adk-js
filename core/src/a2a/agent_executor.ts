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
import {RunConfig} from '../agents/run_config.js';
import {InputValidationError} from '../errors/input_validation_error.js';
import {Event as AdkEvent} from '../events/event.js';
import {isRunner, Runner, RunnerConfig} from '../runner/runner.js';
import {Session} from '../sessions/session.js';
import {Aclosing} from '../utils/context_utils.js';
import {randomUUID} from '../utils/env_aware_utils.js';
import {getErrorMessage} from '../utils/error_utils.js';
import {
  assertAllowedContentFileUris,
  denyAllFileUris,
  type FileUriPolicy,
} from '../utils/file_uri_policy.js';
import {logger} from '../utils/logger.js';
import {
  createTask,
  createTaskArtifactUpdateEvent,
  createTaskFailedEvent,
  createTaskWorkingEvent,
} from './a2a_event.js';
import {
  getFinalTaskStatusUpdate,
  getUnansweredRequestEvent,
} from './event_processor_utils.js';
import {createExecutorContext, ExecutorContext} from './executor_context.js';
import {
  getA2AEventMetadata,
  getA2ASessionMetadata,
} from './metadata_converter_utils.js';
import {
  type A2APartToGenAIPartConverter,
  type GenAIPartToA2APartConverter,
  toA2AParts,
  toGenAIContent,
} from './part_converter_utils.js';
import {getA2aRequestMetadata} from './request_metadata.js';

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
 * Callback called after an ADK event is converted to an A2A event.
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
   * Policy controlling which caller-supplied `fileData.fileUri` values (from
   * incoming A2A `FilePart` URIs, `DataPart` function responses, or a custom
   * `a2aPartConverter`) may be forwarded to the runner. Defaults to
   * {@link denyAllFileUris}.
   */
  fileUriPolicy?: FileUriPolicy;
}

/**
 * AgentExecutor invokes an ADK agent and translates session events to A2A events.
 */
export class A2AAgentExecutor implements AgentExecutor {
  private readonly fileUriPolicy: FileUriPolicy;
  private runnerPromise?: Promise<Runner>;
  private warnedUnauthenticatedUserName = false;

  constructor(private readonly config: AgentExecutorConfig) {
    if (
      config.fileUriPolicy !== undefined &&
      typeof config.fileUriPolicy !== 'function'
    ) {
      throw new TypeError(
        'A2AAgentExecutor: fileUriPolicy must be a function.',
      );
    }
    this.fileUriPolicy = config.fileUriPolicy ?? denyAllFileUris;
  }

  async execute(
    ctx: RequestContext,
    eventBus: ExecutionEventBus,
  ): Promise<void> {
    const a2aUserMessage = ctx.userMessage;
    if (!a2aUserMessage) {
      throw new Error('message not provided');
    }

    const userId = resolveA2aUserId(ctx, () =>
      this.warnUnauthenticatedUserNameOnce(),
    );
    const sessionId = ctx.contextId;
    const adkRunner = await this.resolveRunner();
    const existingSession = await adkRunner.sessionService.getSession({
      appName: adkRunner.appName,
      userId,
      sessionId,
    });
    let session: Session = existingSession ?? {
      id: sessionId,
      appName: adkRunner.appName,
      userId,
      state: {},
      events: [],
      lastUpdateTime: 0,
    };
    const a2aMetadata = getA2aRequestMetadata(ctx);
    const executorContext = createExecutorContext({
      session,
      userContent: {
        role: a2aUserMessage.role === 'user' ? 'user' : 'model',
        parts: [],
      },
      requestContext: ctx,
      a2aMetadata,
    });
    let taskPublished = Boolean(ctx.task);

    try {
      const genAIUserMessage = toGenAIContent(
        a2aUserMessage,
        this.config.a2aPartConverter,
      );
      executorContext.userContent = genAIUserMessage;

      await assertAllowedContentFileUris(genAIUserMessage, this.fileUriPolicy, {
        source: 'a2a',
        appName: adkRunner.appName,
        userId,
        sessionId,
      });

      if (!existingSession) {
        try {
          session = await adkRunner.sessionService.createSession({
            appName: adkRunner.appName,
            userId,
            sessionId,
          });
        } catch (createError: unknown) {
          let racedSession: Session | undefined;
          try {
            racedSession = await adkRunner.sessionService.getSession({
              appName: adkRunner.appName,
              userId,
              sessionId,
            });
          } catch {
            throw createError;
          }
          if (!racedSession) {
            throw createError;
          }
          session = racedSession;
        }
        executorContext.appName = session.appName;
        executorContext.userId = session.userId;
        executorContext.sessionId = session.id;
        executorContext.readonlyState = session.state;
        executorContext.events = session.events;
      }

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

      if (!ctx.task) {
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
          newMessage: genAIUserMessage,
          // Marked remote so the run knows this message came from a peer rather
          // than from the operator: a human-in-the-loop gate is not answerable
          // over A2A unless the deployment opts in.
          runConfig: {
            ...this.config.runConfig,
            remoteDelivered: true,
            ...(a2aMetadata ? {a2aMetadata} : {}),
          },
        }),
      )) {
        adkEvents.push(adkEvent);

        const a2aEvent = convertAdkEventToA2AEvent({
          adkEvent,
          executorContext,
          partialArtifactIds,
          partConverter: this.config.genAIPartConverter,
        });
        if (!a2aEvent) {
          continue;
        }

        await this.config.afterEventCallback?.(
          executorContext,
          adkEvent,
          a2aEvent,
        );

        eventBus.publish(a2aEvent);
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

      if (e instanceof InputValidationError && !taskPublished) {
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

      await this.publishFinalTaskStatus({
        executorContext,
        eventBus,
        error,
        event: createTaskFailedEvent({
          taskId: ctx.taskId,
          contextId: ctx.contextId,
          error: new Error(`Agent run failed: ${error.message}`),
          metadata: getA2ASessionMetadata(executorContext),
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

function convertAdkEventToA2AEvent({
  adkEvent,
  executorContext,
  partialArtifactIds,
  partConverter,
}: {
  adkEvent: AdkEvent;
  executorContext: ExecutorContext;
  partialArtifactIds: Map<string, string>;
  partConverter?: GenAIPartToA2APartConverter;
}): TaskArtifactUpdateEvent | undefined {
  const a2aParts = toA2AParts(
    adkEvent.content?.parts,
    adkEvent.longRunningToolIds,
    partConverter,
  );
  if (a2aParts.length === 0) {
    return undefined;
  }

  const author = adkEvent.author ?? '';
  const artifactId = partialArtifactIds.get(author) ?? randomUUID();

  const a2aEvent = createTaskArtifactUpdateEvent({
    taskId: executorContext.requestContext.taskId,
    contextId: executorContext.requestContext.contextId,
    artifactId,
    parts: a2aParts,
    metadata: getA2AEventMetadata(adkEvent, executorContext),
    append: adkEvent.partial,
    lastChunk: !adkEvent.partial,
  });

  if (adkEvent.partial) {
    partialArtifactIds.set(author, artifactId);
  } else {
    partialArtifactIds.delete(author);
  }

  return a2aEvent;
}

/**
 * Returns the ADK user ID to run this request as.
 *
 * The user ID scopes the session, `user:`-prefixed state, artifacts and
 * memory, so it is taken only from a principal the A2A server authenticated.
 * The name on an unauthenticated principal is a claim the caller made rather
 * than one the server checked, so it is ignored and the conversation is used as
 * an anonymous identity instead.
 *
 * @param ctx The A2A request context.
 * @param onIgnoredUserName Called when the caller is unauthenticated but
 *     carries a user name that was ignored.
 */
export function resolveA2aUserId(
  ctx: RequestContext,
  onIgnoredUserName?: () => void,
): string {
  const user = ctx.context?.user;
  if (user && user.userName) {
    if (user.isAuthenticated) {
      return user.userName;
    }
    onIgnoredUserName?.();
  }

  return `A2A_USER_${ctx.contextId}`;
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
