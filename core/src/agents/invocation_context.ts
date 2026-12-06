/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Blob, Content} from '@google/genai';

import {ResumabilityConfig} from '../apps/resumability_config.js';
import {SessionArtifactService} from '../artifacts/session_artifact_service.js';
import {BaseCredentialService} from '../auth/credential_service/base_credential_service.js';
import {
  Event,
  getFunctionCalls,
  getFunctionResponses,
} from '../events/event.js';
import {BaseMemoryService} from '../memory/base_memory_service.js';
import {PluginManager} from '../plugins/plugin_manager.js';
import {BaseSessionService} from '../sessions/base_session_service.js';
import {Session} from '../sessions/session.js';
import {AsyncQueue} from '../utils/async_queue.js';
import {newId} from '../utils/id_provider.js';
import {branchPathFromString} from '../workflow/branch_path.js';

import {ActiveStreamingTool} from './active_streaming_tool.js';
import type {BaseAgent} from './base_agent.js';
import type {ContextCacheConfig} from './context_cache_config.js';
import {LiveRequestQueue} from './live_request_queue.js';
import {RunConfig} from './run_config.js';
import {TranscriptionEntry} from './transcription_entry.js';

/**
 * Base state payload for checkpointing resumable agent invocations.
 */
export type BaseAgentState = Record<string, unknown>;

/**
 * Creates a {@link BaseAgentState} object.
 *
 * @param params Optional partial state properties to copy.
 * @returns A new {@link BaseAgentState} object.
 */
export function createBaseAgentState(
  params: BaseAgentState = {},
): BaseAgentState {
  return {...params};
}

/**
 * Workflow: data exposed to `{Class.field}` and `<Class.field from source_node>`
 * instruction placeholders when an LlmAgent runs as a workflow node. Populated by
 * `LLMAgentWrapper`; absent for ordinary (non-workflow) agent runs, in which case
 * those placeholders are left untouched.
 */
export interface WorkflowInstructionScope {
  /** The current node's input, exposing fields for `{Class.field}`. */
  input?: unknown;
  /** Predecessor node outputs keyed by node name, for `<Class.field from node>`. */
  outputsByNode?: Record<string, unknown>;
}

/**
 * Stores an audio chunk cached for live streaming.
 *
 * When `runConfig.saveLiveBlob` is true, a live session adds one entry for
 * each audio chunk to {@link InvocationContext.inputRealtimeCache} or
 * {@link InvocationContext.outputRealtimeCache}, and removes the entries when
 * it saves the audio of a turn.
 */
export interface RealtimeCacheEntry {
  /** The role that created this audio chunk, typically `'user'` or `'model'`. */
  role: string;
  /** The audio data chunk. */
  data: Blob;
  /**
   * Timestamp when the audio chunk was received, in Unix epoch milliseconds
   * (matching {@link Event.timestamp}).
   */
  timestamp: number;
}

/**
 * The parameters for creating an invocation context.
 */
export interface InvocationContextParams {
  artifactService?: SessionArtifactService;
  sessionService?: BaseSessionService;
  memoryService?: BaseMemoryService;
  credentialService?: BaseCredentialService;
  invocationId: string;
  branch?: string;
  agent?: BaseAgent;
  userContent?: Content;
  session: Session;
  endInvocation?: boolean;
  transcriptionCache?: TranscriptionEntry[];
  /**
   * The initial cache of incoming live audio chunks. When this is omitted and
   * `runConfig.saveLiveBlob` is true, the constructor creates an empty cache.
   */
  inputRealtimeCache?: RealtimeCacheEntry[];
  /**
   * The initial cache of outgoing live audio chunks. When this is omitted and
   * `runConfig.saveLiveBlob` is true, the constructor creates an empty cache.
   */
  outputRealtimeCache?: RealtimeCacheEntry[];
  runConfig?: RunConfig;
  activeStreamingTools?: Record<string, ActiveStreamingTool>;
  pluginManager: PluginManager;
  abortSignal?: AbortSignal;
  workflowInstructionScope?: WorkflowInstructionScope;
  isolationScope?: string;
  /** Nesting depth of node-as-tool executions; used to bound recursion. */
  nodeToolDepth?: number;
  liveRequestQueue?: LiveRequestQueue;
  liveSessionResumptionHandle?: string;
  /**
   * Request-level metadata passed from an incoming A2A request or caller.
   */
  a2aMetadata?: Record<string, unknown>;
  /**
   * Context cache configuration applied to LLM requests in this invocation.
   */
  contextCacheConfig?: ContextCacheConfig;
  /**
   * Serialized checkpoint states keyed by agent name or node path.
   */
  agentStates?: Record<string, Record<string, unknown>>;
  /**
   * Per-agent completion flags keyed by agent name or node path.
   */
  endOfAgents?: Record<string, boolean>;
  /**
   * The resumability config that applies to all agents under this invocation.
   */
  resumabilityConfig?: ResumabilityConfig;
}

/**
 * A unique symbol to identify {@link LlmCallsLimitExceededError} instances.
 */
const LLM_CALLS_LIMIT_EXCEEDED_ERROR_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.llmCallsLimitExceededError',
);

/**
 * Error thrown when the number of LLM calls in an invocation exceeds {@link RunConfig.maxLlmCalls}.
 */
export class LlmCallsLimitExceededError extends Error {
  readonly [LLM_CALLS_LIMIT_EXCEEDED_ERROR_SIGNATURE_SYMBOL] = true;

  constructor(message: string) {
    super(message);
    this.name = 'LlmCallsLimitExceededError';
    Object.setPrototypeOf(this, LlmCallsLimitExceededError.prototype);
  }
}

/**
 * Type guard to check if an object is an instance of {@link LlmCallsLimitExceededError}.
 *
 * @param obj The object to check.
 * @returns True if the object is an instance of {@link LlmCallsLimitExceededError}.
 */
export function isLlmCallsLimitExceededError(
  obj: unknown,
): obj is LlmCallsLimitExceededError {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    LLM_CALLS_LIMIT_EXCEEDED_ERROR_SIGNATURE_SYMBOL in obj &&
    obj[LLM_CALLS_LIMIT_EXCEEDED_ERROR_SIGNATURE_SYMBOL] === true
  );
}

/**
 * A container to keep track of the cost of invocation.
 *
 * While we don't expect the metrics captured here to be a direct
 * representative of monetary cost incurred in executing the current
 * invocation, they in some ways have an indirect effect.
 */
class InvocationCostManager {
  private numberOfLlmCalls: number = 0;
  readonly completedNodeToolCallIds = new Set<string>();

  /**
   * Increments the number of llm calls and enforces the limit.
   *
   * @param runConfig the run config of the invocation.
   * @throws If number of llm calls made exceed the set threshold.
   */
  incrementAndEnforceLlmCallsLimit(runConfig?: RunConfig) {
    this.numberOfLlmCalls++;

    if (
      runConfig &&
      runConfig.maxLlmCalls! > 0 &&
      this.numberOfLlmCalls > runConfig.maxLlmCalls!
    ) {
      throw new LlmCallsLimitExceededError(
        `Max number of llm calls limit of ${runConfig.maxLlmCalls!} exceeded`,
      );
    }
  }
}

/**
 * An invocation context represents the data of a single invocation of an agent.
 *
 * An invocation:
 *     1. Starts with a user message and ends with a final response.
 *     2. Can contain one or multiple agent calls.
 *     3. Is handled by runner.runAsync().
 *
 *   An invocation runs an agent until it does not request to transfer to
 * another agent.
 *
 *   An agent call:
 *     1. Is handled by agent.runAsync().
 *     2. Ends when agent.runAsync() ends.
 *
 *   An LLM agent call is an agent with a BaseLLMFlow.
 *  An LLM agent call can contain one or multiple steps.
 *
 *  An LLM agent runs steps in a loop until:
 *    1. A final response is generated.
 *    2. The agent transfers to another agent.
 *    3. `endInvocation` is set to true by any callbacks or tools.
 *
 *  A step:
 *    1. Calls the LLM only once and yields its response.
 *   2. Calls the tools and yields their responses if requested.
 *
 *  The summarization of the function response is considered another step, since
 *  it is another llm call.
 *  A step ends when it's done calling llm and tools, or if `endInvocation`
 *  is set to true at any time.
 *
 *  ```
 *     ┌─────────────────────── invocation ──────────────────────────┐
 *     ┌──────────── llm_agent_call_1 ────────────┐ ┌─ agent_call_2 ─┐
 *     ┌──── step_1 ────────┐ ┌───── step_2 ──────┐
 *     [call_llm] [call_tool] [call_llm] [transfer]
 *  ```
 */
export class InvocationContext {
  readonly artifactService?: SessionArtifactService;
  readonly sessionService?: BaseSessionService;
  readonly memoryService?: BaseMemoryService;
  readonly credentialService?: BaseCredentialService;

  /**
   * The id of this invocation context.
   */
  readonly invocationId: string;

  /**
   * The branch of the invocation context.
   *
   * The format is like agent_1.agent_2.agent_3, where agent_1 is the parent of
   * agent_2, and agent_2 is the parent of agent_3.
   *
   * Branch is used when multiple sub-agents shouldn't see their peer agents'
   * conversation history.
   */
  branch?: string;

  /**
   * The agent driving this invocation.
   *
   * Unset when the root being run is a bare {@link BaseNode} — a `Workflow`
   * handed straight to the `Runner` — because there is no agent in play at
   * that level. Nodes deeper in the graph that *are* agents get their own
   * contexts with this set. Mirrors adk-python, whose field is
   * `BaseAgent | BaseNode | None` and which passes `None` on the node path.
   *
   * Most code reaches this from inside an agent's own execution, where it is
   * always set; prefer {@link requireAgent} there, so a broken invariant
   * fails by name rather than as a property access on `undefined`.
   */
  agent?: BaseAgent;

  /**
   * The user content that started this invocation.
   */
  readonly userContent?: Content;

  /**
   * The current session of this invocation context.
   */
  readonly session: Session;

  /**
   * Whether to end this invocation.
   * Set to `true` in callbacks or tools to terminate this invocation.
   */
  endInvocation: boolean;

  /**
   * Caches necessary, data audio or contents, that are needed by transcription.
   */
  transcriptionCache?: TranscriptionEntry[];

  /**
   * The incoming live audio chunks that are not saved yet.
   *
   * When `runConfig.saveLiveBlob` is true, a live session adds each audio
   * chunk that the user sends, and removes the chunks when it saves the audio
   * of a turn. The cache is created empty in that case, so that the contexts
   * copied from this one share the array. Propagated across
   * {@link InvocationContext.clone} and child agent contexts.
   */
  inputRealtimeCache?: RealtimeCacheEntry[];

  /**
   * The outgoing live audio chunks that are not saved yet.
   *
   * When `runConfig.saveLiveBlob` is true, a live session adds each audio
   * chunk that the model returns, and removes the chunks when it saves the
   * audio of a turn or of an interrupted response. The cache is created empty
   * in that case, so that the contexts copied from this one share the array.
   * Propagated across {@link InvocationContext.clone} and child agent contexts.
   */
  outputRealtimeCache?: RealtimeCacheEntry[];

  /**
   * Configurations for live agents under this invocation.
   */
  runConfig?: RunConfig;

  /**
   * A container to keep track of different kinds of costs incurred as a part of
   * this invocation.
   *
   * This is shared across every agent context of the same invocation (see the
   * constructor) so run-wide limits such as `maxLlmCalls` are enforced for the
   * whole invocation rather than resetting for each agent/sub-agent.
   */
  private readonly invocationCostManager: InvocationCostManager;

  /**
   * The running streaming tools of this invocation.
   */
  activeStreamingTools?: Record<string, ActiveStreamingTool>;

  /**
   * The manager for keeping track of plugins in this invocation.
   */
  pluginManager: PluginManager;

  readonly abortSignal?: AbortSignal;

  /**
   * An optional channel into which a running tool can push events to be
   * interleaved into the agent's output stream. Set by the LLM flow around tool
   * execution so a {@link NodeTool} (running a node/workflow) can surface the
   * node's intermediate and interrupt events. Cleared once tools finish.
   */
  eventQueue?: AsyncQueue<Event>;

  /**
   * Workflow: field-resolution scope for `{Class.field}` /
   * `<Class.field from node>` instruction placeholders (set by
   * `LLMAgentWrapper`).
   */
  workflowInstructionScope?: WorkflowInstructionScope;

  /**
   * Workflow: the isolation scope of the node this context runs in. Events
   * carrying a different scope are withheld from this agent's LLM request.
   */
  isolationScope?: string;

  /**
   * Nesting depth of node-as-tool ({@link NodeTool}) executions in this
   * invocation. Incremented each time a node runs as a tool (via a depth+1
   * clone), so `NodeTool` can bound `node -> tool -> node` recursion.
   */
  readonly nodeToolDepth: number;

  /**
   * The live request queue feeding the model on the bidirectional (live) path.
   * Set only for invocations started via `runner.runLive`.
   */
  liveRequestQueue?: LiveRequestQueue;

  /**
   * The most recent session resumption handle observed on the live path.
   * Updated as the server emits resumption updates so a reconnect can restore
   * server-side state instead of replaying history. Mutable by design.
   */
  liveSessionResumptionHandle?: string;

  /**
   * Request-level metadata passed from an incoming A2A request or caller.
   */
  readonly a2aMetadata?: Record<string, unknown>;

  /**
   * Context cache configuration applied to LLM requests in this invocation.
   */
  readonly contextCacheConfig?: ContextCacheConfig;

  /**
   * Serialized checkpoint state of each agent in this invocation.
   */
  readonly agentStates: Record<string, Record<string, unknown>>;

  /**
   * Completion status of each agent in this invocation.
   */
  readonly endOfAgents: Record<string, boolean>;

  /**
   * The resumability configuration applied to all agents in this invocation.
   */
  readonly resumabilityConfig?: ResumabilityConfig;

  /**
   * @param params The parameters for creating an invocation context.
   */
  constructor(params: InvocationContextParams) {
    this.artifactService = params.artifactService;
    this.sessionService = params.sessionService;
    this.memoryService = params.memoryService;
    this.credentialService = params.credentialService;
    this.invocationId = params.invocationId;
    this.branch = params.branch;
    this.agent = params.agent;
    this.userContent = params.userContent;
    this.session = params.session;
    this.endInvocation = params.endInvocation || false;
    this.transcriptionCache = params.transcriptionCache;
    // With saveLiveBlob, both caches exist from the start. A context that is
    // copied from this one before any audio arrives then shares its arrays,
    // so audio that one sub-agent leaves cached is saved by the next flush.
    const saveLiveBlob = params.runConfig?.saveLiveBlob;
    this.inputRealtimeCache =
      params.inputRealtimeCache ?? (saveLiveBlob ? [] : undefined);
    this.outputRealtimeCache =
      params.outputRealtimeCache ?? (saveLiveBlob ? [] : undefined);
    this.runConfig = params.runConfig;
    this.activeStreamingTools = params.activeStreamingTools;
    this.pluginManager = params.pluginManager;
    this.abortSignal = params.abortSignal;
    this.workflowInstructionScope = params.workflowInstructionScope;
    this.isolationScope = params.isolationScope;
    this.nodeToolDepth = params.nodeToolDepth ?? 0;
    this.a2aMetadata = params.a2aMetadata;
    this.contextCacheConfig = params.contextCacheConfig;
    this.agentStates = params.agentStates ?? {};
    this.endOfAgents = params.endOfAgents ?? {};
    this.resumabilityConfig = params.resumabilityConfig;
    // Inherit the parent invocation's cost manager when one is available.

    // Child contexts created for sub-agents, agent transfers and loop
    // iterations (via createInvocationContext / createBranchCtxForSubAgent)
    // carry the parent context's fields over, so reusing its cost manager
    // keeps a single, shared LLM-call counter for the entire invocation.
    // Only a brand-new invocation (e.g. from the Runner) starts a fresh one.
    this.invocationCostManager =
      (params as {invocationCostManager?: InvocationCostManager})
        .invocationCostManager ?? new InvocationCostManager();
    this.liveRequestQueue = params.liveRequestQueue;
    this.liveSessionResumptionHandle = params.liveSessionResumptionHandle;
  }

  /**
   * The app name of the current session.
   */
  get appName() {
    return this.session.appName;
  }

  /**
   * The user ID of the current session.
   */
  get userId() {
    return this.session.userId;
  }

  /**
   * Returns whether the current invocation is resumable.
   */
  get isResumable(): boolean {
    return Boolean(this.resumabilityConfig?.isResumable);
  }

  /**
   * Sets or clears the checkpointed state of an agent in this invocation.
   *
   * This helper is a checkpointing primitive and is not yet wired into
   * `Runner` or the orchestrator execution loops.
   *
   * - If `options.endOfAgent` is `true`, marks the agent finished and clears
   *   its stored state.
   * - Otherwise, if `options.agentState` is provided, stores it and marks
   *   `endOfAgents[agentName]` as `false`.
   * - Otherwise, removes both entries so the agent starts fresh.
   */
  setAgentState<S extends object = BaseAgentState>(
    agentName: string,
    options: {agentState?: S | null; endOfAgent?: boolean} = {},
  ): void {
    const {agentState, endOfAgent = false} = options;
    if (endOfAgent) {
      defineOwnStateEntry(this.endOfAgents, agentName, true);
      delete this.agentStates[agentName];
    } else if (agentState != null) {
      defineOwnStateEntry(
        this.agentStates,
        agentName,
        Object.fromEntries(Object.entries(agentState)),
      );
      defineOwnStateEntry(this.endOfAgents, agentName, false);
    } else {
      delete this.endOfAgents[agentName];
      delete this.agentStates[agentName];
    }
  }

  /**
   * Resets the checkpointed state of all descendant sub-agents of `agentName`.
   *
   * This helper is a checkpointing primitive and is not yet wired into
   * `Runner` or the orchestrator execution loops.
   */
  resetSubAgentStates(agentName: string): void {
    if (!this.agent) {
      return;
    }
    const targetAgent = this.agent.findAgent(agentName);
    if (!targetAgent) {
      return;
    }
    for (const subAgent of targetAgent.subAgents) {
      this.setAgentState(subAgent.name);
      this.resetSubAgentStates(subAgent.name);
    }
  }

  /**
   * Populates {@link agentStates} and {@link endOfAgents} from current
   * invocation events when resumability is enabled.
   *
   * This helper is a checkpointing primitive and is not yet wired into
   * `Runner` or the orchestrator execution loops.
   */
  populateInvocationAgentStates(): void {
    if (!this.isResumable) {
      return;
    }
    for (const event of this.getEvents({currentInvocation: true})) {
      const key = event.nodeInfo?.path || event.author;
      if (!key) {
        continue;
      }
      if (event.actions?.endOfAgent) {
        defineOwnStateEntry(this.endOfAgents, key, true);
        delete this.agentStates[key];
      } else if (event.actions?.agentState != null) {
        defineOwnStateEntry(this.agentStates, key, event.actions.agentState);
        defineOwnStateEntry(this.endOfAgents, key, false);
      } else if (
        event.author !== 'user' &&
        event.content &&
        (!Object.hasOwn(this.agentStates, key) || !this.agentStates[key])
      ) {
        defineOwnStateEntry(this.agentStates, key, createBaseAgentState());
        defineOwnStateEntry(this.endOfAgents, key, false);
      }
    }
  }

  /**
   * Returns events from the current session, optionally filtered by the
   * current invocation and/or current branch.
   *
   * @internal
   */
  getEvents(
    options: {currentInvocation?: boolean; currentBranch?: boolean} = {},
  ): Event[] {
    const {currentInvocation = false, currentBranch = false} = options;
    let results = this.session?.events ?? [];
    if (currentInvocation) {
      results = results.filter(
        (event) => event.invocationId === this.invocationId,
      );
    }
    if (currentBranch) {
      let branchFcIds: Set<string> | undefined;
      const getBranchFunctionCallIds = (): Set<string> => {
        if (branchFcIds !== undefined) {
          return branchFcIds;
        }
        branchFcIds = new Set<string>();
        if (!this.branch) {
          return branchFcIds;
        }
        const descendantPrefix = `${this.branch}.`;
        for (const branchEvent of this.session?.events ?? []) {
          if (
            branchEvent.branch &&
            (branchEvent.branch === this.branch ||
              branchEvent.branch.startsWith(descendantPrefix))
          ) {
            for (const fc of getFunctionCalls(branchEvent)) {
              if (fc.id !== undefined) {
                branchFcIds.add(fc.id);
              }
            }
          }
        }
        return branchFcIds;
      };

      const selfBranchPath = this.branch
        ? branchPathFromString(this.branch)
        : undefined;

      results = results.filter((event) => {
        if (event.author === 'user') {
          const frs = getFunctionResponses(event);
          if (frs.length > 0 && this.branch && this.session) {
            const branchIds = getBranchFunctionCallIds();
            const frIds = frs
              .map((fr) => fr.id)
              .filter((id): id is string => id !== undefined);
            if (frIds.length > 0 && !frIds.some((id) => branchIds.has(id))) {
              return false;
            }
          }
          if (
            event.branch === undefined ||
            event.branch === null ||
            this.branch === undefined ||
            this.branch === null ||
            event.branch === this.branch
          ) {
            return true;
          }
          if (selfBranchPath) {
            return branchPathFromString(event.branch).isDescendantOf(
              selfBranchPath,
            );
          }
          return false;
        }
        return event.branch === this.branch;
      });
    }
    return [...results];
  }

  /**
   * Records that a `NodeTool` function call completed synchronously with a
   * `functionResponse` in this invocation so `PauseTracker` does not
   * pause on its `longRunningToolIds` entry.
   *
   * @internal
   */
  markCompletedNodeToolCall(callId: string): void {
    this.invocationCostManager.completedNodeToolCallIds.add(callId);
  }

  /**
   * Returns whether `callId` was completed synchronously by a `NodeTool`.
   *
   * @internal
   */
  isCompletedNodeToolCall(callId: string): boolean {
    return this.invocationCostManager.completedNodeToolCallIds.has(callId);
  }

  /**
   * Returns long-running function call IDs on `event` that remain unresolved
   * (excluding partial events, synchronously completed `NodeTool` calls, and
   * calls resolved by a subsequent sub-branch user event).
   *
   * @internal
   */
  getUnresolvedLongRunningCallIds(event: Event): string[] {
    return getUnresolvedLongRunningCallIds(
      this.session,
      event,
      this.invocationCostManager.completedNodeToolCallIds,
    );
  }

  /**
   * Returns whether to pause the invocation right after `event` because the
   * invocation is resumable and the event carries an unresolved long-running
   * function call.
   */
  shouldPauseInvocation(event: Event): boolean {
    if (!this.isResumable || event.partial) {
      return false;
    }
    return this.getUnresolvedLongRunningCallIds(event).length > 0;
  }

  /**
   * Tracks number of llm calls made.
   *
   * @throws If number of llm calls made exceed the set threshold.
   */
  incrementLlmCallCount() {
    this.invocationCostManager.incrementAndEnforceLlmCallsLimit(this.runConfig);
  }

  /**
   * Returns a copy of this context with `overrides` applied. The spread carries
   * every own field over (including the shared cost manager), so the copy keeps
   * a single LLM-call counter for the invocation.
   *
   * Note: this copies own enumerable fields by value — scalar mutable fields
   * (e.g. `endInvocation`) are decoupled from the original, while object-valued
   * fields (`session`, …) stay shared by reference.
   */
  clone(overrides: Partial<InvocationContextParams> = {}): InvocationContext {
    return new InvocationContext({...this, ...overrides});
  }
}

export function newInvocationContextId(): string {
  return `e-${newId()}`;
}

/**
 * The agent driving `ctx`, for code that only runs because one is.
 *
 * An LLM flow, an agent transfer, a tool call: each is reached from inside an
 * agent's own execution, so {@link InvocationContext.agent} is set by
 * construction. Going through here says that out loud, and turns a violated
 * assumption into a named error rather than a property access on `undefined`
 * several frames away.
 *
 * A free function rather than an accessor on the class, because a good deal of
 * code (and most tests) passes a duck-typed context object; a getter would be
 * simply absent on those, which fails less clearly than not having the agent.
 *
 * @throws if the invocation is driving a bare node rather than an agent.
 */
export function requireAgent(ctx: InvocationContext): BaseAgent {
  if (!ctx.agent) {
    throw new Error(
      'InvocationContext.agent is not set: this invocation is running a node ' +
        'directly, so there is no agent at this level.',
    );
  }
  return ctx.agent;
}

function defineOwnStateEntry<T>(
  record: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(record, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function getUnresolvedLongRunningCallIds(
  session: Session | undefined,
  event: Event,
  completedNodeToolCallIds: ReadonlySet<string>,
): string[] {
  if (event.partial || !event.longRunningToolIds?.length) {
    return [];
  }
  const functionCalls = getFunctionCalls(event);
  if (functionCalls.length === 0) {
    return [];
  }
  const longRunningIds = new Set(event.longRunningToolIds);
  const events = session?.events ?? [];
  let eventIndex = -1;
  if (event.id) {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].id === event.id) {
        eventIndex = i;
        break;
      }
    }
  }
  const subsequentEvents =
    eventIndex !== -1 ? events.slice(eventIndex + 1) : [];

  const unresolvedIds: string[] = [];
  for (const fc of functionCalls) {
    if (
      !fc.id ||
      !longRunningIds.has(fc.id) ||
      completedNodeToolCallIds.has(fc.id)
    ) {
      continue;
    }
    const callId = fc.id;
    const isResolvingSubBranch = subsequentEvents.some(
      (e) =>
        e.author === 'user' &&
        Boolean(e.branch) &&
        branchPathFromString(e.branch).getRunIds().has(callId),
    );
    if (!isResolvingSubBranch) {
      unresolvedIds.push(callId);
    }
  }
  return unresolvedIds;
}

/**
 * Tracks whether a step or sub-agent run should pause after its stream finishes,
 * clearing pending call IDs when a synchronous `NodeTool` completes without
 * interrupting and emits a `functionResponse` within the same step.
 *
 * @internal
 */
export class PauseTracker {
  private readonly pendingCallIds = new Set<string>();

  observe(ctx: InvocationContext, event: Event): void {
    if (!ctx.isResumable || event.partial) {
      return;
    }
    for (const id of ctx.getUnresolvedLongRunningCallIds(event)) {
      this.pendingCallIds.add(id);
    }
    if (this.pendingCallIds.size > 0) {
      for (const fr of getFunctionResponses(event)) {
        if (fr.id && ctx.isCompletedNodeToolCall(fr.id)) {
          this.pendingCallIds.delete(fr.id);
        }
      }
    }
  }

  get shouldPause(): boolean {
    return this.pendingCallIds.size > 0;
  }
}
