/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Content,
  FunctionDeclaration,
  GroundingMetadata,
  Type,
} from '@google/genai';
import {isEqual} from 'lodash-es';

import {BaseAgent} from '../agents/base_agent.js';
import {
  createContextCacheConfig,
  type ResolvedContextCacheConfig,
} from '../agents/context_cache_config.js';
import {isLlmAgent} from '../agents/llm_agent.js';
import {Event} from '../events/event.js';
import {InMemoryMemoryService} from '../memory/in_memory_memory_service.js';
import {Runner} from '../runner/runner.js';
import type {
  AppendEventRequest,
  BaseSessionService,
  CreateSessionRequest,
  DeleteSessionRequest,
  GetSessionRequest,
} from '../sessions/base_session_service.js';
import {InMemorySessionService} from '../sessions/in_memory_session_service.js';
import {
  defineStateProperty,
  isInternalStateKey,
  publicState,
} from '../sessions/internal_state.js';
import type {CompositeSessionKey, Session} from '../sessions/session.js';
import {sha256Hex} from '../utils/hash_utils.js';
import {GoogleLLMVariant} from '../utils/variant_utils.js';

import {State} from '../sessions/state.js';

import {BaseTool, RunAsyncToolRequest} from './base_tool.js';
import {ForwardingArtifactService} from './forwarding_artifact_service.js';

import {Aclosing} from '../utils/context_utils.js';
import {parseWithSchema} from '../utils/schema.js';
import {isZodSchema} from '../utils/simple_zod_to_json.js';

type LlmAgentInstance = typeof isLlmAgent extends (
  obj: unknown,
) => obj is infer T
  ? T
  : never;

function excludeNone<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => excludeNone(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (val !== null && val !== undefined) {
        defineStateProperty(result, key, excludeNone(val));
      }
    }
    return result as T;
  }
  return value;
}

function validateAndStripAgentInput(
  agent: LlmAgentInstance,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('AgentTool input args must be a plain object.');
  }
  const schema = isZodSchema(agent.inputSchema)
    ? agent.inputSchema
    : (agent.inputSchemaSource ?? agent.inputSchema);
  const validated = parseWithSchema(schema, args);
  return excludeNone(validated);
}

function validateAndStripAgentOutput(
  agent: LlmAgentInstance,
  mergedText: string,
): unknown {
  const parsed: unknown = JSON.parse(mergedText);
  const validated =
    typeof agent.validateOutput === 'function'
      ? agent.validateOutput(parsed)
      : parseWithSchema(
          isZodSchema(agent.outputSchema)
            ? agent.outputSchema
            : (agent.outputSchemaSource ?? agent.outputSchema),
          parsed,
        );
  return excludeNone(validated);
}

/**
 * The configuration of the agent tool.
 */
export interface AgentToolConfig {
  /**
   * The reference to the agent instance.
   */
  agent: BaseAgent;

  /**
   * Whether to skip summarization of the agent output.
   */
  skipSummarization?: boolean;

  /**
   * Whether to inherit plugins registered on the parent runner context.
   * Defaults to `true`, so parent plugins observe and gate nested child runs
   * (including persistent child session checks such as
   * {@link ToolCallIntegrityPlugin}). Set to `false` to isolate the child
   * runner and restore plugin-free nested execution.
   */
  includePlugins?: boolean;

  /**
   * Whether to isolate child sessions in an LRU-bounded in-memory store
   * weakly keyed by the parent session service.
   *
   * Useful when wrapping `VertexAiSessionService` or another custom
   * `BaseSessionService` that cannot partition sessions by derived child
   * `appName`s (custom services can also opt in directly by setting
   * `[{@link ISOLATE_CHILD_SESSIONS_SYMBOL}] = true`).
   * Setting this to `false` never disables isolation for
   * `VertexAiSessionService` or symbol-marked services.
   */
  isolateChildSessions?: boolean;

  /**
   * Whether to forward `GroundingMetadata` from the last child response event
   * with content into `toolContext.state` at `temp:_adk_grounding_metadata`
   * when present (leaving any prior value unchanged if omitted). Defaults to
   * `false`.
   */
  propagateGroundingMetadata?: boolean;
}

/**
 * A unique symbol to identify ADK agent classes.
 * Defined once and shared by all BaseTool instances.
 */
const AGENT_TOOL_SIGNATURE_SYMBOL = Symbol.for('google.adk.agentTool');

/**
 * Type guard to check if an object is an instance of BaseTool.
 * @param obj The object to check.
 * @returns True if the object is an instance of BaseTool, false otherwise.
 */
export function isAgentTool(obj: unknown): obj is AgentTool {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    AGENT_TOOL_SIGNATURE_SYMBOL in obj &&
    obj[AGENT_TOOL_SIGNATURE_SYMBOL] === true
  );
}

/** Prefix for framework-managed state keys omitted from child sessions. */
const ADK_STATE_PREFIX = '_adk';

/** Maximum readable prefix length kept in derived child `appName`s. */
const MAX_CHILD_APP_PREFIX_LENGTH = 48;

/** Maximum cache TTL in seconds propagated to nested {@link AgentTool} runs. */
const MAX_CHILD_AGENT_CACHE_TTL_SECONDS = 300;

function resolveChildContextCacheConfig(
  parentConfig: ResolvedContextCacheConfig | undefined,
): ResolvedContextCacheConfig | undefined {
  if (parentConfig === undefined) {
    return undefined;
  }
  if (parentConfig.ttlSeconds <= MAX_CHILD_AGENT_CACHE_TTL_SECONDS) {
    return createContextCacheConfig(parentConfig);
  }
  return createContextCacheConfig({
    ...parentConfig,
    ttlSeconds: MAX_CHILD_AGENT_CACHE_TTL_SECONDS,
  });
}

/** Maximum child sessions cached per isolated `VertexAiSessionService` store. */
export const MAX_ISOLATED_CHILD_SESSIONS = 1024;

const VERTEX_AI_SESSION_SERVICE_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.vertexAiSessionService',
);

/**
 * Symbol (`Symbol.for('google.adk.agentTool.isolateChildSessions')`) that a
 * custom `BaseSessionService` wrapper (such as one delegating to
 * `VertexAiSessionService`) can define as `true` to opt into isolated,
 * LRU-bounded child session storage in {@link AgentTool}.
 */
export const ISOLATE_CHILD_SESSIONS_SYMBOL = Symbol.for(
  'google.adk.agentTool.isolateChildSessions',
);

/** Options for {@link resolveChildSessionService}. */
export interface ResolveChildSessionServiceOptions {
  /**
   * Whether to isolate child sessions in an LRU-bounded in-memory store weakly
   * keyed by the parent session service. Setting this to `false` never disables
   * isolation for `VertexAiSessionService` or services marked with
   * `Symbol.for('google.adk.agentTool.isolateChildSessions')`
   * (`ISOLATE_CHILD_SESSIONS_SYMBOL`).
   */
  isolateChildSessions?: boolean;
}

function toSessionMapKey(key: CompositeSessionKey): string {
  return JSON.stringify([key.appName, key.userId, key.sessionId]);
}

class BoundedChildSessionService extends InMemorySessionService {
  private readonly lruKeys = new Map<string, CompositeSessionKey>();
  private readonly deletingKeys = new Set<string>();

  constructor(private readonly maxSessions = MAX_ISOLATED_CHILD_SESSIONS) {
    super();
  }

  private touchSessionKey(key: CompositeSessionKey): void {
    const mapKey = toSessionMapKey(key);
    if (this.deletingKeys.has(mapKey)) {
      return;
    }
    this.lruKeys.delete(mapKey);
    this.lruKeys.set(mapKey, key);
  }

  override async createSession(
    request: CreateSessionRequest,
  ): Promise<Session> {
    const session = await super.createSession(request);
    this.touchSessionKey({
      appName: session.appName,
      userId: session.userId,
      sessionId: session.id,
    });
    while (this.lruKeys.size > this.maxSessions) {
      const oldest = this.lruKeys.entries().next().value;
      if (!oldest) {
        break;
      }
      const [oldestMapKey, oldestSessionKey] = oldest;
      this.lruKeys.delete(oldestMapKey);
      await this.deleteSession(oldestSessionKey);
    }
    return session;
  }

  override async getSession(
    request: GetSessionRequest,
  ): Promise<Session | undefined> {
    const session = await super.getSession(request);
    if (session) {
      this.touchSessionKey({
        appName: request.appName,
        userId: request.userId,
        sessionId: request.sessionId,
      });
    }
    return session;
  }

  override async deleteSession(request: DeleteSessionRequest): Promise<void> {
    const mapKey = toSessionMapKey(request);
    this.lruKeys.delete(mapKey);
    this.deletingKeys.add(mapKey);
    try {
      await super.deleteSession(request);
    } finally {
      this.deletingKeys.delete(mapKey);
    }
  }

  override async appendEvent(request: AppendEventRequest): Promise<Event> {
    const event = await super.appendEvent(request);
    const key: CompositeSessionKey = {
      appName: request.session.appName,
      userId: request.session.userId,
      sessionId: request.session.id,
    };
    if (this.lruKeys.has(toSessionMapKey(key))) {
      this.touchSessionKey(key);
    }
    return event;
  }
}

/**
 * Dedicated child session stores for parent session services that cannot
 * partition by arbitrary `appName` (such as `VertexAiSessionService`, which
 * ignores `appName` when `agentEngineId` is set or rejects derived names
 * otherwise). Keyed weakly by parent service instance and LRU-bounded so
 * repeated child calls reuse their child session without leaking memory or
 * crossing parent services or callers.
 */
const isolatedChildSessionServices = new WeakMap<
  BaseSessionService,
  BoundedChildSessionService
>();

function requiresIsolatedChildSessions(obj: unknown): boolean {
  if (typeof obj !== 'object' || obj === null) {
    return false;
  }
  return (
    (VERTEX_AI_SESSION_SERVICE_SIGNATURE_SYMBOL in obj &&
      obj[VERTEX_AI_SESSION_SERVICE_SIGNATURE_SYMBOL] === true) ||
    (ISOLATE_CHILD_SESSIONS_SYMBOL in obj &&
      obj[ISOLATE_CHILD_SESSIONS_SYMBOL] === true)
  );
}

/**
 * Returns the child session service used by {@link AgentTool} for a parent
 * session service, isolating `VertexAiSessionService` instances, services
 * marked with `ISOLATE_CHILD_SESSIONS_SYMBOL`, and callers requesting
 * `isolateChildSessions: true` into a dedicated LRU-bounded in-memory store.
 */
export function resolveChildSessionService(
  parentSessionService: BaseSessionService | undefined,
  options?: ResolveChildSessionServiceOptions,
): BaseSessionService {
  if (!parentSessionService) {
    return new InMemorySessionService();
  }
  if (
    options?.isolateChildSessions !== true &&
    !requiresIsolatedChildSessions(parentSessionService)
  ) {
    return parentSessionService;
  }
  let childService = isolatedChildSessionServices.get(parentSessionService);
  if (!childService) {
    childService = new BoundedChildSessionService();
    isolatedChildSessionServices.set(parentSessionService, childService);
  }
  return childService;
}

/**
 * Derives a deterministic, monotonic, collision-free `appName` for an
 * {@link AgentTool} child runner from `(parentAppName, childAgentName)`.
 *
 * Hashing the JSON tuple prevents delimiter ambiguity, isolates cross-app
 * callers wrapping same-named helper agents, breaks multi-hop cycles such as
 * `A -> B -> A` and `A -> A -> A`, and stays at most 125 characters so it fits
 * inside `DatabaseSessionService`'s 191-character `app_name` column.
 */
export function deriveChildAppName(
  parentAppName: string | undefined,
  childAgentName: string,
): string {
  const safePrefix = childAgentName
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, MAX_CHILD_APP_PREFIX_LENGTH);
  const digest = sha256Hex(
    JSON.stringify([parentAppName ?? null, childAgentName]),
  );
  return `${safePrefix}__agent_tool_${digest}`;
}

function propagateGroundingMetadataIfPresent(
  state: State,
  shouldPropagate: boolean,
  groundingMetadata: GroundingMetadata | undefined,
): void {
  if (shouldPropagate && groundingMetadata) {
    state.set('temp:_adk_grounding_metadata', groundingMetadata);
  }
}

/**
 * A tool that wraps an agent.
 *
 * This tool allows an agent to be called as a tool within a larger
 * application. The agent's input schema is used to define the tool's input
 * parameters, and the agent's output is returned as the tool's result.
 *
 * Child invocations run under an isolated per-parent `appName` derived via
 * `deriveChildAppName` (using an LRU-bounded dedicated child
 * `InMemorySessionService` when the parent uses `VertexAiSessionService`,
 * defines {@link ISOLATE_CHILD_SESSIONS_SYMBOL}
 * (`Symbol.for('google.adk.agentTool.isolateChildSessions')`) as `true`, or sets
 * `isolateChildSessions: true` in `AgentToolConfig`), propagate non-internal
 * `app:` updates across turns, strip `_adk*` keys from parent-to-child state
 * propagation, and isolate ADK-internal (`__adk_internal_*`) and `temp:` keys
 * in both directions.
 *
 * @param config The configuration of the agent tool.
 */
export class AgentTool extends BaseTool {
  /** A unique symbol to identify ADK agent tool class. */
  readonly [AGENT_TOOL_SIGNATURE_SYMBOL] = true;

  private readonly agent: BaseAgent;

  private readonly skipSummarization: boolean;

  private readonly includePlugins: boolean;

  private readonly isolateChildSessions: boolean;

  /**
   * Whether `GroundingMetadata` from the last child response event with
   * content is forwarded to `toolContext.state` at
   * `temp:_adk_grounding_metadata`.
   */
  readonly propagateGroundingMetadata: boolean;

  constructor(config: AgentToolConfig) {
    super({
      name: config.agent.name,
      description: config.agent.description || '',
    });
    this.agent = config.agent;
    this.skipSummarization = config.skipSummarization || false;
    this.includePlugins = config.includePlugins ?? true;
    this.isolateChildSessions = config.isolateChildSessions ?? false;
    this.propagateGroundingMetadata =
      config.propagateGroundingMetadata ?? false;
  }

  override _getDeclaration(): FunctionDeclaration {
    let declaration: FunctionDeclaration;

    if (isLlmAgent(this.agent) && this.agent.inputSchema) {
      declaration = {
        name: this.name,
        description: this.description,
        // TODO(b/425992518): We should not use the agent's input schema as is.
        // It should be validated and possibly transformed first.
        parameters: this.agent.inputSchema,
      };
    } else {
      declaration = {
        name: this.name,
        description: this.description,
        parameters: {
          type: Type.OBJECT,
          properties: {
            'request': {
              type: Type.STRING,
            },
          },
          required: ['request'],
        },
      };
    }

    if (this.apiVariant !== GoogleLLMVariant.GEMINI_API) {
      const hasOutputSchema = isLlmAgent(this.agent) && this.agent.outputSchema;
      declaration.response = hasOutputSchema
        ? {type: Type.OBJECT}
        : {type: Type.STRING};
    }

    return declaration;
  }

  override async runAsync({
    args,
    toolContext,
  }: RunAsyncToolRequest): Promise<unknown> {
    // Note: skipSummarization is intentionally not propagated to
    // toolContext.actions here. Setting it on the shared EventActions would
    // leak onto the tool-response event returned to the parent agent, causing
    // isFinalResponse() to treat that event as terminal and prematurely
    // terminate the parent's run loop. The sub-agent's output is already
    // returned verbatim below, which is the intended effect of
    // skipSummarization.

    const hasInputSchema = isLlmAgent(this.agent) && this.agent.inputSchema;
    if (hasInputSchema && isLlmAgent(this.agent)) {
      args = validateAndStripAgentInput(this.agent, args);
    }
    const content: Content = {
      role: 'user',
      parts: [
        {
          // TODO(b/425992518): Args should be validated against the agent's
          // input schema before being forwarded.
          text: hasInputSchema
            ? JSON.stringify(args)
            : (args['request'] as string),
        },
      ],
    };

    const parentAppName =
      toolContext.invocationContext.appName ??
      toolContext.invocationContext.session?.appName;
    const childAppName = deriveChildAppName(parentAppName, this.agent.name);

    const childSessionService = resolveChildSessionService(
      toolContext.invocationContext.sessionService,
      {isolateChildSessions: this.isolateChildSessions},
    );

    const runner = new Runner({
      appName: childAppName,
      agent: this.agent,
      artifactService: new ForwardingArtifactService(toolContext),
      sessionService: childSessionService,
      memoryService:
        toolContext.invocationContext.memoryService ??
        new InMemoryMemoryService(),
      credentialService: toolContext.invocationContext.credentialService,
      plugins: this.includePlugins
        ? [...(toolContext.invocationContext.pluginManager?.getPlugins() ?? [])]
        : undefined,
      contextCacheConfig: resolveChildContextCacheConfig(
        toolContext.invocationContext.contextCacheConfig,
      ),
    });

    // Strip ADK-internal, _adk*, and temp: keys so internal and framework
    // control-plane state stays isolated to its owning session while
    // non-internal app:/user:/session keys propagate across turns.
    const parentState = Object.fromEntries(
      Object.entries(publicState(toolContext.state.toRecord())).filter(
        ([key]) =>
          !key.startsWith(State.TEMP_PREFIX) &&
          !key.startsWith(ADK_STATE_PREFIX),
      ),
    );
    const session = await runner.sessionService.getOrCreateSession({
      appName: childAppName,
      userId: toolContext.invocationContext.userId,
      sessionId: toolContext.invocationContext.session.id,
      state: parentState,
    });

    // A reused session still holds the state from the previous call, so carry
    // over whatever non-internal parent state changed since then. Internal state
    // keys stay isolated per app boundary and are not shared across AgentTool
    // calls unless backed by a custom cross-app BaseCredentialService.
    const stateDelta = Object.fromEntries(
      Object.entries(parentState).filter(
        ([key, value]) =>
          !isEqual(
            Object.hasOwn(session.state, key) ? session.state[key] : undefined,
            value,
          ),
      ),
    );

    if (toolContext.abortSignal?.aborted) {
      return '';
    }

    let lastContent: Content | undefined;
    let lastErrorMessage: string | undefined;
    let lastGroundingMetadata: GroundingMetadata | undefined;
    for await (const event of new Aclosing(
      runner.runAsync({
        userId: session.userId,
        sessionId: session.id,
        newMessage: content,
        stateDelta: Object.keys(stateDelta).length > 0 ? stateDelta : undefined,
        abortSignal: toolContext.abortSignal,
      }),
    )) {
      if (toolContext.abortSignal?.aborted) {
        return;
      }

      if (event.actions.stateDelta) {
        const filteredDelta = Object.fromEntries(
          Object.entries(event.actions.stateDelta).filter(
            ([key]) =>
              !key.startsWith(State.TEMP_PREFIX) && !isInternalStateKey(key),
          ),
        );
        if (Object.keys(filteredDelta).length > 0) {
          toolContext.state.update(filteredDelta);
        }
      }

      if (event.errorMessage) {
        lastErrorMessage = event.errorMessage;
      }
      if (event.content?.parts?.length) {
        lastContent = event.content;
        lastGroundingMetadata = event.groundingMetadata;
      }
    }

    if (!lastContent?.parts?.length) {
      return lastErrorMessage ?? '';
    }

    const hasOutputSchema = isLlmAgent(this.agent) && this.agent.outputSchema;
    // Exclude thoughts from the merged text.
    const mergedText = lastContent.parts
      .filter((part) => !part.thought)
      .map((part) => part.text)
      .filter((text) => text)
      .join('\n');

    if (!mergedText && lastErrorMessage) {
      propagateGroundingMetadataIfPresent(
        toolContext.state,
        this.propagateGroundingMetadata,
        lastGroundingMetadata,
      );
      return lastErrorMessage;
    }

    if (hasOutputSchema && isLlmAgent(this.agent)) {
      const toolResult = validateAndStripAgentOutput(this.agent, mergedText);
      propagateGroundingMetadataIfPresent(
        toolContext.state,
        this.propagateGroundingMetadata,
        lastGroundingMetadata,
      );
      return toolResult;
    }

    // TODO - b/425992518: In case of output schema, the output should be
    // validated against that schema before being returned.
    const toolResult = hasOutputSchema ? JSON.parse(mergedText) : mergedText;
    propagateGroundingMetadataIfPresent(
      toolContext.state,
      this.propagateGroundingMetadata,
      lastGroundingMetadata,
    );
    return toolResult;
  }
}
