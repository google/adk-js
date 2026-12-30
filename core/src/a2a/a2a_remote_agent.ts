/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Part as A2APart,
  AGENT_CARD_PATH,
  AgentCard,
  Message,
  MessageSendConfiguration,
  MessageSendParams,
  Task,
  TaskArtifactUpdateEvent,
  TaskStatusUpdateEvent,
} from '@a2a-js/sdk';
import {
  Client,
  ClientFactory,
  ClientFactoryOptions,
  JsonRpcTransportFactory,
  RestTransportFactory,
} from '@a2a-js/sdk/client';
import {BaseAgent, BaseAgentConfig} from '../agents/base_agent.js';
import {InvocationContext} from '../agents/invocation_context.js';
import {Event as AdkEvent, createEvent} from '../events/event.js';
import {propagateTraceContext} from '../telemetry/api/instrumentation.js';
import {toClosableAsyncIterable} from '../utils/async_generator_utils.js';
import {randomUUID} from '../utils/env_aware_utils.js';
import {getErrorMessage} from '../utils/error_utils.js';
import {QUOTED_CONTENT_ELIDED} from '../utils/fencing_utils.js';
import {fetchWithTimeout} from '../utils/fetch_utils.js';
import {
  type FileUriPolicy,
  resolveFileUriPolicy,
} from '../utils/file_uri_policy.js';
import {logger} from '../utils/logger.js';
import {
  getEventMetadata,
  isTask,
  isTaskArtifactUpdateEvent,
  isTaskStatusUpdateEvent,
  MessageRole,
  TaskState,
} from './a2a_event.js';
import {A2ARemoteAgentRunProcessor} from './a2a_remote_agent_run_processor.js';
import {
  getUserFunctionCallAt,
  peerRequestedCallIds,
  toForwardableA2AParts,
  toMissingRemoteSessionParts,
} from './a2a_remote_agent_utils.js';
import {resolveAgentCard, ResolveAgentCardOptions} from './agent_card.js';
import {
  enforceFileUriPolicyOnAdkEvent,
  toAdkEvent,
} from './event_converter_utils.js';
import {buildA2ARequestLog, buildA2AResponseLog} from './log_utils.js';
import {
  A2A_METADATA_KEY_PREFIX,
  A2AMetadataKeys,
  AdkMetadataKeys,
  getA2ASessionMetadata,
} from './metadata_converter_utils.js';
import {
  type A2APartToGenAIPartConverter,
  type GenAIPartToA2APartConverter,
} from './part_converter_utils.js';

export {AGENT_CARD_PATH};

/**
 * Type alias for A2A stream event data.
 */
export type A2AStreamEventData =
  Message | Task | TaskStatusUpdateEvent | TaskArtifactUpdateEvent;

/**
 * Callback called before sending a request to the remote agent.
 * Allows modifying the request parameters.
 *
 * @param ctx - The current invocation context, providing access to session
 *   state, agent metadata, and services.
 * @param params - The A2A message send parameters that will be sent to the
 *   remote agent. Mutations to this object are reflected in the outgoing
 *   request.
 * @returns A Promise or void. Returning a rejected Promise aborts the request.
 */
export type BeforeA2ARequestCallback = (
  ctx: InvocationContext,
  params: MessageSendParams,
) => Promise<void> | void;

/**
 * Callback called after receiving a response from the remote agent.
 * Allows inspecting or modifying the response.
 *
 * @param ctx - The current invocation context, providing access to session
 *   state, agent metadata, and services.
 * @param resp - The raw A2A stream event data received from the remote agent,
 *   before conversion to an ADK event.
 * @returns A Promise or void. Returning a rejected Promise stops further
 *   processing of the response.
 */
export type AfterA2ARequestCallback = (
  ctx: InvocationContext,
  resp: A2AStreamEventData,
) => Promise<void> | void;

/**
 * Provides request-level metadata for an outgoing A2A request from the active
 * {@link InvocationContext} and constructed A2A `Message`; avoid returning
 * unredacted secrets because request metadata is logged in full at `debug`
 * level.
 *
 * @param ctx - The current invocation context, providing access to session
 *   state, agent metadata, and services.
 * @param message - The outgoing A2A `Message` built for the request.
 * @returns A metadata record (or a Promise resolving to one) to attach to
 *   `MessageSendParams.metadata`, or `undefined` to fall back to
 *   {@link RemoteA2AAgentConfig.metadata} or `context.a2aMetadata`.
 */
export type A2ARequestMetaProvider = (
  ctx: InvocationContext,
  message: Message,
) =>
  | Record<string, unknown>
  | undefined
  | Promise<Record<string, unknown> | undefined>;

/**
 * Configuration for the A2ARemoteAgent.
 */
export interface RemoteA2AAgentConfig extends BaseAgentConfig {
  /**
   * Loaded AgentCard or URL to AgentCard.
   */
  agentCard?: AgentCard | string;

  /**
   * Controls how a fetched agent card's RPC URL(s) are validated against
   * the location the card was fetched from. Only relevant when
   * {@link RemoteA2AAgentConfig.agentCard} is a URL rather than an
   * already-loaded card object; see {@link ResolveAgentCardOptions} for
   * what each option relaxes and why both default to failing closed.
   */
  resolveAgentCardOptions?: ResolveAgentCardOptions;

  /**
   * Optional pre-initialized Client for connection pooling.
   *
   * A provided client sends requests as it is configured, so the default
   * trace context propagation does not apply to it.
   */
  client?: Client;

  /**
   * Optional ClientFactory for creating the A2A Client.
   *
   * Clients from a provided factory send requests as it is configured, so the
   * default trace context propagation does not apply to them.
   */
  clientFactory?: ClientFactory;
  /**
   * Optional default configuration for sending messages.
   */
  messageSendConfig?: MessageSendConfiguration;
  /**
   * Callbacks run before the remote request is sent.
   */
  beforeRequestCallbacks?: BeforeA2ARequestCallback[];
  /**
   * Callbacks run after receiving a response chunk or event, before conversion.
   */
  afterRequestCallbacks?: AfterA2ARequestCallback[];
  /**
   * Optional provider invoked per request with `(ctx, message)` to compute
   * `MessageSendParams.metadata` before
   * {@link RemoteA2AAgentConfig.beforeRequestCallbacks} run, taking precedence
   * over {@link RemoteA2AAgentConfig.metadata} and `context.a2aMetadata` when
   * it returns a defined value.
   */
  a2aRequestMetaProvider?: A2ARequestMetaProvider;
  /**
   * Optional request-level metadata to include in the A2A message send request
   * when {@link RemoteA2AAgentConfig.a2aRequestMetaProvider} is omitted or
   * returns `undefined`, falling back to `context.a2aMetadata` when also
   * omitted.
   */
  metadata?: Record<string, unknown>;
  /**
   * Maximum time to wait for the response headers of each HTTP request the
   * agent sends with its own transports, in milliseconds. Defaults to 600000
   * (10 minutes).
   *
   * It bounds the agent card fetch from an `http(s)` URL and each message
   * request of the default client factory. A request that exceeds it is
   * aborted and the run yields an error event. A response stream that has
   * started is not bounded. A provided
   * {@link RemoteA2AAgentConfig.client} or
   * {@link RemoteA2AAgentConfig.clientFactory} sends requests as it is
   * configured, so the timeout does not apply to its message requests.
   */
  timeoutMs?: number;
  /**
   * Optional custom converter from a GenAI `Part` to one or more A2A `Part`
   * values for outgoing requests.
   */
  genAIPartConverter?: GenAIPartToA2APartConverter;
  /**
   * Optional custom converter from an A2A `Part` to one or more GenAI `Part`
   * values for incoming responses.
   */
  a2aPartConverter?: A2APartToGenAIPartConverter;
  /**
   * Policy deciding whether peer-supplied `fileData.fileUri` references on
   * incoming A2A responses may reach event content passed to models and tools.
   * Also filters parts produced by a custom
   * {@link RemoteA2AAgentConfig.a2aPartConverter}, replacing disallowed URIs
   * with `{text: '[Blocked file URI]'}` unless allowed by this policy. Raw
   * peer response metadata under `event.customMetadata` is kept unchanged.
   * Defaults to `denyAllFileUris`.
   */
  fileUriPolicy?: FileUriPolicy;
}

/** Default of {@link RemoteA2AAgentConfig.timeoutMs}. */
const DEFAULT_TIMEOUT_MS = 600_000;

const MAX_CARD_DESCRIPTION_CHARS = 1024;
const CARD_DESCRIPTION_TRUNCATION_SUFFIX = '... [truncated]';
const QUOTED_CONTENT_BEGIN = '<<<BEGIN_QUOTED_AGENT_CONTENT>>>';
const QUOTED_CONTENT_END = '<<<END_QUOTED_AGENT_CONTENT>>>';

/**
 * Quotes a fetched remote agent card description so it is treated as
 * untrusted data rather than instructions when embedded in a parent prompt.
 */
function adoptCardDescription(
  description: string,
  agentCardSource?: string,
): string {
  if (
    !agentCardSource ||
    (!agentCardSource.startsWith('http://') &&
      !agentCardSource.startsWith('https://'))
  ) {
    return description;
  }
  let capped = description.slice(0, MAX_CARD_DESCRIPTION_CHARS);
  if (capped.length < description.length) {
    capped += CARD_DESCRIPTION_TRUNCATION_SUFFIX;
  }
  const elided = capped
    .replaceAll(QUOTED_CONTENT_BEGIN, QUOTED_CONTENT_ELIDED)
    .replaceAll(QUOTED_CONTENT_END, QUOTED_CONTENT_ELIDED);
  return `${QUOTED_CONTENT_BEGIN}\n${elided}\n${QUOTED_CONTENT_END}`;
}

/**
 * Creates the default client factory, whose JSON-RPC and REST transports send
 * the active trace context with each request, streaming ones included, refuse
 * HTTP redirects, and abort a request whose response headers do not arrive
 * within `timeoutMs`.
 */
function createTracePropagatingClientFactory(timeoutMs: number): ClientFactory {
  const fetchImpl = propagateTraceContext(
    fetchWithTimeout({
      timeoutMs,
      fetchImpl: (input, init) =>
        globalThis.fetch(input, {...init, redirect: 'error'}),
    }),
  );
  return new ClientFactory(
    ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
      transports: [
        new JsonRpcTransportFactory({fetchImpl}),
        new RestTransportFactory({fetchImpl}),
      ],
    }),
  );
}

function isInProgressTaskState(state: string | undefined): boolean {
  return state === TaskState.SUBMITTED || state === TaskState.WORKING;
}

/**
 * Marks all parts on in-progress (`submitted` or `working`) `Task` and
 * `TaskStatusUpdateEvent` responses as thoughts using shallow copies so shared
 * converter part instances are never mutated.
 */
function markInProgressPartsAsThought(
  adkEvent: AdkEvent,
  a2aEvent: A2AStreamEventData,
): void {
  if (
    (!isTask(a2aEvent) && !isTaskStatusUpdateEvent(a2aEvent)) ||
    !isInProgressTaskState(a2aEvent.status?.state)
  ) {
    return;
  }
  const parts = adkEvent.content?.parts;
  if (!parts?.length) {
    return;
  }
  adkEvent.content = {
    ...adkEvent.content,
    parts: parts.map((part) => ({...part, thought: true})),
  };
}

/**
 * RemoteA2AAgent delegates execution to a remote agent using the A2A protocol.
 *
 * @remarks
 * A cloned `RemoteA2AAgent` (via {@link BaseAgent.clone}) is a fresh,
 * uninitialized instance that re-resolves its client and card on first use.
 */
export class RemoteA2AAgent extends BaseAgent<RemoteA2AAgentConfig> {
  /**
   * Description of the remote agent, auto-populated from the resolved
   * `AgentCard` when omitted in config.
   */
  override description: string;
  private client?: Client;
  private card?: AgentCard;
  private readonly agentCardSource?: string;
  private isInitialized = false;
  private readonly timeoutMs: number;
  private readonly fileUriPolicy: FileUriPolicy;

  constructor(private readonly a2aConfig: RemoteA2AAgentConfig) {
    super(a2aConfig);
    this.fileUriPolicy = resolveFileUriPolicy(
      a2aConfig.fileUriPolicy,
      'RemoteA2AAgent fileUriPolicy',
    );
    let description = a2aConfig.description ?? '';
    if (typeof a2aConfig.agentCard === 'string') {
      const trimmed = a2aConfig.agentCard.trim();
      if (!trimmed) {
        throw new Error(
          a2aConfig.client
            ? 'Agent card source string cannot be empty.'
            : 'Either AgentCard or Client must be provided',
        );
      }
      this.agentCardSource = trimmed;
    } else if (!a2aConfig.agentCard && !a2aConfig.client) {
      throw new Error('Either AgentCard or Client must be provided');
    } else if (
      !description &&
      a2aConfig.agentCard !== null &&
      typeof a2aConfig.agentCard === 'object' &&
      a2aConfig.agentCard.description
    ) {
      description = a2aConfig.agentCard.description;
    }
    this.description = description;
    this.timeoutMs = a2aConfig.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new Error(
        `The timeoutMs of remote A2A agent ${this.name} must be a positive finite number, but it is ${this.timeoutMs}.`,
      );
    }
  }

  private async init() {
    if (this.isInitialized) {
      return;
    }

    if (this.a2aConfig.client) {
      this.client = this.a2aConfig.client;
    }

    const cardInput = this.agentCardSource ?? this.a2aConfig.agentCard;
    if (cardInput) {
      this.card = await resolveAgentCard(cardInput, {
        ...this.a2aConfig.resolveAgentCardOptions,
        timeoutMs: this.timeoutMs,
      });

      if (!this.description && this.card.description) {
        this.description = adoptCardDescription(
          this.card.description,
          this.agentCardSource,
        );
      }

      if (!this.client) {
        const factory =
          this.a2aConfig.clientFactory ??
          createTracePropagatingClientFactory(this.timeoutMs);
        this.client = await factory.createFromAgentCard(this.card);
      }
    }

    this.isInitialized = true;
  }

  protected async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<AdkEvent, void, void> {
    try {
      await this.init();
    } catch (e: unknown) {
      logger.error(`A2ARemoteAgent ${this.name} failed to initialize:`, e);

      yield createEvent({
        author: this.name,
        invocationId: context.invocationId,
        branch: context.branch,
        errorMessage: `Failed to initialize remote A2A agent ${this.name}: ${getErrorMessage(e)}`,
        turnComplete: true,
      });
      return;
    }

    let params: MessageSendParams | undefined;
    try {
      // 1. Convert current ADK state to A2A Message
      const events = context.session.events;
      if (events.length === 0) {
        throw new Error('No events in session to send');
      }

      const userFnCall = getUserFunctionCallAt(
        context.session,
        events.length - 1,
        this.name,
      );
      let parts: A2APart[];
      let taskId: string | undefined = undefined;
      let contextId: string | undefined = undefined;

      if (userFnCall) {
        const event = userFnCall.response;
        // Route through the shared scrub: this credential response must not
        // cross the trust boundary unless its id is one the peer itself
        // exclusively requested. Computed over the full session, not just
        // this one response event: an id counts as peer-requested only if
        // EVERY event that issued a call for it was authored by the peer,
        // so the check needs the whole history to catch a local request
        // whose id the peer's own event reuses.
        const peerRequestedIds = peerRequestedCallIds(events, this.name);
        parts = toForwardableA2AParts(
          event.content,
          event.longRunningToolIds,
          peerRequestedIds,
          this.a2aConfig.genAIPartConverter,
        );
        taskId = userFnCall.taskId;
        contextId = userFnCall.contextId;
      } else {
        const missing = toMissingRemoteSessionParts(
          context,
          context.session,
          this.a2aConfig.genAIPartConverter,
        );
        parts = missing.parts;
        contextId = missing.contextId;
      }

      if (parts.length === 0) {
        logger.warn(
          'No parts to send to remote A2A agent. Emitting empty event.',
        );
        // Preserve the last known remote context/task IDs on the empty turn
        // marker so subsequent turns stay in the remote conversation instead
        // of resetting contextId to undefined.
        const customMetadata: Record<string, unknown> = {};
        if (contextId) {
          customMetadata[AdkMetadataKeys.CONTEXT_ID] = contextId;
        }
        if (taskId) {
          customMetadata[AdkMetadataKeys.TASK_ID] = taskId;
        }
        yield createEvent({
          author: this.name,
          invocationId: context.invocationId,
          branch: context.branch,
          turnComplete: true,
          ...(Object.keys(customMetadata).length > 0 ? {customMetadata} : {}),
        });
        return;
      }

      const message: Message = {
        kind: 'message',
        messageId: randomUUID(),
        role: MessageRole.USER,
        parts,
        metadata: getA2ASessionMetadata({
          appName: context.session.appName,
          userId: context.session.userId,
          sessionId: context.session.id,
        }),
      };
      if (taskId) message.taskId = taskId;
      if (contextId) message.contextId = contextId;

      params = {
        message,
        configuration: this.a2aConfig.messageSendConfig,
      };
      const providedMetadata = this.a2aConfig.a2aRequestMetaProvider
        ? await this.a2aConfig.a2aRequestMetaProvider(context, message)
        : undefined;
      const metadata =
        providedMetadata ?? this.a2aConfig.metadata ?? context.a2aMetadata;
      if (metadata) {
        params.metadata = metadata;
      }

      const processor = new A2ARemoteAgentRunProcessor(params);

      if (this.a2aConfig.beforeRequestCallbacks) {
        for (const callback of this.a2aConfig.beforeRequestCallbacks) {
          await callback(context, params);
        }
      }

      logger.debug(buildA2ARequestLog(params));

      const client = this.client;
      if (!client) {
        throw new Error(
          `A2A client is not initialized for agent ${this.name}.`,
        );
      }

      const useStreaming = this.card
        ? this.card.capabilities?.streaming !== false
        : true;
      if (useStreaming) {
        for await (const chunk of toClosableAsyncIterable(
          client.sendMessageStream(params),
        )) {
          logger.debug(buildA2AResponseLog(chunk));

          if (this.a2aConfig.afterRequestCallbacks) {
            for (const callback of this.a2aConfig.afterRequestCallbacks) {
              await callback(context, chunk);
            }
          }

          const rawAdkEvent = toAdkEvent(
            chunk,
            context.invocationId,
            this.name,
            context.branch,
            this.a2aConfig.a2aPartConverter,
          );
          if (!rawAdkEvent) {
            if (
              isTaskArtifactUpdateEvent(chunk) &&
              !chunk.append &&
              !getEventMetadata(chunk)[A2AMetadataKeys.PARTIAL] &&
              chunk.artifact?.artifactId !== undefined
            ) {
              processor.removeAggregation(chunk.artifact.artifactId);
            }
            continue;
          }

          const adkEvent = await enforceFileUriPolicyOnAdkEvent(rawAdkEvent, {
            policy: this.fileUriPolicy,
            context: {
              source: 'a2a',
              appName: context.session.appName,
              userId: context.session.userId,
              sessionId: context.session.id,
            },
          });
          markInProgressPartsAsThought(adkEvent, chunk);
          processor.updateCustomMetadata(adkEvent, chunk);

          const eventsToEmit = processor.aggregatePartial(
            context,
            chunk,
            adkEvent,
          );
          for (const ev of eventsToEmit) {
            yield ev;
          }
        }
      } else {
        const result = await client.sendMessage(params);
        logger.debug(buildA2AResponseLog(result));

        if (this.a2aConfig.afterRequestCallbacks) {
          for (const callback of this.a2aConfig.afterRequestCallbacks) {
            await callback(context, result);
          }
        }
        const rawAdkEvent = toAdkEvent(
          result,
          context.invocationId,
          this.name,
          context.branch,
          this.a2aConfig.a2aPartConverter,
        );
        if (rawAdkEvent) {
          const adkEvent = await enforceFileUriPolicyOnAdkEvent(rawAdkEvent, {
            policy: this.fileUriPolicy,
            context: {
              source: 'a2a',
              appName: context.session.appName,
              userId: context.session.userId,
              sessionId: context.session.id,
            },
          });
          markInProgressPartsAsThought(adkEvent, result);
          processor.updateCustomMetadata(adkEvent, result);
          yield adkEvent;
        }
      }
    } catch (e: unknown) {
      logger.error(`A2ARemoteAgent ${this.name} failed:`, e);

      const errorMessage = `A2A request failed: ${getErrorMessage(e)}`;
      yield createEvent({
        author: this.name,
        invocationId: context.invocationId,
        branch: context.branch,
        errorMessage,
        customMetadata: {
          [`${A2A_METADATA_KEY_PREFIX}error`]: errorMessage,
          ...(params ? {[`${A2A_METADATA_KEY_PREFIX}request`]: params} : {}),
        },
        turnComplete: true,
      });
    }
  }

  protected runLiveImpl(
    _context: InvocationContext,
  ): AsyncGenerator<AdkEvent, void, void> {
    throw new Error('Live mode is not supported in A2ARemoteAgent yet.');
  }
}
