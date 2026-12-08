/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Blob, Content} from '@google/genai';

import {
  createEventsCompactionConfig,
  type EventsCompactionConfig,
} from '../apps/events_compaction_config.js';
import type {ResumabilityConfig} from '../apps/resumability_config.js';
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
import {BaseAgent} from './base_agent.js';
import {
  type ContextCacheConfig,
  createContextCacheConfig,
  type ResolvedContextCacheConfig,
} from './context_cache_config.js';
import {LiveRequestQueue} from './live_request_queue.js';
import {RunConfig} from './run_config.js';
import {TranscriptionEntry} from './transcription_entry.js';

/**
 * Base serialized state record for resumable agents.
 */
export type BaseAgentState = Record<string, unknown>;

function defineOwnProperty<T>(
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

function copyStateRecord(state: object): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state)) {
    defineOwnProperty(copy, key, value);
  }
  return copy;
}

/**
 * Creates a shallow copy of a {@link BaseAgentState} record.
 *
 * @param params Optional initial state properties.
 * @returns A new {@link BaseAgentState} record.
 */
export function createBaseAgentState(
  params: BaseAgentState = {},
): BaseAgentState {
  return copyStateRecord(params);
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
   * Context cache configuration applied to LLM agents in this invocation.
   */
  contextCacheConfig?: ContextCacheConfig;
  /**
   * Serialized state of each agent in this invocation, keyed by agent name.
   */
  agentStates?: Record<string, Record<string, unknown>>;
  /**
   * End-of-agent completion status for each agent in this invocation, keyed by
   * agent name.
   */
  endOfAgents?: Record<string, boolean>;
  /**
   * Resumability configuration applied to all agents under this invocation.
   */
  resumabilityConfig?: ResumabilityConfig;
  /**
   * Sliding-window event compaction configuration applied after this
   * invocation completes.
   */
  eventsCompactionConfig?: EventsCompactionConfig;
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

  /**
   * Function call IDs of `NodeTool` invocations that completed synchronously
   * in this invocation (shared across cloned child contexts).
   */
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
   * Context cache configuration applied to LLM agents in this invocation.
   */
  readonly contextCacheConfig?: ResolvedContextCacheConfig;

  /**
   * Serialized state of each agent in this invocation, keyed by agent name.
   */
  agentStates: Record<string, Record<string, unknown>>;

  /**
   * End-of-agent completion status for each agent in this invocation, keyed by
   * agent name.
   */
  endOfAgents: Record<string, boolean>;

  /**
   * Resumability configuration applied to all agents under this invocation.
   */
  readonly resumabilityConfig?: ResumabilityConfig;

  /**
   * Sliding-window event compaction configuration applied after this
   * invocation completes. Plugins may override this in `beforeRunCallback`.
   */
  eventsCompactionConfig?: EventsCompactionConfig;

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
    this.contextCacheConfig =
      params.contextCacheConfig !== undefined
        ? createContextCacheConfig(params.contextCacheConfig)
        : undefined;
    this.agentStates = params.agentStates ?? {};
    this.endOfAgents = params.endOfAgents ?? {};
    this.resumabilityConfig = params.resumabilityConfig;
    this.eventsCompactionConfig =
      params.eventsCompactionConfig !== undefined
        ? createEventsCompactionConfig(params.eventsCompactionConfig)
        : undefined;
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
   * Whether the current invocation supports pausing and resuming.
   */
  get isResumable(): boolean {
    return Boolean(this.resumabilityConfig?.isResumable);
  }

  /**
   * Sets or clears the checkpoint state of `agentName` in this invocation.
   *
   * - If `endOfAgent` is `true`, marks the agent as finished and clears its
   *   serialized state.
   * - Otherwise, if `agentState` is defined, stores a shallow copy of it and
   *   marks `endOfAgents[agentName]` as `false`.
   * - Otherwise, clears both entries so the agent can run again from scratch.
   *
   * @param agentName The agent name to update.
   * @param options Optional state payload and end-of-agent flag.
   */
  setAgentState<S extends object = BaseAgentState>(
    agentName: string,
    options?: {agentState?: S; endOfAgent?: boolean},
  ): void {
    if (options?.endOfAgent) {
      defineOwnProperty(this.endOfAgents, agentName, true);
      delete this.agentStates[agentName];
    } else if (options?.agentState != null) {
      defineOwnProperty(
        this.agentStates,
        agentName,
        copyStateRecord(options.agentState),
      );
      defineOwnProperty(this.endOfAgents, agentName, false);
    } else {
      delete this.endOfAgents[agentName];
      delete this.agentStates[agentName];
    }
  }

  /**
   * Clears the checkpoint state of all descendant sub-agents of `agentName`
   * in this invocation.
   *
   * @param agentName The ancestor agent whose sub-agent states should be reset.
   */
  resetSubAgentStates(agentName: string): void {
    const agent = this.agent?.findAgent(agentName);
    if (!agent) {
      return;
    }

    for (const subAgent of agent.subAgents) {
      this.setAgentState(subAgent.name);
      this.resetSubAgentStates(subAgent.name);
    }
  }

  /**
   * Reconstructs `agentStates` and `endOfAgents` from events recorded for the
   * current invocation when resumability is enabled.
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

      if (event.actions.endOfAgent) {
        defineOwnProperty(this.endOfAgents, key, true);
        delete this.agentStates[key];
      } else if (event.actions.agentState != null) {
        defineOwnProperty(
          this.agentStates,
          key,
          copyStateRecord(event.actions.agentState),
        );
        defineOwnProperty(this.endOfAgents, key, false);
      } else if (
        event.author !== 'user' &&
        event.content &&
        !Object.hasOwn(this.agentStates, key)
      ) {
        defineOwnProperty(this.agentStates, key, createBaseAgentState());
        defineOwnProperty(this.endOfAgents, key, false);
      }
    }
  }

  /**
   * Returns events from the current session, optionally filtered by the
   * current invocation and/or branch.
   *
   * @internal
   */
  getEvents(options?: {
    currentInvocation?: boolean;
    currentBranch?: boolean;
  }): Event[] {
    let results = this.session?.events ? [...this.session.events] : [];
    if (options?.currentInvocation) {
      results = results.filter(
        (event) => event.invocationId === this.invocationId,
      );
    }
    if (options?.currentBranch) {
      let cachedBranchFcIds: Set<string> | undefined;
      const getBranchFcIds = () => {
        if (cachedBranchFcIds === undefined) {
          cachedBranchFcIds = collectBranchFunctionCallIds(
            this.session?.events ?? [],
            this.branch,
          );
        }
        return cachedBranchFcIds;
      };
      results = results.filter((event) =>
        isBranchMatch(event, this.branch, getBranchFcIds),
      );
    }
    return results;
  }

  /**
   * Records that a `NodeTool` function call completed synchronously within
   * this invocation so pause tracking does not stall before summarization.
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
   * Returns the long-running function call IDs on `event` that are still
   * unresolved and should pause a resumable invocation.
   *
   * @internal
   */
  getUnresolvedLongRunningCallIds(event: Event): string[] {
    if (!this.isResumable || event.partial) {
      return [];
    }

    const longRunningToolIds = event.longRunningToolIds;
    if (!longRunningToolIds?.length) {
      return [];
    }

    const functionCalls = getFunctionCalls(event);
    if (functionCalls.length === 0) {
      return [];
    }

    const longRunningIdSet = new Set(longRunningToolIds);
    const events = this.session?.events ?? [];
    let eventIndex = -1;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].id === event.id) {
        eventIndex = i;
        break;
      }
    }

    const unresolved: string[] = [];
    for (const fc of functionCalls) {
      if (!fc.id || !longRunningIdSet.has(fc.id)) {
        continue;
      }
      if (this.isCompletedNodeToolCall(fc.id)) {
        continue;
      }
      if (
        eventIndex !== -1 &&
        isResolvedBySubBranchUserEvent(events, eventIndex, fc.id)
      ) {
        continue;
      }
      unresolved.push(fc.id);
    }

    return unresolved;
  }

  /**
   * Returns whether the invocation should pause after yielding `event`.
   *
   * An invocation pauses when resumability is enabled and `event` is a
   * non-partial event containing at least one unresolved long-running function
   * call (excluding synchronously completed `NodeTool` calls and calls already
   * answered on a descendant user sub-branch).
   *
   * @param event The event to inspect.
   * @returns `true` if the invocation should pause after this event.
   */
  shouldPauseInvocation(event: Event): boolean {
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

function collectBranchFunctionCallIds(
  events: readonly Event[],
  branch: string | undefined,
): Set<string> {
  const ids = new Set<string>();
  if (!branch) {
    return ids;
  }
  const descendantPrefix = `${branch}.`;
  for (const branchEvent of events) {
    if (
      branchEvent.branch &&
      (branchEvent.branch === branch ||
        branchEvent.branch.startsWith(descendantPrefix))
    ) {
      for (const fc of getFunctionCalls(branchEvent)) {
        if (fc.id !== undefined) {
          ids.add(fc.id);
        }
      }
    }
  }
  return ids;
}

function isBranchMatch(
  event: Event,
  branch: string | undefined,
  getBranchFcIds: () => Set<string>,
): boolean {
  if (event.author === 'user') {
    const frs = getFunctionResponses(event);
    if (frs.length > 0 && branch) {
      const frIds = frs
        .map((fr) => fr.id)
        .filter((id): id is string => id !== undefined);
      if (frIds.length > 0) {
        const branchFcIds = getBranchFcIds();
        if (!frIds.some((id) => branchFcIds.has(id))) {
          return false;
        }
      }
    }

    if (
      event.branch == null ||
      branch == null ||
      event.branch === branch ||
      (Boolean(branch) &&
        branchPathFromString(event.branch).isDescendantOf(
          branchPathFromString(branch),
        ))
    ) {
      return true;
    }
    return false;
  }

  return event.branch === branch;
}

function isResolvedBySubBranchUserEvent(
  events: readonly Event[],
  eventIndex: number,
  callId: string,
): boolean {
  for (let i = eventIndex + 1; i < events.length; i++) {
    const later = events[i];
    if (
      later.author === 'user' &&
      later.branch &&
      branchPathFromString(later.branch).getRunIds().has(callId)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Tracks unresolved long-running function call IDs observed across an event
 * stream so agents pause on genuine interrupts while continuing when a
 * `NodeTool` completes synchronously within the same step.
 *
 * @internal
 */
export class PauseTracker {
  private readonly pendingCallIds = new Set<string>();
  private lastContext?: InvocationContext;

  observe(context: InvocationContext, event: Event): void {
    this.lastContext = context;
    for (const callId of context.getUnresolvedLongRunningCallIds(event)) {
      this.pendingCallIds.add(callId);
    }
    this.pruneCompletedNodeToolCalls(context);
  }

  get shouldPause(): boolean {
    if (this.lastContext) {
      this.pruneCompletedNodeToolCalls(this.lastContext);
    }
    return this.pendingCallIds.size > 0;
  }

  private pruneCompletedNodeToolCalls(context: InvocationContext): void {
    for (const callId of this.pendingCallIds) {
      if (context.isCompletedNodeToolCall(callId)) {
        this.pendingCallIds.delete(callId);
      }
    }
  }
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
