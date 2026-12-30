/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Content,
  createPartFromText,
  createUserContent,
  type FunctionResponse,
  Modality,
  Part,
} from '@google/genai';
import {isEqual} from 'lodash-es';

import {BaseAgent, isBaseAgent} from '../agents/base_agent.js';
import {
  type ContextCacheConfig,
  createContextCacheConfig,
  type ResolvedContextCacheConfig,
} from '../agents/context_cache_config.js';
import {
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
  reservedFunctionCallName,
} from '../agents/framework_function_calls.js';
import {
  findEventByFunctionCallId,
  findMatchingFunctionCall,
  getConflictingFunctionResponseAuthors,
} from '../agents/functions.js';
import {
  InvocationContext,
  newInvocationContextId,
  requireAgent,
} from '../agents/invocation_context.js';
import {LiveRequestQueue} from '../agents/live_request_queue.js';
import {isLlmAgent} from '../agents/llm_agent.js';
import {filterRewoundEvents} from '../agents/processors/content_processor_utils.js';
import {
  createRunConfig,
  hasAudioOutputModality,
  RunConfig,
} from '../agents/run_config.js';
import {App} from '../apps/app.js';
import {runCompactionForSlidingWindowConfig} from '../apps/compaction.js';
import {
  createEventsCompactionConfig,
  type EventsCompactionConfig,
} from '../apps/events_compaction_config.js';
import {ResumabilityConfig} from '../apps/resumability_config.js';
import {BaseArtifactService} from '../artifacts/base_artifact_service.js';
import {ScopedArtifactService} from '../artifacts/scoped_artifact_service.js';
import {
  isSessionArtifactService,
  SessionArtifactService,
} from '../artifacts/session_artifact_service.js';

import {BaseCredentialService} from '../auth/credential_service/base_credential_service.js';
import type {BaseCodeExecutor} from '../code_executors/base_code_executor.js';
import {
  BuiltInCodeExecutor,
  isBuiltInCodeExecutor,
} from '../code_executors/built_in_code_executor.js';
import {AlreadyExistsError} from '../errors/already_exists_error.js';
import {InputValidationError} from '../errors/input_validation_error.js';
import {InvocationNotFoundError} from '../errors/invocation_not_found_error.js';
import {SessionNotFoundError} from '../errors/session_not_found_error.js';
import {buildAbortEvents, isAbortEvent} from '../events/abort_events.js';
import {
  createEvent,
  Event,
  getFunctionCalls,
  getFunctionResponses,
  isContentlessUserEvent,
} from '../events/event.js';
import {createEventActions} from '../events/event_actions.js';
import {
  internalMetadata,
  withoutInternalMetadata,
} from '../events/internal_metadata.js';
import {BaseMemoryService} from '../memory/base_memory_service.js';
import {BasePlugin} from '../plugins/base_plugin.js';
import {PluginManager} from '../plugins/plugin_manager.js';
import {BaseSessionService} from '../sessions/base_session_service.js';
import {
  formatDroppedKeysPreview,
  isInternalStateKey,
  isProtoStateKey,
} from '../sessions/internal_state.js';
import {Session} from '../sessions/session.js';
import {isStaleSessionError} from '../sessions/stale_session_error.js';
import {recordInvocation} from '../telemetry/api/instrumentation.js';
import {BaseToolset, isBaseToolset} from '../tools/base_toolset.js';
import {Aclosing} from '../utils/context_utils.js';
import {printEvent} from '../utils/debug_output.js';
import {
  formatError,
  isInvocationCancellation,
  toError,
} from '../utils/error_utils.js';
import {assertAllowedInboundUserParts} from '../utils/file_uri_policy.js';
import {logger} from '../utils/logger.js';
import {isGemini2OrAbove} from '../utils/model_name.js';
import {stringifyWithRedactedInlineData} from '../utils/redact_inline_data.js';
import type {BaseNode} from '../workflow/base_node.js';
import {branchPathFromString} from '../workflow/branch_path.js';
import type {RunnableNode} from '../workflow/graph.js';
import {isParallelWorker, isWorkflow} from '../workflow/index.js';
import {
  asRunnableRoot,
  RunnableRoot,
  runNodeAsInvocation,
} from '../workflow/run_node_as_invocation.js';
import {nodeNameFromPath} from '../workflow/utils/rehydration_utils.js';
import {
  computeArtifactDeltaForRewind,
  computeStateDeltaForRewind,
} from './rewind_utils.js';

const FALLBACK_ASYNC_DISPOSE_SYMBOL = Symbol.for('Symbol.asyncDispose');

const ASYNC_DISPOSE_SYMBOL: typeof Symbol.asyncDispose =
  typeof Symbol.asyncDispose === 'symbol'
    ? Symbol.asyncDispose
    : (FALLBACK_ASYNC_DISPOSE_SYMBOL as typeof Symbol.asyncDispose);

const TOOLSET_CLEANUP_TIMEOUT_MS = 10_000;

const TOOLSET_CLEANUP_TIMEOUT_SYMBOL = Symbol(
  'google.adk.runner.toolsetCleanupTimeout',
);

const DEFAULT_DEBUG_USER_ID = 'debug_user_id';
const DEFAULT_DEBUG_SESSION_ID = 'debug_session_id';

/**
 * The configuration parameters for the Runner.
 */
export interface RunnerConfig {
  /**
   * The application object. If provided, `appName`, `agent`, `plugins`,
   * `contextCacheConfig`, `eventsCompactionConfig`, and `resumabilityConfig`
   * will default from this app.
   */
  app?: App;

  /**
   * The application name. Required if `app` is not provided.
   */
  appName?: string;

  /**
   * The agent or workflow to run. Required if `app` is not provided.
   *
   * A bare node — a `Workflow`, most usefully — is accepted as the root and
   * driven directly, so a graph does not have to be wrapped by hand to be run.
   * The accepted set is the one an edge takes: any other node-like value
   * becomes the single node of a one-node workflow.
   */
  agent?: RunnableNode;

  /**
   * An optional list of plugins to apply globally across all agents.
   */
  plugins?: BasePlugin[];

  /**
   * An optional service for storing and retrieving artifacts.
   */
  artifactService?: BaseArtifactService | SessionArtifactService;

  /**
   * The service for managing sessions.
   */
  sessionService: BaseSessionService;

  /**
   * An optional service for storing and querying agent memory.
   */
  memoryService?: BaseMemoryService;

  /**
   * An optional service for managing authentication credentials.
   */
  credentialService?: BaseCredentialService;

  /**
   * An optional resumability configuration applied to the runner.
   */
  resumabilityConfig?: ResumabilityConfig;

  /**
   * An optional context cache configuration applied to LLM agents in the runner.
   */
  contextCacheConfig?: ContextCacheConfig;

  /**
   * An optional sliding-window event compaction configuration applied after
   * invocations complete.
   */
  eventsCompactionConfig?: EventsCompactionConfig;

  /**
   * Whether to create the session when `runAsync` is given a session id that
   * does not exist. Defaults to `false`, which reports the missing session as
   * an error instead.
   *
   * Enabling this trades a loud failure for a silent one: a caller that
   * mistypes a session id gets a new empty conversation rather than an error.
   * Turn it on only where the session id is a key the caller owns and a first
   * use is expected to create it.
   */
  autoCreateSession?: boolean;

  /**
   * Timeout in milliseconds for closing registered plugins in
   * {@link Runner.close} (forwarded to {@link PluginManagerOptions.closeTimeoutMs};
   * defaults to `5000`, maximum `2147483647`).
   */
  pluginCloseTimeoutMs?: number;
}

/**
 * Parameters for {@link Runner.rewindAsync}.
 */
export interface RewindAsyncParams {
  /** The user ID of the session to rewind. */
  readonly userId: string;
  /** The ID of the session to rewind. */
  readonly sessionId: string;
  /** The invocation ID to rewind the session to before. */
  readonly rewindBeforeInvocationId: string;
}

/**
 * Options for {@link Runner.runDebug}.
 */
export interface RunDebugOptions {
  /** User identifier for the debug session. Defaults to `'debug_user_id'`. */
  readonly userId?: string;
  /** Session identifier for conversation persistence. Defaults to `'debug_session_id'`. */
  readonly sessionId?: string;
  /** Optional {@link RunConfig} forwarded to each {@link Runner.runAsync} call. */
  readonly runConfig?: RunConfig;
  /** When `true`, suppresses printed session status, prompt, and event output. Defaults to `false`. */
  readonly quiet?: boolean;
  /** When `true`, prints tool calls, tool responses, thoughts, and non-text parts. Defaults to `false`. */
  readonly verbose?: boolean;
  /** Optional signal to abort the debug run between messages and inside each turn. */
  readonly abortSignal?: AbortSignal;
}

/**
 * A unique symbol to identify ADK agent classes.
 * Defined once and shared by all Runner instances.
 */
const RUNNER_SIGNATURE_SYMBOL = Symbol.for('google.adk.runner');

/**
 * Type guard to check if an object is an instance of Runner.
 * @param obj The object to check.
 * @returns True if the object is an instance of Runner, false otherwise.
 */
export function isRunner(obj: unknown): obj is Runner {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    RUNNER_SIGNATURE_SYMBOL in obj &&
    obj[RUNNER_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Orchestrates agent execution for a given application.
 *
 * The Runner manages the full lifecycle of an agent invocation: it loads the
 * session, invokes plugin callbacks, runs the root agent, and yields the
 * resulting events. Use {@link InMemoryRunner} for quick prototyping without
 * external services.
 *
 * Example:
 * ```typescript
 * const runner = new Runner({
 *   appName: 'my_app',
 *   agent: myAgent,
 *   sessionService: new InMemorySessionService(),
 * });
 *
 * for await (const event of runner.runAsync({
 *   userId: 'user1',
 *   sessionId: 'session1',
 *   newMessage: {parts: [{text: 'Hello'}]},
 * })) {
 *   console.log(event);
 * }
 * ```
 */
export class Runner implements AsyncDisposable {
  readonly [RUNNER_SIGNATURE_SYMBOL] = true;
  readonly appName: string;
  /**
   * The root being run: an agent, or a bare node (a `Workflow`) that the
   * runner drives directly.
   */
  readonly agent: RunnableRoot;
  readonly pluginManager: PluginManager;
  readonly artifactService?: BaseArtifactService | SessionArtifactService;
  readonly sessionService: BaseSessionService;
  readonly memoryService?: BaseMemoryService;
  readonly credentialService?: BaseCredentialService;
  readonly resumabilityConfig?: ResumabilityConfig;
  /** Context cache configuration applied to LLM agents in the runner. */
  readonly contextCacheConfig?: ResolvedContextCacheConfig;
  /** Sliding-window event compaction configuration applied after invocations complete. */
  readonly eventsCompactionConfig?: EventsCompactionConfig;
  readonly autoCreateSession: boolean;
  private hasWarnedSaveInputBlobsAsArtifacts = false;

  /**
   * Creates a new Runner instance.
   *
   * @param input The configuration for the runner.
   */
  constructor(input: RunnerConfig) {
    const appName = input.appName ?? input.app?.name;
    const agent = input.app?.rootAgent ?? input.agent;
    if (!agent) {
      throw new Error(
        'agent must be provided in runner constructor (or via app.rootAgent)',
      );
    }
    this.appName = appName!;
    // A workflow is kept as itself rather than wrapped: the runner drives a
    // node directly (see `runRoot`), so there is no agent to manufacture.
    this.agent = asRunnableRoot(agent);
    const appPlugins = input.app?.plugins ?? [];
    const configPlugins = input.plugins ?? [];
    this.pluginManager = new PluginManager(
      [...appPlugins, ...configPlugins],
      input.pluginCloseTimeoutMs !== undefined
        ? {closeTimeoutMs: input.pluginCloseTimeoutMs}
        : undefined,
    );
    this.artifactService = input.artifactService;
    this.sessionService = input.sessionService;
    this.memoryService = input.memoryService;
    this.credentialService = input.credentialService;
    this.resumabilityConfig =
      input.app?.resumabilityConfig ?? input.resumabilityConfig;
    const rawContextCacheConfig =
      input.app?.contextCacheConfig ?? input.contextCacheConfig;
    this.contextCacheConfig =
      rawContextCacheConfig !== undefined
        ? createContextCacheConfig(rawContextCacheConfig)
        : undefined;
    const rawEventsCompactionConfig =
      input.app?.eventsCompactionConfig ?? input.eventsCompactionConfig;
    this.eventsCompactionConfig =
      rawEventsCompactionConfig !== undefined
        ? createEventsCompactionConfig(rawEventsCompactionConfig)
        : undefined;
    this.autoCreateSession = input.autoCreateSession ?? false;
  }

  /**
   * Looks the session up, creating it first when `autoCreateSession` is set.
   *
   * A runner with no `appName` cannot address a session, so it falls through to
   * the plain lookup rather than creating one under an undefined app name.
   */
  private async resolveSession(
    userId: string,
    sessionId: string,
  ): Promise<Session | undefined> {
    const key = {appName: this.appName, userId, sessionId};
    if (this.autoCreateSession && this.appName) {
      return this.sessionService.getOrCreateSession(key);
    }
    return this.sessionService.getSession(key);
  }

  /**
   * Runs the agent with a new, ephemeral session.
   *
   * @param params.userId The user ID of the session.
   * @param params.newMessage A new message to append to the session.
   * @param params.stateDelta An optional state delta to apply to the session.
   * @param params.runConfig The run config for the agent.
   * @yields The Events generated by the agent.
   */
  async *runEphemeral(params: {
    userId: string;
    newMessage: Content;
    stateDelta?: Record<string, unknown>;
    runConfig?: RunConfig;
    customMetadata?: Record<string, unknown>;
  }): AsyncGenerator<Event, void, undefined> {
    const session = await this.sessionService.createSession({
      appName: this.appName,
      userId: params.userId,
    });
    const sessionId = session.id;

    try {
      yield* this.runAsyncInternal(
        {
          userId: params.userId,
          sessionId,
          newMessage: params.newMessage,
          stateDelta: params.stateDelta,
          runConfig: params.runConfig,
          customMetadata: params.customMetadata,
        },
        false,
      );
    } finally {
      await this.sessionService.deleteSession({
        appName: this.appName,
        userId: params.userId,
        sessionId,
      });
    }
  }

  /**
   * Runs the agent with the given message or resumes a paused invocation, and
   * returns an async generator of events.
   *
   * When `eventsCompactionConfig` is configured, post-invocation sliding-window
   * event compaction finishes before the async generator completes.
   *
   * @param params.userId The user ID of the session.
   * @param params.sessionId The session ID of the session.
   * @param params.invocationId Optional invocation ID to resume a paused
   *     resumable invocation, or to tag a new turn when resumability is
   *     disabled. When resumability is enabled, passing `invocationId` enters
   *     resumption and requires a non-empty session. For workflow roots, pass
   *     it without `newMessage` to continue a run that stopped before it
   *     finished; nodes with a stored output are not executed again. With
   *     `newMessage` it is ignored, and a new run starts.
   * @param params.newMessage Optional new message to append to the session.
   *     Required unless resuming an invocation by `invocationId`.
   * @param params.stateDelta An optional state delta to apply to the session.
   * @param params.runConfig The run config for the agent.
   * @param params.abortSignal Optional signal to abort the run.
   * @param params.customMetadata Optional metadata attached to the user event.
   * @yields The events generated by the agent.
   */
  // TODO - b/425992518: user, sessionId, and runConfig can be internalized.
  async *runAsync(params: {
    userId: string;
    sessionId: string;
    invocationId?: string;
    newMessage?: Content;
    stateDelta?: Record<string, unknown>;
    runConfig?: RunConfig;
    abortSignal?: AbortSignal;
    customMetadata?: Record<string, unknown>;
  }): AsyncGenerator<Event, void, undefined> {
    yield* this.runAsyncInternal(params, true);
  }

  /**
   * Rewinds the session to the state and artifacts before the specified
   * invocation.
   *
   * @param params The user, session, and target invocation identifiers.
   * @throws {SessionNotFoundError} If the session does not exist.
   * @throws {InvocationNotFoundError} If `rewindBeforeInvocationId` is empty or
   *     does not match an active (non-rewound) invocation in the session
   *     history.
   */
  async rewindAsync({
    userId,
    sessionId,
    rewindBeforeInvocationId,
  }: RewindAsyncParams): Promise<void> {
    if (!this.appName) {
      throw new Error(
        'Session lookup failed: appName must be provided in runner constructor (or via app.name)',
      );
    }

    // Read directly via getSession rather than resolveSession so a failed
    // rewind never creates an orphan session when autoCreateSession is true.
    const session = await this.sessionService.getSession({
      appName: this.appName,
      userId,
      sessionId,
    });
    if (!session) {
      throw new SessionNotFoundError(
        `Session not found: ${sessionId} (appName=${this.appName}, userId=${userId})`,
      );
    }

    const activeEvents = filterRewoundEvents(session.events);
    const hasActiveTarget =
      rewindBeforeInvocationId !== '' &&
      activeEvents.some(
        (event) => event.invocationId === rewindBeforeInvocationId,
      );
    const rewindEventIndex = hasActiveTarget
      ? session.events.findIndex(
          (event) => event.invocationId === rewindBeforeInvocationId,
        )
      : -1;
    if (rewindEventIndex === -1) {
      throw new InvocationNotFoundError(
        `Invocation ID not found: ${rewindBeforeInvocationId}`,
      );
    }

    const stateDelta = computeStateDeltaForRewind(session, rewindEventIndex);
    const artifactDelta = await computeArtifactDeltaForRewind({
      session,
      rewindEventIndex,
      artifactService: this.artifactService,
      appName: this.appName,
    });

    const rewindEvent = createEvent({
      invocationId: newInvocationContextId(),
      author: 'user',
      actions: createEventActions({
        rewindBeforeInvocationId,
        stateDelta,
        artifactDelta,
      }),
    });

    logger.debug(
      `Rewinding session ${session.id} before invocation ${rewindBeforeInvocationId} (rewindEventId=${rewindEvent.id}, stateDeltaKeys=${Object.keys(stateDelta).length}, artifactDeltaKeys=${Object.keys(artifactDelta).length})`,
    );

    await this.sessionService.appendEvent({session, event: rewindEvent});
  }

  /**
   * Debug helper for quick agent experimentation and multi-turn testing.
   *
   * Reuses or creates the target debug session, sends each user message in
   * sequence through {@link Runner.runAsync}, optionally prints streamed
   * {@link Event} output, and returns all collected events. Intended for local
   * debugging and experimentation; use {@link Runner.runAsync} directly in
   * production applications.
   *
   * @param userMessages A single prompt or an array of prompts to send in order.
   * @param options Optional session identifiers, output flags, run config, and
   *     abort signal.
   * @returns All {@link Event} values emitted across the debug turns.
   * @throws {Error} If `appName` is missing or session lookup/creation fails.
   */
  async runDebug(
    userMessages: string | readonly string[],
    options: RunDebugOptions = {},
  ): Promise<Event[]> {
    if (!this.appName) {
      throw new Error(
        'Session lookup failed: appName must be provided in runner constructor (or via app.name)',
      );
    }

    const messages =
      typeof userMessages === 'string' ? [userMessages] : [...userMessages];

    const userId = options.userId ?? DEFAULT_DEBUG_USER_ID;
    const sessionId = options.sessionId ?? DEFAULT_DEBUG_SESSION_ID;
    const quiet = options.quiet ?? false;
    const verbose = options.verbose ?? false;
    const {runConfig, abortSignal} = options;
    const collectedEvents: Event[] = [];

    let session = await this.sessionService.getSession({
      appName: this.appName,
      userId,
      sessionId,
    });

    let createdNewSession = false;
    if (!session) {
      try {
        session = await this.sessionService.createSession({
          appName: this.appName,
          userId,
          sessionId,
        });
        createdNewSession = true;
      } catch (error: unknown) {
        if (!(error instanceof AlreadyExistsError)) {
          throw error;
        }
        session = await this.sessionService.getSession({
          appName: this.appName,
          userId,
          sessionId,
        });
        if (!session) {
          throw error;
        }
      }
    }

    if (!quiet) {
      console.log(
        createdNewSession
          ? `Created new session: ${session.id}`
          : `Continue session: ${session.id}`,
      );
    }

    for (const message of messages) {
      if (abortSignal?.aborted) {
        break;
      }

      if (!quiet) {
        console.log(`User > ${message}`);
      }

      for await (const event of new Aclosing(
        this.runAsync({
          userId,
          sessionId: session.id,
          newMessage: createUserContent(createPartFromText(message)),
          ...(runConfig !== undefined ? {runConfig} : {}),
          ...(abortSignal !== undefined ? {abortSignal} : {}),
        }),
      )) {
        if (!quiet) {
          printEvent(event, {verbose});
        }
        collectedEvents.push(event);
      }
    }

    return collectedEvents;
  }

  private async *runAsyncInternal(
    params: {
      userId: string;
      sessionId: string;
      invocationId?: string;
      newMessage?: Content;
      stateDelta?: Record<string, unknown>;
      runConfig?: RunConfig;
      abortSignal?: AbortSignal;
      customMetadata?: Record<string, unknown>;
    },
    runCompaction: boolean,
  ): AsyncGenerator<Event, void, undefined> {
    const {userId, sessionId, stateDelta} = params;
    const runConfig = createRunConfig(params.runConfig);
    const newMessage =
      params.newMessage != null
        ? normalizeInboundUserMessage(params.newMessage)
        : undefined;

    // =========================================================================
    // Setup the session and invocation context
    // =========================================================================
    const runnerCtx = this;
    try {
      yield* recordInvocation(
        {entrypoint: this.agent, sessionId, runConfig},
        async function* () {
          const session = await runnerCtx.resolveSession(userId, sessionId);

          if (params.abortSignal?.aborted) {
            return;
          }

          if (!session) {
            if (!runnerCtx.appName) {
              throw new Error(
                `Session lookup failed: appName must be provided in runner constructor (or via app.name)`,
              );
            }
            throw new SessionNotFoundError(
              `Session not found: ${sessionId} (appName=${runnerCtx.appName}, userId=${userId})`,
            );
          }

          let invocationId = params.invocationId;
          if (!invocationId && !newMessage) {
            throw new Error(
              'Running an agent requires either a newMessage or an ' +
                'invocationId to resume a previous invocation. ' +
                `Session: ${sessionId}, User: ${userId}`,
            );
          }

          const isResumable = Boolean(
            runnerCtx.resumabilityConfig?.isResumable,
          );
          let invocationContext: InvocationContext | undefined;
          let isResumed = false;

          if (!isBaseAgent(runnerCtx.agent)) {
            if (!newMessage) {
              if (!invocationId) {
                throw new Error(
                  'Running a workflow requires either a newMessage or an ' +
                    'invocationId to resume. ' +
                    `Session: ${sessionId}, User: ${userId}`,
                );
              }
              // Continue a run that stopped before it finished, e.g. because
              // the process was killed. Keeping its invocationId keeps its
              // events in `eventsForCurrentRun`, so nodes with a stored result
              // are not executed again.
              assertLatestWorkflowRun(session.events, invocationId);
              invocationContext =
                await runnerCtx.setupContextForResumedInvocation({
                  session,
                  userId,
                  sessionId,
                  invocationId,
                  runConfig,
                  stateDelta,
                  abortSignal: params.abortSignal,
                  customMetadata: params.customMetadata,
                });
            } else {
              if (invocationId) {
                logger.warn(
                  `Provided invocationId ${invocationId} is ignored for workflow roots; generating a fresh invocationId.`,
                );
              }
              // A new message starts a new turn, and `eventsForCurrentRun`
              // delimits runs by per-turn invocationId; reusing a
              // caller-supplied or inferred one would merge the turn into an
              // earlier run and replay its finished outputs.
              invocationContext = await runnerCtx.setupContextForNewInvocation({
                session,
                userId,
                sessionId,
                newMessage,
                runConfig,
                stateDelta,
                abortSignal: params.abortSignal,
                customMetadata: params.customMetadata,
              });
            }
          } else if (!isResumable) {
            if (!newMessage) {
              throw new Error(
                'Running an agent requires a newMessage or a resumable app. ' +
                  `Session: ${sessionId}, User: ${userId}`,
              );
            }
            const resolvedInvocationId =
              resolveInvocationIdFromFunctionResponses({
                session,
                newMessage,
                strict: false,
              });
            if (resolvedInvocationId !== undefined) {
              if (invocationId && invocationId !== resolvedInvocationId) {
                logger.warn(
                  `Provided invocationId ${invocationId} is ignored because newMessage has a function response with invocationId ${resolvedInvocationId}.`,
                );
              }
              invocationId = resolvedInvocationId;
            }
            invocationContext = await runnerCtx.setupContextForNewInvocation({
              session,
              userId,
              sessionId,
              newMessage,
              runConfig,
              invocationId,
              stateDelta,
              abortSignal: params.abortSignal,
              customMetadata: params.customMetadata,
            });
          } else {
            invocationId = resolveInvocationId({
              session,
              newMessage,
              invocationId,
            });
            if (!invocationId) {
              if (!newMessage) {
                throw new Error(
                  'A newMessage is required when no invocation can be resumed.',
                );
              }
              invocationContext = await runnerCtx.setupContextForNewInvocation({
                session,
                userId,
                sessionId,
                newMessage,
                runConfig,
                stateDelta,
                abortSignal: params.abortSignal,
                customMetadata: params.customMetadata,
              });
            } else {
              invocationContext =
                await runnerCtx.setupContextForResumedInvocation({
                  session,
                  userId,
                  sessionId,
                  newMessage,
                  invocationId,
                  runConfig,
                  stateDelta,
                  abortSignal: params.abortSignal,
                  customMetadata: params.customMetadata,
                });
              isResumed = true;
            }
          }

          if (!invocationContext) {
            return;
          }

          const resolvedContext = invocationContext;
          if (isResumed) {
            const activeAgentName = resolvedContext.agent?.name;
            if (
              activeAgentName &&
              Object.hasOwn(resolvedContext.endOfAgents, activeAgentName) &&
              resolvedContext.endOfAgents[activeAgentName]
            ) {
              return;
            }
          }

          // =========================================================================
          // Run the agent with the plugins (aka hooks to apply in the lifecycle)
          // =========================================================================
          yield* runnerCtx.runWithPluginLifecycle({
            invocationContext: resolvedContext,
            execute: () => runnerCtx.runAsyncWithPlugins(resolvedContext),
            runCompaction,
          });
        },
      );
    } finally {
      await cleanupToolsets(collectToolsets(this.agent));
    }
  }

  private createInvocationContext(params: {
    session: Session;
    userId: string;
    sessionId: string;
    runConfig: RunConfig;
    invocationId?: string;
    userContent?: Content;
    abortSignal?: AbortSignal;
  }): InvocationContext {
    const {session, userId, sessionId, runConfig, userContent, abortSignal} =
      params;
    let codeExecutor: BaseCodeExecutor | undefined;
    if (runConfig.supportCfc && isLlmAgent(this.agent)) {
      const configured = this.agent.configuredModel;
      const modelName =
        typeof configured === 'string'
          ? configured
          : (configured?.model ?? this.agent.canonicalModel.model);
      if (!isGemini2OrAbove(modelName)) {
        throw new Error(
          `CFC is not supported for model: ${modelName} in agent: ${this.agent.name}`,
        );
      }

      if (!isBuiltInCodeExecutor(this.agent.codeExecutor)) {
        codeExecutor = new BuiltInCodeExecutor();
      }
    }

    return new InvocationContext({
      artifactService: this.artifactService
        ? isSessionArtifactService(this.artifactService)
          ? this.artifactService
          : new ScopedArtifactService(
              this.artifactService,
              this.appName,
              userId,
              sessionId,
            )
        : undefined,
      sessionService: this.sessionService,
      memoryService: this.memoryService,
      credentialService: this.credentialService,
      invocationId: params.invocationId || newInvocationContextId(),
      agent: isBaseAgent(this.agent) ? this.agent : undefined,
      session,
      userContent,
      runConfig,
      a2aMetadata: runConfig.a2aMetadata,
      pluginManager: this.pluginManager,
      abortSignal,
      resumabilityConfig: this.resumabilityConfig,
      contextCacheConfig: this.contextCacheConfig,
      eventsCompactionConfig: this.eventsCompactionConfig,
      ...(codeExecutor ? {codeExecutor} : {}),
    });
  }

  private async appendNewMessageToSession(params: {
    newMessage: Content;
    invocationContext: InvocationContext;
    runConfig: RunConfig;
    stateDelta?: Record<string, unknown>;
    customMetadata?: Record<string, unknown>;
  }): Promise<void> {
    const {invocationContext, runConfig, stateDelta, customMetadata} = params;
    let message = params.newMessage;

    if (!message.parts?.length) {
      throw new Error('No parts in the newMessage.');
    }

    // Directly saves the artifacts (if applicable) in the user message and
    // replaces the artifact data with a file name placeholder.
    if (
      invocationContext.artifactService &&
      runConfig.saveInputBlobsAsArtifacts
    ) {
      if (!this.hasWarnedSaveInputBlobsAsArtifacts) {
        this.hasWarnedSaveInputBlobsAsArtifacts = true;
        logger.warn(
          "The 'saveInputBlobsAsArtifacts' option in RunConfig is deprecated. Use SaveFilesAsArtifactsPlugin instead for better control and flexibility.",
        );
      }
      message = await this.saveArtifacts(
        invocationContext.artifactService,
        invocationContext.invocationId,
        message,
      );
      if (invocationContext.abortSignal?.aborted) {
        return;
      }
    }

    const sanitizedStateDelta = sanitizeCallerStateDelta(stateDelta);
    const event = createEvent({
      invocationId: invocationContext.invocationId,
      author: 'user',
      actions: sanitizedStateDelta
        ? createEventActions({stateDelta: sanitizedStateDelta})
        : undefined,
      content: message,
      // Callers cannot set ADK-internal keys.
      customMetadata: withoutInternalMetadata(customMetadata),
    });
    stampEventBranchFromMatchingCall(invocationContext, event);
    await this.sessionService.appendEvent({
      session: invocationContext.session,
      event,
    });
  }

  private async appendStateDeltaEvent(params: {
    invocationContext: InvocationContext;
    stateDelta: Record<string, unknown>;
    customMetadata?: Record<string, unknown>;
  }): Promise<void> {
    const {invocationContext, stateDelta, customMetadata} = params;
    const sanitizedStateDelta = sanitizeCallerStateDelta(stateDelta);
    if (!sanitizedStateDelta) {
      return;
    }
    await this.sessionService.appendEvent({
      session: invocationContext.session,
      event: createEvent({
        invocationId: invocationContext.invocationId,
        author: 'user',
        actions: createEventActions({stateDelta: sanitizedStateDelta}),
        // Callers cannot set ADK-internal keys.
        customMetadata: withoutInternalMetadata(customMetadata),
      }),
    });
  }

  private async handleNewMessage(params: {
    newMessage: Content;
    invocationContext: InvocationContext;
    runConfig: RunConfig;
    stateDelta?: Record<string, unknown>;
    customMetadata?: Record<string, unknown>;
  }): Promise<InvocationContext | undefined> {
    const {invocationContext, runConfig, stateDelta, customMetadata} = params;
    let message = params.newMessage;

    const isFunctionResponse =
      getFunctionResponsesFromContent(message).length > 0;
    if (
      !isFunctionResponse &&
      findUserMessageForInvocation(
        invocationContext.getEvents(),
        invocationContext.invocationId,
      ) &&
      !isPlainTextResumeReply(invocationContext, message)
    ) {
      logger.warn(
        `Invocation ${invocationContext.invocationId} already has a user message; skipping duplicate user message append.`,
      );
      if (stateDelta) {
        await this.appendStateDeltaEvent({
          invocationContext,
          stateDelta,
          customMetadata,
        });
        if (invocationContext.abortSignal?.aborted) {
          return undefined;
        }
      }
      return invocationContext;
    }

    const pluginUserMessage = await this.pluginManager.runOnUserMessageCallback(
      {
        userMessage: message,
        invocationContext,
      },
    );
    if (invocationContext.abortSignal?.aborted) {
      return undefined;
    }

    let updatedContext = invocationContext;
    if (pluginUserMessage) {
      message = normalizeInboundUserMessage(pluginUserMessage);
      updatedContext = invocationContext.clone({userContent: message});
    } else {
      validateInboundUserMessage(message);
    }

    await this.appendNewMessageToSession({
      newMessage: message,
      invocationContext: updatedContext,
      runConfig,
      stateDelta,
      customMetadata,
    });
    if (updatedContext.abortSignal?.aborted) {
      return undefined;
    }

    return updatedContext;
  }

  private async setupContextForNewInvocation(params: {
    session: Session;
    userId: string;
    sessionId: string;
    newMessage: Content;
    runConfig: RunConfig;
    invocationId?: string;
    stateDelta?: Record<string, unknown>;
    abortSignal?: AbortSignal;
    customMetadata?: Record<string, unknown>;
  }): Promise<InvocationContext | undefined> {
    const initialContext = this.createInvocationContext({
      session: params.session,
      userId: params.userId,
      sessionId: params.sessionId,
      runConfig: params.runConfig,
      invocationId: params.invocationId,
      userContent: params.newMessage,
      abortSignal: params.abortSignal,
    });

    const invocationContext = await this.handleNewMessage({
      newMessage: params.newMessage,
      invocationContext: initialContext,
      runConfig: params.runConfig,
      stateDelta: params.stateDelta,
      customMetadata: params.customMetadata,
    });
    if (!invocationContext) {
      return undefined;
    }

    // Only meaningful for an agent root: this resolves an event author
    // against the agent tree, and a node subtree is not in that tree.
    if (isBaseAgent(this.agent)) {
      invocationContext.agent = this.determineAgentForResumption(
        invocationContext.session,
        this.agent,
      );
      if (invocationContext.agent && invocationContext.agent !== this.agent) {
        const frInvocationId = resolveInvocationIdFromFunctionResponses({
          session: invocationContext.session,
          newMessage: invocationContext.userContent ?? params.newMessage,
          strict: false,
        });
        restoreBranchFromHistory({
          invocationContext,
          agent: invocationContext.agent,
          invocationId: frInvocationId,
        });
      }
    }

    return invocationContext;
  }

  private async setupContextForResumedInvocation(params: {
    session: Session;
    userId: string;
    sessionId: string;
    newMessage?: Content;
    invocationId: string;
    runConfig: RunConfig;
    stateDelta?: Record<string, unknown>;
    abortSignal?: AbortSignal;
    customMetadata?: Record<string, unknown>;
  }): Promise<InvocationContext | undefined> {
    const activeEvents = filterRewoundEvents(params.session.events);
    if (activeEvents.length === 0) {
      throw new Error(`Session ${params.session.id} has no events to resume.`);
    }

    const appearedInHistory = params.session.events.some(
      (event) => event.invocationId === params.invocationId,
    );
    const activeInHistory = activeEvents.some(
      (event) => event.invocationId === params.invocationId,
    );
    if (appearedInHistory && !activeInHistory) {
      throw new InvocationNotFoundError(
        `Invocation ID not found: ${params.invocationId}`,
      );
    }

    let userMessage =
      params.newMessage ??
      findUserMessageForInvocation(activeEvents, params.invocationId);
    if (!userMessage && !isBaseAgent(this.agent)) {
      // Each workflow turn has its own invocation, so a turn that answered an
      // interrupt has only the function response as its user message.
      userMessage = activeEvents.find(
        (event) =>
          event.invocationId === params.invocationId && isUserTurn(event),
      )?.content;
    }
    if (!userMessage) {
      throw new Error(
        `No user message available for resuming invocation: ${params.invocationId}`,
      );
    }

    let invocationContext = this.createInvocationContext({
      session: params.session,
      userId: params.userId,
      sessionId: params.sessionId,
      runConfig: params.runConfig,
      invocationId: params.invocationId,
      userContent: userMessage,
      abortSignal: params.abortSignal,
    });

    if (params.newMessage) {
      const handledContext = await this.handleNewMessage({
        newMessage: params.newMessage,
        invocationContext,
        runConfig: params.runConfig,
        stateDelta: params.stateDelta,
        customMetadata: params.customMetadata,
      });
      if (!handledContext) {
        return undefined;
      }
      invocationContext = handledContext;
    } else if (params.stateDelta) {
      await this.appendStateDeltaEvent({
        invocationContext,
        stateDelta: params.stateDelta,
        customMetadata: params.customMetadata,
      });
      if (invocationContext.abortSignal?.aborted) {
        return undefined;
      }
    }

    invocationContext.populateInvocationAgentStates();

    if (
      isBaseAgent(this.agent) &&
      !Object.hasOwn(invocationContext.endOfAgents, this.agent.name)
    ) {
      invocationContext.agent = this.determineAgentForResumption(
        invocationContext.session,
        this.agent,
      );
      if (invocationContext.agent && invocationContext.agent !== this.agent) {
        restoreBranchFromHistory({
          invocationContext,
          agent: invocationContext.agent,
          invocationId: invocationContext.invocationId,
        });
      }
    }

    return invocationContext;
  }

  /**
   * Closes the runner by cleaning up all reachable toolsets and closing
   * registered plugins within the configured `pluginCloseTimeoutMs`.
   */
  async close(): Promise<void> {
    logger.debug('Closing runner...');
    await cleanupToolsets(collectToolsets(this.agent));
    await this.pluginManager.close();
    logger.debug('Runner closed.');
  }

  /**
   * Disposes the runner by calling {@link close}.
   */
  [ASYNC_DISPOSE_SYMBOL](): Promise<void> {
    return this.close();
  }

  private async *runAsyncWithPlugins(
    invocationContext: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    // Step 1: Run the before_run callbacks to see if we should early exit.
    const beforeRunCallbackResponse =
      await this.pluginManager.runBeforeRunCallback({
        invocationContext,
      });
    if (invocationContext.abortSignal?.aborted) {
      return;
    }

    if (beforeRunCallbackResponse) {
      const earlyExitEvent = createEvent({
        invocationId: invocationContext.invocationId,
        author: 'model',
        content: beforeRunCallbackResponse,
      });
      const outputEvent = await this.processAndAppendEvent({
        invocationContext,
        event: earlyExitEvent,
      });
      if (invocationContext.abortSignal?.aborted) {
        return;
      }

      yield outputEvent;
    } else {
      // Step 2: Otherwise continue with normal execution
      let abortSealed = false;
      const sealAbortedInvocation = () => {
        abortSealed = true;
        return this.synthesizeAbortEvents(invocationContext);
      };
      try {
        for await (const event of new Aclosing(
          this.runRoot(invocationContext),
        )) {
          if (invocationContext.abortSignal?.aborted) {
            break;
          }

          // Step 3: Run the on_event callbacks before persisting so
          // callback changes are stored in the session and match the
          // streamed event.
          const outputEvent = await this.processAndAppendEvent({
            invocationContext,
            event,
          });
          if (invocationContext.abortSignal?.aborted) {
            break;
          }

          yield outputEvent;
        }
        if (invocationContext.abortSignal?.aborted) {
          for (const abortEvent of await sealAbortedInvocation()) {
            yield abortEvent;
          }
          return;
        }
      } finally {
        if (invocationContext.abortSignal?.aborted && !abortSealed) {
          // Best-effort: only reached on early close or error, where
          // throwing would mask the in-flight exception.
          try {
            await sealAbortedInvocation();
          } catch (e) {
            logger.error(
              `Failed to seal aborted invocation ${invocationContext.invocationId}.`,
              e,
            );
          }
        }
      }
    }
  }

  /** Finalizes a started run, including when its consumer closes the iterator. */
  private async *runWithPluginLifecycle({
    invocationContext,
    execute,
    runCompaction,
  }: {
    invocationContext: InvocationContext;
    execute: () => AsyncGenerator<Event, void, void>;
    runCompaction: boolean;
  }): AsyncGenerator<Event, void, void> {
    let failed = false;
    let completed = false;
    try {
      yield* execute();
      completed = true;
    } catch (error) {
      if (!isInvocationCancellation(error, invocationContext.abortSignal)) {
        failed = true;
        await this.notifyRunError(invocationContext, error);
      }
      throw error;
    } finally {
      if (!failed) {
        await this.finishRun({
          invocationContext,
          closingEarly: !completed,
          runCompaction,
        });
      }
    }
  }

  private async finishRun({
    invocationContext,
    closingEarly,
    runCompaction,
  }: {
    invocationContext: InvocationContext;
    closingEarly: boolean;
    runCompaction: boolean;
  }): Promise<void> {
    try {
      await this.pluginManager.runAfterRunCallback({invocationContext});
    } catch (error) {
      await this.notifyRunError(invocationContext, error);
      // Caller return() and thrown cancellation both skip the assignment after
      // yield*. Preserve that close or cancellation if completion fails.
      if (!closingEarly) {
        throw error;
      }
      logger.error(
        `afterRunCallback failed while closing invocation ${invocationContext.invocationId}.`,
        error,
      );
      return;
    }

    if (
      runCompaction &&
      !closingEarly &&
      !invocationContext.abortSignal?.aborted
    ) {
      try {
        await this.runPostInvocationCompaction(invocationContext);
      } catch (error) {
        if (!isInvocationCancellation(error, invocationContext.abortSignal)) {
          await this.notifyRunError(invocationContext, error);
        }
        throw error;
      }
    }
  }

  private async runPostInvocationCompaction(
    invocationContext: InvocationContext,
  ): Promise<void> {
    const rawConfig = invocationContext.eventsCompactionConfig;
    if (rawConfig === undefined || invocationContext.abortSignal?.aborted) {
      return;
    }
    // Validate configs overridden in beforeRunCallback (hits the WeakMap cache
    // for already-normalized configs).
    const config = createEventsCompactionConfig(rawConfig);
    for await (const compactedEvent of new Aclosing(
      runCompactionForSlidingWindowConfig({
        config,
        session: invocationContext.session,
        agent: this.agent,
        abortSignal: invocationContext.abortSignal,
      }),
    )) {
      if (invocationContext.abortSignal?.aborted) {
        break;
      }
      try {
        await this.sessionService.appendEvent({
          session: invocationContext.session,
          event: compactedEvent,
        });
      } catch (error: unknown) {
        if (isStaleSessionError(error)) {
          logger.info(
            'Skipping stale post-invocation compaction summary because the session changed concurrently.',
          );
          return;
        }
        throw error;
      }
    }
  }

  private async notifyRunError(
    invocationContext: InvocationContext,
    error: unknown,
  ): Promise<void> {
    try {
      await this.pluginManager.runOnRunErrorCallback({
        invocationContext,
        error: toError(error),
      });
    } catch (callbackError) {
      logger.error(
        'Run error notification failed; preserving the original error.',
        callbackError,
      );
    }
  }

  /**
   * Runs whatever this runner was given as its root.
   *
   * An agent is run through `runAsync`, as always. A bare node — a `Workflow`
   * handed to the runner directly — is driven by {@link runNodeAsInvocation}.
   *
   * Only the execution differs. Everything around it (the run callbacks, event
   * persistence, cancellation) is shared, so the node path cannot drift from
   * the agent path on the things that are not about execution. adk-python has
   * two separate loops here and a TODO noting its node one lacks tracing and
   * plugins; there is nothing to lack if there is only one loop.
   */
  private async *runRoot(
    invocationContext: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    const stream = isBaseAgent(this.agent)
      ? requireAgent(invocationContext).runAsync(invocationContext)
      : runNodeAsInvocation(this.agent, invocationContext);
    for await (const event of new Aclosing(stream)) {
      yield event;
    }
  }

  /**
   * Runs `onEventCallback` on an event and appends the result to the session
   * unless it is partial or a live inline-media event.
   *
   * @returns The event as streamed to the caller.
   */
  private async processAndAppendEvent({
    invocationContext,
    event,
    isLiveCall = false,
  }: {
    invocationContext: InvocationContext;
    event: Event;
    isLiveCall?: boolean;
  }): Promise<Event> {
    // Custom BaseAgent subclasses often yield createEvent(...) without passing
    // invocationId; ensure every persisted event carries the active invocationId.
    const sourceEvent = event.invocationId
      ? event
      : {...event, invocationId: invocationContext.invocationId};
    const modifiedEvent = await this.pluginManager.runOnEventCallback({
      invocationContext,
      event: sourceEvent,
    });
    const partial = modifiedEvent?.partial ?? sourceEvent.partial;
    const outputEvent = modifiedEvent
      ? {
          ...withInternalMetadataOf(sourceEvent, modifiedEvent),
          id: sourceEvent.id,
          invocationId: sourceEvent.invocationId,
          timestamp: sourceEvent.timestamp,
          author: modifiedEvent.author || sourceEvent.author,
          branch: modifiedEvent.branch ?? sourceEvent.branch,
          ...(partial !== undefined ? {partial} : {}),
        }
      : sourceEvent;
    if (isLiveCall && invocationContext.abortSignal?.aborted) {
      return outputEvent;
    }
    if (
      !outputEvent.partial &&
      (!isLiveCall || !isLiveModelMediaEventWithInlineData(outputEvent))
    ) {
      await this.sessionService.appendEvent({
        session: invocationContext.session,
        event: outputEvent,
      });
    }
    return outputEvent;
  }

  /**
   * Seals an aborted invocation in session history: answers its dangling
   * function calls with error responses, or records a plain abort event when
   * there is nothing to answer.
   *
   * @returns The synthetic events after plugin processing and persistence.
   */
  private async synthesizeAbortEvents(
    invocationContext: InvocationContext,
  ): Promise<Event[]> {
    const abortEvents = buildAbortEvents({
      events: invocationContext.getEvents(),
      invocationId: invocationContext.invocationId,
      rootAgentName: this.agent.name,
      branch: invocationContext.branch,
    });
    const outputEvents: Event[] = [];
    for (const event of abortEvents) {
      outputEvents.push(
        await this.processAndAppendEvent({invocationContext, event}),
      );
    }
    return outputEvents;
  }

  /**
   * Saves artifacts from the message parts and replaces the inline data with
   * a file name placeholder and optional file reference.
   *
   * @param artifactService The session-scoped artifact service to save to.
   * @param invocationId The current invocation ID.
   * @param message The message containing parts to process.
   */
  private async saveArtifacts(
    artifactService: SessionArtifactService | undefined,
    invocationId: string,
    message: Content,
  ): Promise<Content> {
    if (!artifactService || !message.parts?.length) {
      return message;
    }

    const newParts: Part[] = [];
    let modified = false;

    for (let i = 0; i < message.parts.length; i++) {
      const part = message.parts[i];
      if (!part.inlineData) {
        newParts.push(part);
        continue;
      }

      try {
        const inlineData = part.inlineData;
        const fileName =
          (inlineData as {displayName?: string}).displayName ||
          `artifact_${invocationId}_${i}`;

        const version = await artifactService.saveArtifact({
          filename: fileName,
          artifact: part,
        });

        newParts.push(createPartFromText(`[Uploaded Artifact: "${fileName}"]`));

        try {
          const artifactVersion = await artifactService.getArtifactVersion({
            filename: fileName,
            version,
          });
          if (
            artifactVersion?.canonicalUri &&
            /^(gs|https?):/i.test(artifactVersion.canonicalUri)
          ) {
            newParts.push({
              fileData: {
                fileUri: artifactVersion.canonicalUri,
                mimeType: artifactVersion.mimeType || inlineData.mimeType || '',
                displayName: fileName,
              },
            });
          }
        } catch (error) {
          logger.warn(
            `Failed to resolve artifact version for ${fileName}:`,
            error,
          );
        }
        modified = true;
        logger.info(`Successfully saved artifact: ${fileName}`);
      } catch (error) {
        logger.error(`Failed to save artifact for part ${i}:`, error);
        newParts.push(part);
      }
    }

    if (!modified) {
      return message;
    }

    return {
      ...message,
      parts: newParts,
    };
  }

  /**
   * Determines the next agent to run to continue the session. This is primarily
   * used for session resumption.
   */
  /**
   * Determines the next agent to run to continue the session. This is primarily
   * used for session resumption across tool and LRO boundaries.
   */
  private determineAgentForResumption(
    session: Session,
    rootAgent: BaseAgent,
  ): BaseAgent {
    return determineAgentForResumption(
      session,
      rootAgent,
      this.resumabilityConfig,
    );
  }

  /**
   * Whether the agent to run can transfer to any other agent in the agent tree.
   *
   * @param agentToRun The agent to check for transferability.
   * @returns True if the agent can transfer, false otherwise.
   */
  private isRoutableLlmAgent(agentToRun: BaseAgent): boolean {
    return isRoutableLlmAgent(agentToRun);
  }
  /**
   * Runs the agent in the live (bidirectional streaming) mode.
   *
   * Model media events that carry raw inline bytes (audio, video, or image)
   * are yielded but not appended to the session to avoid persisting large
   * blobs; events with `fileData` references and most other live events
   * (transcriptions, tool calls, usage) are persisted as in `runAsync`.
   *
   * This feature is **experimental** and its API may change.
   *
   * @param params.userId The user ID of the session.
   * @param params.sessionId The session ID of the session.
   * @param params.liveRequestQueue The queue used to feed the live model.
   * @param params.runConfig The run config for the agent.
   * @param params.abortSignal Optional signal to abort the live run.
   * @param params.liveSessionResumptionHandle Optional session resumption
   *     handle observed from a prior `runLive` cycle on the same conversation.
   *     When set, the agent's live flow opens the connection with
   *     `liveConnectConfig.sessionResumption.handle` so the server restores its
   *     state instead of relying on client-side history replay.
   * @yields The events generated by the agent.
   */
  async *runLive(params: {
    userId: string;
    sessionId: string;
    liveRequestQueue: LiveRequestQueue;
    runConfig?: RunConfig;
    abortSignal?: AbortSignal;
    liveSessionResumptionHandle?: string;
  }): AsyncGenerator<Event, void, undefined> {
    if (!params.liveRequestQueue) {
      throw new Error('liveRequestQueue is required for runLive.');
    }

    if (!isBaseAgent(this.agent)) {
      throw new Error('runLive is only supported for agents.');
    }
    const agent = this.agent;
    const {sessionId} = params;

    const runConfig = createRunConfig(params.runConfig);
    if (!runConfig.responseModalities?.length) {
      runConfig.responseModalities = [Modality.AUDIO];
    }
    // For multi-agent live setups, the model's text transcription is needed
    // as context for the transferred agent. Preserve explicit caller opt-outs
    // and log a warning instead of overwriting runConfig.
    if (agent.subAgents?.length) {
      if (
        runConfig.inputAudioTranscription == null ||
        (hasAudioOutputModality(runConfig) &&
          runConfig.outputAudioTranscription == null)
      ) {
        logger.warn(
          'Audio transcription is disabled while subAgents are configured; agent transfer may not work properly without transcription context.',
        );
      }
    }

    const runnerCtx = this;
    yield* recordInvocation(
      {entrypoint: agent, sessionId, runConfig},
      async function* () {
        const session = await runnerCtx.sessionService.getOrCreateSession({
          appName: runnerCtx.appName,
          userId: params.userId,
          sessionId: params.sessionId,
        });

        if (params.abortSignal?.aborted) {
          return;
        }

        const invocationContext = new InvocationContext({
          artifactService: runnerCtx.artifactService
            ? isSessionArtifactService(runnerCtx.artifactService)
              ? runnerCtx.artifactService
              : new ScopedArtifactService(
                  runnerCtx.artifactService,
                  runnerCtx.appName,
                  params.userId,
                  params.sessionId,
                )
            : undefined,
          sessionService: runnerCtx.sessionService,
          memoryService: runnerCtx.memoryService,
          credentialService: runnerCtx.credentialService,
          invocationId: newInvocationContextId(),
          agent,
          session,
          runConfig,
          a2aMetadata: runConfig.a2aMetadata,
          pluginManager: runnerCtx.pluginManager,
          liveRequestQueue: params.liveRequestQueue,
          abortSignal: params.abortSignal,
          liveSessionResumptionHandle: params.liveSessionResumptionHandle,
          resumabilityConfig: runnerCtx.resumabilityConfig,
          contextCacheConfig: runnerCtx.contextCacheConfig,
          eventsCompactionConfig: runnerCtx.eventsCompactionConfig,
        });

        invocationContext.agent = runnerCtx.determineAgentForResumption(
          session,
          agent,
        );

        yield* runnerCtx.runWithPluginLifecycle({
          invocationContext,
          execute: () => runnerCtx.runLiveWithPlugins(invocationContext),
          runCompaction: false,
        });
      },
    );
  }

  private async *runLiveWithPlugins(
    invocationContext: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    // Step 1: before-run plugin hook (early exit if it returns content).
    const beforeRunCallbackResponse =
      await this.pluginManager.runBeforeRunCallback({
        invocationContext,
      });
    if (invocationContext.abortSignal?.aborted) {
      return;
    }
    if (beforeRunCallbackResponse) {
      const earlyExitEvent = createEvent({
        invocationId: invocationContext.invocationId,
        author: 'model',
        content: beforeRunCallbackResponse,
      });
      const outputEvent = await this.processAndAppendEvent({
        invocationContext,
        event: earlyExitEvent,
        isLiveCall: true,
      });
      if (invocationContext.abortSignal?.aborted) {
        return;
      }
      yield outputEvent;
      return;
    }

    // Step 2: drive the agent's runLive and propagate events.
    for await (const event of new Aclosing(
      requireAgent(invocationContext).runLive(invocationContext),
    )) {
      if (invocationContext.abortSignal?.aborted) {
        return;
      }

      const outputEvent = await this.processAndAppendEvent({
        invocationContext,
        event,
        isLiveCall: true,
      });
      if (invocationContext.abortSignal?.aborted) {
        return;
      }

      yield outputEvent;
    }
  }
}

if (!Object.is(ASYNC_DISPOSE_SYMBOL, FALLBACK_ASYNC_DISPOSE_SYMBOL)) {
  Object.defineProperty(Runner.prototype, FALLBACK_ASYNC_DISPOSE_SYMBOL, {
    value(this: Runner): Promise<void> {
      return this[ASYNC_DISPOSE_SYMBOL]();
    },
    writable: true,
    configurable: true,
    enumerable: false,
  });
}

/**
 * Sanitizes caller-supplied `stateDelta` before attaching it to the user event.
 *
 * Strips ADK-internal keys and bare or scoped `__proto__` keys while
 * preserving programmatic `app:`, `user:`, and `temp:` keys. Emits at most
 * one bounded warning per call when keys are dropped.
 */
function sanitizeCallerStateDelta(
  stateDelta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (
    !stateDelta ||
    typeof stateDelta !== 'object' ||
    Array.isArray(stateDelta)
  ) {
    return undefined;
  }
  const sanitized: Record<string, unknown> = Object.create(null);
  const droppedKeys: string[] = [];
  let keptCount = 0;

  for (const [key, value] of Object.entries(stateDelta)) {
    if (isInternalStateKey(key) || isProtoStateKey(key)) {
      droppedKeys.push(key);
      continue;
    }
    sanitized[key] = value;
    keptCount++;
  }

  if (droppedKeys.length > 0) {
    logger.warn(
      `Dropping ${droppedKeys.length} disallowed caller stateDelta key(s): ${formatDroppedKeysPreview(droppedKeys)}`,
    );
  }

  return keptCount > 0 ? sanitized : undefined;
}

/**
 * Returns a plugin's replacement event carrying the ADK-internal
 * `customMetadata` keys of the original. Those keys belong to ADK, so a
 * replacement cannot drop them.
 */
function withInternalMetadataOf(original: Event, replacement: Event): Event {
  const internal = internalMetadata(original.customMetadata);
  if (Object.keys(internal).length === 0) {
    return replacement;
  }
  return {
    ...replacement,
    customMetadata: {...(replacement.customMetadata ?? {}), ...internal},
  };
}

/**
 * Whether a live event is a model media event carrying inline data (audio,
 * video, or image).
 *
 * Such events are deliberately not persisted to the session to avoid storing
 * large raw blobs. Media referenced via `fileData` (e.g. saved as artifacts)
 * and all non-media events (transcriptions, tool calls, usage) are persisted
 * as in `runAsync`.
 */
function isLiveModelMediaEventWithInlineData(event: Event): boolean {
  const parts = event.content?.parts;
  if (!parts?.length) {
    return false;
  }
  return parts.some((part) => {
    const mimeType = part.inlineData?.mimeType?.toLowerCase();
    return (
      mimeType !== undefined &&
      (mimeType.startsWith('audio/') ||
        mimeType.startsWith('video/') ||
        mimeType.startsWith('image/'))
    );
  });
}

/**
 * Determines the next agent to run to continue the session. This is primarily
 * used for session resumption across tool and LRO boundaries.
 */
export function determineAgentForResumption(
  session: Session,
  rootAgent: BaseAgent,
  resumabilityConfig?: ResumabilityConfig,
): BaseAgent {
  const activeEvents = filterRewoundEvents(session.events);
  // =========================================================================
  // Case 1: If the last event is a function response, this returns the agent
  // that made the original function call. A response the user sends always
  // routes there, because the agent that asked (for example for a credential
  // or a long-running result) is the one waiting for the answer. A response
  // written by an agent routes there only when resumability is enabled.
  // =========================================================================
  // A synthetic abort response seals a cancelled call; neither it nor a later
  // user answer to that call may route the next turn back to the agent that
  // issued the call.
  let effectiveEndIndex = activeEvents.length;
  while (
    effectiveEndIndex > 0 &&
    isContentlessUserEvent(activeEvents[effectiveEndIndex - 1])
  ) {
    effectiveEndIndex--;
  }
  const effectiveEvents =
    effectiveEndIndex === activeEvents.length
      ? activeEvents
      : activeEvents.slice(0, effectiveEndIndex);
  const lastEvent = effectiveEvents.at(-1);
  const lastNonUserEvent = findLastNonUserEvent(effectiveEvents);
  const event =
    lastEvent &&
    !isAbortEvent(lastEvent) &&
    !(lastNonUserEvent && isAbortEvent(lastNonUserEvent))
      ? findEventByLastFunctionResponseId(effectiveEvents)
      : null;
  const isResumable = Boolean(resumabilityConfig?.isResumable);
  if (event?.author && (isResumable || lastEvent?.author === 'user')) {
    // The conflict check lives here rather than in findMatchingFunctionCall,
    // which is a pure lookup. A last event that answers calls from two agents
    // has no single agent to resume. With resumability enabled that is an
    // error; without it, Case 2 picks the agent instead.
    const conflictingAuthors =
      getConflictingFunctionResponseAuthors(effectiveEvents);
    if (conflictingAuthors && isResumable) {
      throw new Error(
        'Function responses in the last event resolve to function calls ' +
          `from more than one agent (at least "${conflictingAuthors[0]}" ` +
          `and "${conflictingAuthors[1]}"); cannot determine a single ` +
          'agent to resume.',
      );
    }
    if (!conflictingAuthors) {
      const resumedAgent = rootAgent.findAgent(event.author);
      if (resumedAgent) {
        return resumedAgent;
      }
      if (!isWorkflowNodeEvent(event)) {
        logger.warn(
          `Function response from an unknown agent: ${event.author}, event id: ${event.id}`,
        );
      }
    }
  }

  // =========================================================================
  // Case 2: Otherwise, find the last agent that emitted a message and is
  // transferable across the agent tree.
  // =========================================================================
  // simplicity: O(N) backward event scan, upgrade to indexed lookups or map if N > 1000.
  for (let i = activeEvents.length - 1; i >= 0; i--) {
    logger.debug('event:', stringifyWithRedactedInlineData(activeEvents[i]));
    const event = activeEvents[i];
    // Abort-sealing and internal state checkpoint events are skipped: neither
    // carries user-facing agent turns, and otherwise they would route the next
    // turn back to the emitting agent.
    if (
      event.author === 'user' ||
      !event.author ||
      isAbortEvent(event) ||
      isAgentStateCheckpointEvent(event)
    ) {
      continue;
    }

    if (event.author === rootAgent.name) {
      return rootAgent;
    }

    const agent = rootAgent.findSubAgent(event.author);
    if (!agent) {
      if (!isWorkflowNodeEvent(event)) {
        logger.warn(
          `Event from an unknown agent: ${event.author}, event id: ${event.id}`,
        );
      }
      continue;
    }
    if (isRoutableLlmAgent(agent)) {
      return agent;
    }
  }
  // =========================================================================
  // Case 3: default to root agent.
  // =========================================================================
  return rootAgent;
}

/**
 * Whether `event` is a contentless state or end-of-agent checkpoint emitted
 * by `BaseAgent.createAgentStateEvent`. Interrupt events that carry function
 * call content alongside `actions.agentState` are not pure checkpoints.
 */
function isAgentStateCheckpointEvent(event: Event): boolean {
  return (
    (event.actions.agentState != null || Boolean(event.actions.endOfAgent)) &&
    !event.content?.parts?.length
  );
}

/**
 * Returns the newest event in `events` not authored by the user, if any.
 */
function findLastNonUserEvent(events: Event[]): Event | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].author !== 'user') {
      return events[i];
    }
  }
  return undefined;
}

/**
 * Whether the event was emitted by a graph-workflow node, and so may be
 * authored by a node name rather than an agent name.
 *
 * `nodeInfo.path` is stamped on everything a node emits (`node_runner.ts`).
 * When the node emits an event of its own — a function node's output, or a HITL
 * interrupt, which carries no author at all — the node name is stamped as the
 * author. Nodes are not in the agent tree and never will be: a workflow
 * keeps its structure in `edges`, so its `subAgents` is empty. Looking such an
 * author up could only ever miss, so the miss is not worth warning about — it
 * fired on the happy path of every human-in-the-loop resume.
 *
 * Only the warning is suppressed, never the lookup: a node that wraps an agent
 * (`LLMAgentWrapper`) yields the agent's own events, so the author is a real
 * agent name that must still resolve.
 */
function isWorkflowNodeEvent(event: Event): boolean {
  return Boolean(event.nodeInfo?.path);
}

/**
 * Whether the agent to run can transfer to any other agent in the agent tree.
 *
 * An agent is transferable if:
 *  - It is an instance of `LlmAgent`.
 *  - All its ancestors are also transferable (i.e., they have
 *    `disallowTransferToParent` set to false).
 *
 * @param agentToRun The agent to check for transferability.
 * @returns True if the agent can transfer, false otherwise.
 */
export function isRoutableLlmAgent(agentToRun: BaseAgent): boolean {
  let agent: BaseAgent | undefined = agentToRun;
  while (agent) {
    if (!isLlmAgent(agent)) {
      return false;
    }
    if (agent.disallowTransferToParent) {
      return false;
    }
    agent = agent.parentAgent;
  }
  return true;
}

/**
 * It iterates through the events in reverse order, and returns the event
 * containing a function call with a functionCall.id matching the
 * functionResponse.id from the last event in the session.
 */
export function findEventByLastFunctionResponseId(
  events: Event[],
): Event | null {
  return findMatchingFunctionCall(events) ?? null;
}

function collectToolsets(root: BaseNode): Set<BaseToolset> {
  const toolsets = new Set<BaseToolset>();
  const visited = new Set<BaseNode>();

  function traverse(curr: BaseNode): void {
    if (visited.has(curr)) {
      return;
    }
    visited.add(curr);

    if (isLlmAgent(curr)) {
      for (const tool of curr.tools) {
        if (isBaseToolset(tool)) {
          toolsets.add(tool);
        }
      }
    }

    if (isBaseAgent(curr)) {
      for (const sub of curr.subAgents) {
        traverse(sub);
      }
    }

    if (isWorkflow(curr) && curr.graph) {
      for (const node of curr.graph.nodes) {
        traverse(node);
      }
    }

    if (isParallelWorker(curr)) {
      traverse(curr.inner);
    }
  }

  traverse(root);
  return toolsets;
}

function formatToolsetCloseError(err: unknown): string {
  const formatted = formatError(err);
  if (formatted !== '[object Object]') {
    return formatted;
  }
  try {
    return JSON.stringify(err);
  } catch {
    return formatted;
  }
}

async function cleanupToolsets(toolsets: Set<BaseToolset>): Promise<void> {
  await Promise.allSettled(
    [...toolsets].map(async (toolset) => {
      const toolsetName = toolset.constructor?.name || 'BaseToolset';
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        logger.debug(`Closing toolset: ${toolsetName}`);
        const result = await Promise.race([
          toolset.close().then(() => undefined),
          new Promise<typeof TOOLSET_CLEANUP_TIMEOUT_SYMBOL>((resolve) => {
            timeoutId = setTimeout(
              () => resolve(TOOLSET_CLEANUP_TIMEOUT_SYMBOL),
              TOOLSET_CLEANUP_TIMEOUT_MS,
            );
          }),
        ]);
        if (result === TOOLSET_CLEANUP_TIMEOUT_SYMBOL) {
          logger.warn(`Toolset ${toolsetName} cleanup timed out`);
        } else {
          logger.debug(`Successfully closed toolset: ${toolsetName}`);
        }
      } catch (e: unknown) {
        logger.error(
          `Error closing toolset ${toolsetName}: ${formatToolsetCloseError(e)}`,
        );
      } finally {
        if (timeoutId !== undefined) {
          clearTimeout(timeoutId);
        }
      }
    }),
  );
}

/**
 * Returns all `functionResponse` parts from `content`.
 */
function getFunctionResponsesFromContent(
  content?: Content,
): FunctionResponse[] {
  if (!content?.parts?.length) {
    return [];
  }
  const responses: FunctionResponse[] = [];
  for (const part of content.parts) {
    if (part.functionResponse) {
      responses.push(part.functionResponse);
    }
  }
  return responses;
}

/**
 * Infers an invocation ID by matching function responses in `newMessage` to
 * prior function calls in `session.events`.
 *
 * When `strict` is `true`, throws if any response ID has no matching call or
 * if responses resolve to more than one invocation. When `false`, returns
 * `undefined` in those cases instead.
 */
function resolveInvocationIdFromFunctionResponses({
  session,
  newMessage,
  strict,
}: {
  session: Session;
  newMessage: Content;
  strict: boolean;
}): string | undefined {
  const pendingIds = new Set<string>();
  for (const response of getFunctionResponsesFromContent(newMessage)) {
    if (response.id) {
      pendingIds.add(response.id);
    }
  }
  if (pendingIds.size === 0) {
    return undefined;
  }

  const activeEvents = filterRewoundEvents(session.events);
  const invocationIds = new Set<string>();
  const missingInvocationIdCallIds: string[] = [];
  for (let i = activeEvents.length - 1; i >= 0; i--) {
    const event = activeEvents[i];
    for (const functionCall of getFunctionCalls(event)) {
      if (functionCall.id && pendingIds.has(functionCall.id)) {
        if (event.invocationId) {
          invocationIds.add(event.invocationId);
        } else {
          missingInvocationIdCallIds.push(functionCall.id);
        }
        pendingIds.delete(functionCall.id);
      }
    }
    if (pendingIds.size === 0) {
      break;
    }
  }

  if (pendingIds.size > 0) {
    if (!strict) {
      return undefined;
    }
    throw new Error(
      `Function call not found for function response IDs: ${[...pendingIds].join(', ')}. ` +
        'Ensure each function response ID matches an existing function call in the session history.',
    );
  }
  if (missingInvocationIdCallIds.length > 0) {
    if (!strict) {
      return undefined;
    }
    throw new Error(
      `Function call event for function response IDs (${missingInvocationIdCallIds.join(', ')}) has no invocationId; cannot resolve a single invocation to resume.`,
    );
  }
  if (invocationIds.size > 1) {
    if (!strict) {
      return undefined;
    }
    throw new Error(
      `Function responses resolve to multiple invocations: ${[...invocationIds].join(', ')}. ` +
        'All function responses in a single message must belong to the same invocation.',
    );
  }

  return invocationIds.values().next().value;
}

/**
 * Resolves the invocation ID on the resumable execution path, inferring it
 * strictly from function responses in `newMessage` when present.
 */
function resolveInvocationId({
  session,
  newMessage,
  invocationId,
}: {
  session: Session;
  newMessage: Content | undefined;
  invocationId: string | undefined;
}): string | undefined {
  if (!newMessage) {
    return invocationId;
  }
  const functionResponses = getFunctionResponsesFromContent(newMessage);
  if (functionResponses.length === 0) {
    return invocationId;
  }
  if (functionResponses.some((response) => !response.id)) {
    throw new Error(
      'Function response id is required to resume an invocation.',
    );
  }

  const resolvedInvocationId = resolveInvocationIdFromFunctionResponses({
    session,
    newMessage,
    strict: true,
  });
  if (
    invocationId &&
    resolvedInvocationId &&
    invocationId !== resolvedInvocationId
  ) {
    logger.warn(
      `Provided invocationId ${invocationId} is ignored because newMessage has a function response with invocationId ${resolvedInvocationId}.`,
    );
  }
  return resolvedInvocationId ?? invocationId;
}

/**
 * Returns whether `message` is a plain-text reply answering an unresolved
 * `adk_request_confirmation` gate (when `plainTextToolConfirmation` is enabled)
 * or `adk_request_input` interrupt in the current resumable invocation.
 */
function isPlainTextResumeReply(
  invocationContext: InvocationContext,
  message: Content,
): boolean {
  if (!invocationContext.isResumable) {
    return false;
  }
  const parts = message.parts;
  if (!parts?.length || !parts.every((part) => typeof part.text === 'string')) {
    return false;
  }
  const allowPlainTextConfirmation = Boolean(
    invocationContext.runConfig?.plainTextToolConfirmation,
  );
  const events = invocationContext.getEvents({currentInvocation: true});
  const userAnsweredIds = new Set<string>();
  const latestResponseIndexById = new Map<string, number>();

  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (event.partial) {
      continue;
    }
    for (const fr of getFunctionResponses(event)) {
      if (!fr.id) {
        continue;
      }
      latestResponseIndexById.set(fr.id, i);
      if (event.author === 'user') {
        userAnsweredIds.add(fr.id);
      }
    }
  }

  let latestPendingPromptIndex = -1;
  let lastNonFrUserIndex = -1;
  let lastNonFrUserContent: Content | undefined;

  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (event.partial) {
      continue;
    }
    if (event.author === 'user') {
      if (isContentlessUserEvent(event)) {
        continue;
      }
      if (getFunctionResponses(event).length === 0) {
        lastNonFrUserIndex = i;
        lastNonFrUserContent = event.content;
      }
      continue;
    }

    for (const fc of getFunctionCalls(event)) {
      if (!fc.id) {
        continue;
      }
      if (
        allowPlainTextConfirmation &&
        fc.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME
      ) {
        const original = fc.args?.['originalFunctionCall'];
        const pinnedId =
          typeof original === 'object' &&
          original !== null &&
          !Array.isArray(original) &&
          'id' in original &&
          typeof original.id === 'string'
            ? original.id
            : undefined;
        const pinnedRespondedAfter =
          pinnedId !== undefined &&
          (latestResponseIndexById.get(pinnedId) ?? -1) > i;
        if (!userAnsweredIds.has(fc.id) && !pinnedRespondedAfter) {
          latestPendingPromptIndex = i;
        }
      } else if (fc.name === REQUEST_INPUT_FUNCTION_CALL_NAME) {
        const branchAnswered =
          event.branch !== undefined &&
          Array.from(branchPathFromString(event.branch).getRunIds()).some(
            (runId) => latestResponseIndexById.has(runId),
          );
        if (!latestResponseIndexById.has(fc.id) && !branchAnswered) {
          latestPendingPromptIndex = i;
        }
      }
    }
  }

  if (latestPendingPromptIndex === -1) {
    return false;
  }
  if (lastNonFrUserIndex < latestPendingPromptIndex) {
    return true;
  }
  // Intentionally treat a verbatim repeat of an unrecognized plain-text reply
  // while a gate remains pending as a duplicate so the runner logs a warning
  // and skips appending it again.
  return !isEqual(lastNonFrUserContent, message);
}

/** Whether `event` is a message from the user, not only a state update. */
function isUserTurn(event: Event): boolean {
  return event.author === 'user' && !isContentlessUserEvent(event);
}

/**
 * Throws if a later invocation started in the session, even if it stopped
 * before any node stored an event. Resuming an older run would mix the stored
 * node results of two runs.
 */
function assertLatestWorkflowRun(events: Event[], invocationId: string): void {
  const latest = filterRewoundEvents(events)
    .filter(
      (event) =>
        event.invocationId && (event.nodeInfo?.path || isUserTurn(event)),
    )
    .at(-1)?.invocationId;
  if (latest !== undefined && latest !== invocationId) {
    throw new Error(
      `Cannot resume workflow invocation ${invocationId}: a later ` +
        `invocation, ${latest}, already ran in this session.`,
    );
  }
}

/**
 * Finds the initial non-function-response user message for `invocationId`
 * within active `events`.
 */
function findUserMessageForInvocation(
  events: readonly Event[],
  invocationId: string,
): Content | undefined {
  for (const event of events) {
    if (
      event.invocationId === invocationId &&
      event.author === 'user' &&
      event.content?.parts?.length &&
      !event.content.parts.some((part) => Boolean(part.functionResponse))
    ) {
      return event.content;
    }
  }
  return undefined;
}

/**
 * Stamps a user function-response event with the branch and isolation scope of
 * its matching function call(s) in the current invocation.
 *
 * When matched calls span multiple branches, `event.branch` is left unset so
 * no sibling branch is excluded from reading its response.
 */
function stampEventBranchFromMatchingCall(
  invocationContext: InvocationContext,
  event: Event,
): void {
  const functionResponses = getFunctionResponses(event);
  if (functionResponses.length === 0) {
    return;
  }
  const invocationEvents = invocationContext.getEvents({
    currentInvocation: true,
  });
  const matchedBranches = new Set<string | undefined>();
  const matchedScopes = new Set<string | undefined>();
  for (const response of functionResponses) {
    if (!response.id) {
      continue;
    }
    const functionCall = findEventByFunctionCallId(
      invocationEvents,
      response.id,
    );
    if (!functionCall) {
      continue;
    }
    matchedBranches.add(functionCall.branch);
    matchedScopes.add(functionCall.isolationScope);
  }
  if (matchedBranches.size === 1) {
    event.branch = matchedBranches.values().next().value;
  }
  if (event.isolationScope === undefined && matchedScopes.size === 1) {
    const singleScope = matchedScopes.values().next().value;
    if (singleScope !== undefined) {
      event.isolationScope = singleScope;
    }
  }
}

function collectFunctionCallIds(events: readonly Event[]): Set<string> {
  const ids = new Set<string>();
  for (const event of events) {
    for (const functionCall of getFunctionCalls(event)) {
      if (functionCall.id) {
        ids.add(functionCall.id);
      }
    }
  }
  return ids;
}

function isToolBranch({
  branch,
  agentName,
  toolCallIds,
}: {
  branch: string;
  agentName: string;
  toolCallIds: ReadonlySet<string>;
}): boolean {
  const segments = branchPathFromString(branch).getSegments();
  const leaf = segments[segments.length - 1];
  if (!leaf) {
    return false;
  }
  const atIndex = leaf.lastIndexOf('@');
  if (atIndex === -1) {
    return false;
  }
  const leafName = leaf.slice(0, atIndex);
  const trailingId = leaf.slice(atIndex + 1);
  return toolCallIds.has(trailingId) && leafName !== agentName;
}

/**
 * Restores a non-root agent's branch from its newest non-tool event in session
 * history, optionally restricted to a specific `invocationId`.
 */
function restoreBranchFromHistory({
  invocationContext,
  agent,
  invocationId,
}: {
  invocationContext: InvocationContext;
  agent: BaseAgent;
  invocationId?: string;
}): void {
  const events = invocationContext.getEvents();
  const toolCallIds = collectFunctionCallIds(events);
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (invocationId !== undefined && event.invocationId !== invocationId) {
      continue;
    }
    if (
      !event.branch ||
      isToolBranch({
        branch: event.branch,
        agentName: agent.name,
        toolCallIds,
      })
    ) {
      continue;
    }
    const matchesAgent =
      event.author === agent.name ||
      (event.nodeInfo?.path !== undefined &&
        nodeNameFromPath(event.nodeInfo.path) === agent.name);
    if (matchesAgent) {
      invocationContext.branch = event.branch;
      break;
    }
  }
}

/**
 * Refuses a client message that carries one of the framework's own
 * control-plane function calls.
 *
 * `adk_request_confirmation`, `adk_request_credential` and `adk_request_input`
 * are questions the framework raises into agent-authored events. A client
 * answers one with a function *response*, which stays perfectly legal here; a
 * client that sends the *call* is writing the question — the first half of
 * approving its own action. There is no legitimate reason to do it, so the
 * message is rejected at the door rather than allowed into the event log for
 * later checks to sort out.
 *
 * @param newMessage The message about to be appended to the session.
 * @throws {InputValidationError} If the message contains a reserved function call.
 */
function rejectReservedFunctionCalls(newMessage: Content | undefined): void {
  const reserved = reservedFunctionCallName(newMessage);
  if (reserved) {
    throw new InputValidationError(
      `A client message may not contain a '${reserved}' function call: it is ` +
        'raised by the framework, and can only be answered with a function ' +
        'response.',
    );
  }
}

function isPlainObjectLike(value: unknown): value is object {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function validateInboundUserMessage(message: Content): void {
  if (Array.isArray(message.parts)) {
    for (let i = 0; i < message.parts.length; i++) {
      if (!isPlainObjectLike(message.parts[i])) {
        throw new InputValidationError(
          'Each entry in content.parts must be a plain object.',
        );
      }
    }
    rejectReservedFunctionCalls(message);
  }
  assertAllowedInboundUserParts(message);
}

/**
 * Shallow-copies an inbound user message and its parts into same-realm plain
 * objects with `role: 'user'`, then validates reserved calls and allowed parts.
 */
function normalizeInboundUserMessage(newMessage: Content): Content {
  if (!isPlainObjectLike(newMessage)) {
    throw new InputValidationError('Content must be a plain object.');
  }
  const normalized: Content = {...newMessage, role: 'user'};
  if (Array.isArray(normalized.parts)) {
    const rawParts = normalized.parts;
    const parts: Part[] = [];
    for (let i = 0; i < rawParts.length; i++) {
      const part: unknown = rawParts[i];
      if (!isPlainObjectLike(part)) {
        throw new InputValidationError(
          'Each entry in content.parts must be a plain object.',
        );
      }
      parts.push({...part});
    }
    normalized.parts = parts;
  }
  validateInboundUserMessage(normalized);
  return normalized;
}
