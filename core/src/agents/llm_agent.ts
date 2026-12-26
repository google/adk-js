/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  GenerateContentConfig,
  Modality,
  Schema,
  type ContentUnion,
  type FunctionCall,
  type GroundingMetadata,
  type Part,
} from '@google/genai';
import {FinishTaskTool} from '../tools/finish_task_tool.js';
import {
  getRegisteredGoogleSearchAgentToolFactory,
  isGoogleSearchTool,
  type GoogleSearchAgentToolFactory,
} from '../tools/google_search_tool.js';
import {
  isSetModelResponseTool,
  SET_MODEL_RESPONSE_TOOL_NAME,
  SetModelResponseTool,
} from '../tools/set_model_response_tool.js';
import {
  getRegisteredDiscoveryEngineSearchTool,
  isVertexAiSearchTool,
  type DiscoveryEngineSearchToolConstructor,
} from '../tools/vertex_ai_search_tool.js';
import {AsyncQueue} from '../utils/async_queue.js';
import {Aclosing} from '../utils/context_utils.js';
import {isBaseNode, type BaseNode} from '../workflow/base_node.js';
import {NodeContext} from '../workflow/node_context.js';
import {isNodeTool, NodeTool} from '../workflow/nodes/node_tool.js';
import {runLlmAgentAsNode} from '../workflow/run_llm_agent_as_node.js';

import {z as z3} from 'zod/v3';
import {z as z4} from 'zod/v4';

import {BaseCodeExecutor} from '../code_executors/base_code_executor.js';
import {InputValidationError} from '../errors/input_validation_error.js';

import {
  createEvent,
  createNewEventId,
  Event,
  getFunctionCalls,
  getFunctionResponses,
  isContentlessUserEvent,
  isEvent,
  isFinalResponse,
  populateClientFunctionCallId,
} from '../events/event.js';
import {
  createEventActions,
  isDefaultEventActions,
} from '../events/event_actions.js';

import {BaseExampleProvider} from '../examples/base_example_provider.js';
import {Example} from '../examples/example.js';
import {BaseLlm, isBaseLlm} from '../models/base_llm.js';
import {BaseLlmConnection} from '../models/base_llm_connection.js';
import {
  appendInstructions,
  LlmRequest,
  systemInstructionIncludes,
} from '../models/llm_request.js';
import {LlmResponse} from '../models/llm_response.js';
import {LLMRegistry} from '../models/registry.js';
import type {BasePlanner} from '../planners/base_planner.js';
import {isBuiltInPlanner} from '../planners/built_in_planner.js';

import {BaseTool, isBaseTool} from '../tools/base_tool.js';
import {BaseToolset, isBaseToolset} from '../tools/base_toolset.js';

import {
  defineStateProperty,
  isInternalStateKey,
} from '../sessions/internal_state.js';
import type {Session} from '../sessions/session.js';
import {isSegmentPrefix} from '../utils/branch_trie.js';
import {isInvocationCancellation} from '../utils/error_utils.js';
import {logger} from '../utils/logger.js';
import {ActiveStreamingTool} from './active_streaming_tool.js';
import {Context} from './context.js';

import {
  recordInference,
  recordSendData,
} from '../telemetry/api/instrumentation.js';
import {parseWithSchema, SchemaLike} from '../utils/schema.js';
import {isZodObject, zodObjectToSchema} from '../utils/simple_zod_to_json.js';
import {BaseAgent, BaseAgentConfig} from './base_agent.js';
import {
  BaseLlmRequestProcessor,
  BaseLlmResponseProcessor,
} from './processors/base_llm_processor.js';

import {
  findMatchingFunctionCall,
  generateAuthEvent,
  generateRequestConfirmationEvent,
  getLongRunningFunctionCalls,
  handleFunctionCallsAsync,
  handleFunctionCallsLive,
} from './functions.js';

import {AUTH_PREPROCESSOR} from '../auth/auth_preprocessor.js';
import {BaseContextCompactor} from '../context/base_context_compactor.js';
import {
  getTrailingCallPauseState,
  hasPausedTrailingEvent,
  InvocationContext,
  isLastBranchEventPaused,
  PauseTracker,
  requireAgent,
} from './invocation_context.js';
import {LiveRequest, LiveRequestQueue} from './live_request_queue.js';
import {
  AGENT_TRANSFER_LLM_REQUEST_PROCESSOR,
  getTransferTargets,
} from './processors/agent_transfer_llm_request_processor.js';
import {
  applyLiveAffectiveAndProactivityConfig,
  BASIC_LLM_REQUEST_PROCESSOR,
  resolveShouldUseSetModelResponseTool,
} from './processors/basic_llm_request_processor.js';
import {
  CODE_EXECUTION_REQUEST_PROCESSOR,
  responseProcessor as CODE_EXECUTION_RESPONSE_PROCESSOR,
} from './processors/code_execution_request_processor.js';
import {CONTENT_REQUEST_PROCESSOR} from './processors/content_request_processor.js';
import {CONTEXT_CACHE_REQUEST_PROCESSOR} from './processors/context_cache_request_processor.js';
import {ContextCompactorRequestProcessor} from './processors/context_compactor_request_processor.js';
import {IDENTITY_LLM_REQUEST_PROCESSOR} from './processors/identity_llm_request_processor.js';
import {
  INSTRUCTIONS_LLM_REQUEST_PROCESSOR,
  SET_MODEL_RESPONSE_INSTRUCTION,
} from './processors/instructions_llm_request_processor.js';
import {INTERACTIONS_REQUEST_PROCESSOR} from './processors/interactions_request_processor.js';
import {
  NL_PLANNING_REQUEST_PROCESSOR,
  NL_PLANNING_RESPONSE_PROCESSOR,
} from './processors/nl_planning_processor.js';
import {REQUEST_CONFIRMATION_LLM_REQUEST_PROCESSOR} from './processors/request_confirmation_llm_request_processor.js';
import {REQUEST_INPUT_LLM_REQUEST_PROCESSOR} from './processors/request_input_llm_request_processor.js';
import {TOOL_FILTER_REQUEST_PROCESSOR} from './processors/tool_filter_request_processor.js';
import {ReadonlyContext} from './readonly_context.js';
import {
  cacheRealtimeAudio,
  flushRealtimeCachesOnControlEvent,
} from './realtime_cache_manager.js';
import {
  isDefaultOutputAudioTranscription,
  shouldIncludeOutputAudioTranscription,
  StreamingMode,
} from './run_config.js';

/**
 * Maximum number of reconnect attempts on transient live connection failure
 * when a session resumption handle is available.
 */
const MAX_LIVE_RECONNECT_ATTEMPTS = 5;

/**
 * Delay before closing the parent connection on agent transfer. Gives the
 * server-side model a moment to flush any pending audio for the final turn
 * before teardown. Mirrors `DEFAULT_TRANSFER_AGENT_DELAY` (1.0s) in the Python
 * ADK live flow; the value is an empirical heuristic, not a guarantee.
 */
const TRANSFER_AGENT_DELAY_MS = 1000;

/**
 * Sentinel thrown from `runReceiveLoop` to break out of the receive iterator
 * and signal `runLiveFlow` to reconnect using the stored resumption handle.
 * Used when the server sends `goAway` or any other recoverable terminal.
 */
class LiveReconnectSignal extends Error {
  constructor(readonly reason: string) {
    super(`live reconnect requested: ${reason}`);
    this.name = 'LiveReconnectSignal';
  }
}

/**
 * Classifies errors that should trigger a reconnect attempt instead of
 * propagating. Matches the Python flow's allowlist of recoverable codes.
 */
function isRecoverableLiveError(err: unknown): boolean {
  if (err instanceof LiveReconnectSignal) return true;
  if (!(err instanceof Error)) return false;
  const code = (err as {code?: unknown}).code;
  // Standard WebSocket close codes treated as transient by the Python flow.
  if (code === 1006 || code === 1011 || code === 1012) {
    return true;
  }
  const message = err.message ?? '';
  return /ConnectionClosed|connection closed|ECONNRESET|socket hang up/i.test(
    message,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function* closeableStream<T>(
  generator: AsyncGenerator<T, void, void>,
): AsyncGenerator<T, void, void> {
  for await (const item of new Aclosing(generator)) {
    yield item;
  }
}

const TEMP_GROUNDING_METADATA_KEY = 'temp:_adk_grounding_metadata';

const RESUME_REQUEST_PROCESSORS = new Set<BaseLlmRequestProcessor>([
  AUTH_PREPROCESSOR,
  REQUEST_CONFIRMATION_LLM_REQUEST_PROCESSOR,
  REQUEST_INPUT_LLM_REQUEST_PROCESSOR,
]);

function propagatesGroundingMetadata(tool: BaseTool): boolean {
  return (
    'propagateGroundingMetadata' in tool &&
    tool.propagateGroundingMetadata === true
  );
}

function isGroundingMetadata(value: unknown): value is GroundingMetadata {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return (
    (proto === null || proto === Object.prototype) &&
    Object.keys(value).length > 0
  );
}

function readTempGroundingMetadata(
  state: Record<string, unknown> | undefined,
): GroundingMetadata | undefined {
  if (state == null || !Object.hasOwn(state, TEMP_GROUNDING_METADATA_KEY)) {
    return undefined;
  }
  const value = state[TEMP_GROUNDING_METADATA_KEY];
  return isGroundingMetadata(value) ? value : undefined;
}

function isCallAnsweredByLaterEvents({
  fc,
  answeredCallsById,
  answeredNameCounts,
}: {
  fc: FunctionCall;
  answeredCallsById: ReadonlyMap<string, ReadonlySet<string | undefined>>;
  answeredNameCounts: Map<string, number>;
}): boolean {
  if (fc.id !== undefined) {
    const names = answeredCallsById.get(fc.id);
    if (!names) {
      return false;
    }
    return fc.name === undefined || names.has(fc.name) || names.has(undefined);
  }
  if (fc.name !== undefined) {
    const count = answeredNameCounts.get(fc.name) ?? 0;
    if (count > 0) {
      answeredNameCounts.set(fc.name, count - 1);
      return true;
    }
  }
  return false;
}

/**
 * Returns the unexecuted non-long-running calls from the current turn's
 * latest non-partial `functionCall` event authored by `agentName` when
 * resumability is enabled and the agent has not yet emitted a subsequent
 * content event on this branch (for example, a trailing call event or a mixed
 * `[fast, lro]` turn recovering from a crash after the `lro` response arrives).
 */
function getUnexecutedAgentFunctionCallEvent(
  invocationContext: InvocationContext,
  agentName: string,
): {sourceEvent: Event; replayEvent: Event} | undefined {
  if (!invocationContext.isResumable) {
    return undefined;
  }
  const branchEvents = invocationContext.getEvents({
    currentInvocation: true,
    currentBranch: true,
  });
  if (
    branchEvents.length === 0 ||
    branchEvents[branchEvents.length - 1].partial
  ) {
    return undefined;
  }

  const answeredCallsById = new Map<string, Set<string | undefined>>();
  const answeredNameCounts = new Map<string, number>();

  for (let i = branchEvents.length - 1; i >= 0; i--) {
    const event = branchEvents[i];
    if (event.partial) {
      continue;
    }

    if (event.author === 'user') {
      if (isContentlessUserEvent(event)) {
        continue;
      }
      const responses = getFunctionResponses(event);
      if (responses.length === 0) {
        return undefined;
      }
      for (const fr of responses) {
        if (fr.id !== undefined) {
          let names = answeredCallsById.get(fr.id);
          if (!names) {
            names = new Set<string | undefined>();
            answeredCallsById.set(fr.id, names);
          }
          names.add(fr.name);
        } else if (fr.name !== undefined) {
          answeredNameCounts.set(
            fr.name,
            (answeredNameCounts.get(fr.name) ?? 0) + 1,
          );
        }
      }
      continue;
    }

    if (getFunctionCalls(event).length > 0) {
      if (event.author !== agentName) {
        return undefined;
      }
      const lroIds = new Set(event.longRunningToolIds ?? []);
      const originalParts = event.content?.parts ?? [];
      const remainingParts: Part[] = [];
      let hasUnexecutedCall = false;
      for (const part of originalParts) {
        const fc = part.functionCall;
        if (!fc) {
          remainingParts.push(part);
          continue;
        }
        if (
          (fc.id !== undefined && lroIds.has(fc.id)) ||
          isCallAnsweredByLaterEvents({
            fc,
            answeredCallsById,
            answeredNameCounts,
          })
        ) {
          continue;
        }
        remainingParts.push(part);
        hasUnexecutedCall = true;
      }
      if (!hasUnexecutedCall) {
        return undefined;
      }
      if (remainingParts.length === originalParts.length) {
        return {sourceEvent: event, replayEvent: event};
      }
      const remainingCallIds = new Set(
        remainingParts
          .map((p) => p.functionCall?.id)
          .filter((id): id is string => id !== undefined),
      );
      const filteredLongRunningToolIds = event.longRunningToolIds?.filter(
        (id) => remainingCallIds.has(id),
      );
      const replayEvent = createEvent({
        ...event,
        content: {
          ...event.content,
          parts: remainingParts,
        },
        longRunningToolIds: filteredLongRunningToolIds ?? [],
      });
      return {sourceEvent: event, replayEvent};
    }

    if (getFunctionResponses(event).length > 0) {
      if (
        event.author === agentName &&
        event.branch === invocationContext.branch &&
        event.content != null
      ) {
        return undefined;
      }
      continue;
    }

    if ((event.content?.parts?.length ?? 0) > 0) {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Whether a function response event answers a call that is not waiting for
 * confirmation, i.e. a parallel call that already ran.
 */
function hasSettledResponses(functionResponseEvent: Event): boolean {
  const awaiting = functionResponseEvent.actions.requestedToolConfirmations;
  return getFunctionResponses(functionResponseEvent).some(
    (response) => !response.id || !Object.hasOwn(awaiting, response.id),
  );
}

const INHERITED_MODEL_RESPONSE_FIELDS = [
  'partial',
  'turnComplete',
  'usageMetadata',
  'modelVersion',
  'cacheCreationTokenCount',
  'cacheMetadata',
] as const satisfies readonly (keyof LlmResponse)[];

function copyIfUnset<K extends keyof LlmResponse>(
  original: LlmResponse,
  replacement: LlmResponse,
  updates: Partial<LlmResponse>,
  field: K,
): void {
  if (replacement[field] === undefined && original[field] !== undefined) {
    updates[field] = original[field];
  }
}

/**
 * Fills the model fields an after-model callback's replacement leaves unset
 * from the response it replaces. Without `partial`, every streamed chunk would
 * look final and be saved to the session; without `usageMetadata`,
 * `modelVersion`, `cacheCreationTokenCount`, or `cacheMetadata`, the call
 * would lose token, model, or cache tracking. Values the replacement sets are
 * kept.
 */
function inheritUnsetModelFields(
  original: LlmResponse,
  replacement: LlmResponse,
): LlmResponse {
  if (replacement === original) {
    return replacement;
  }
  const updates: Partial<LlmResponse> = {};
  for (const field of INHERITED_MODEL_RESPONSE_FIELDS) {
    copyIfUnset(original, replacement, updates, field);
  }
  return Object.keys(updates).length > 0
    ? {...replacement, ...updates}
    : replacement;
}

/**
 * Copies the live-relevant fields from the run config onto the live connect
 * config so the model connection is opened with the caller's modalities,
 * speech, transcription, and model-filtered affective dialog and proactivity
 * settings.
 */
const LIVE_KEYS = [
  'responseModalities',
  'speechConfig',
  'realtimeInputConfig',
  'contextWindowCompression',
] as const;

function applyLiveRunConfig({
  runConfig,
  llmRequest,
  model,
}: {
  runConfig: InvocationContext['runConfig'];
  llmRequest: LlmRequest;
  model: string | undefined;
}): void {
  if (!runConfig) return;
  const liveConfig = (llmRequest.liveConnectConfig ??= {});
  for (const k of LIVE_KEYS) {
    if (runConfig[k] != null) {
      (liveConfig as Record<string, unknown>)[k] = runConfig[k];
    }
  }
  applyLiveAffectiveAndProactivityConfig({
    liveConnectConfig: liveConfig,
    runConfig,
    model: llmRequest.model ?? model,
    preserveWhenUnset: true,
  });
  if (
    runConfig.outputAudioTranscription != null &&
    shouldIncludeOutputAudioTranscription(
      runConfig,
      liveConfig.responseModalities,
    )
  ) {
    liveConfig.outputAudioTranscription = runConfig.outputAudioTranscription;
  } else if (
    ('outputAudioTranscription' in runConfig &&
      runConfig.outputAudioTranscription == null) ||
    isDefaultOutputAudioTranscription(runConfig.outputAudioTranscription)
  ) {
    delete liveConfig.outputAudioTranscription;
  }
  if (runConfig.inputAudioTranscription != null) {
    liveConfig.inputAudioTranscription = runConfig.inputAudioTranscription;
  } else if (
    'inputAudioTranscription' in runConfig &&
    runConfig.inputAudioTranscription == null
  ) {
    delete liveConfig.inputAudioTranscription;
  }
  if (runConfig.sessionResumption != null) {
    liveConfig.sessionResumption = {...runConfig.sessionResumption};
  }
  if (runConfig.supportCfc) {
    liveConfig.responseModalities = [Modality.TEXT];
  }
}

/**
 * Input/output schema type for agent.
 */
export type LlmAgentSchema =
  z3.ZodObject<z3.ZodRawShape> | z4.ZodObject<z4.ZodRawShape> | Schema;

/** An object that can provide an instruction string. */
export type InstructionProvider = (
  context: ReadonlyContext,
) => string | Promise<string>;

/**
 * An object exposing a `getInstruction` method for resolving agent instructions.
 */
export interface InstructionProviderObject {
  /** Resolves an instruction string for the given invocation context. */
  getInstruction(context: ReadonlyContext): string | Promise<string>;
}

/**
 * Type guard checking whether `value` implements {@link InstructionProviderObject}.
 */
export function isInstructionProviderObject(
  value: unknown,
): value is InstructionProviderObject {
  return (
    typeof value === 'object' &&
    value !== null &&
    'getInstruction' in value &&
    typeof value.getInstruction === 'function'
  );
}

/**
 * Normalizes an instruction input to a string or {@link InstructionProvider}.
 */
export function normalizeInstructionInput(
  input?: string | InstructionProvider | InstructionProviderObject,
): string | InstructionProvider {
  if (input == null) {
    return '';
  }
  if (isInstructionProviderObject(input)) {
    return (context: ReadonlyContext) => input.getInstruction(context);
  }
  return input;
}

/**
 * A callback that runs before a request is sent to the model.
 *
 * @param params.context The current callback context.
 * @param params.request The raw model request. Callback can mutate the request.
 * @returns The content to return to the user. When present, the model call
 *     will be skipped and the provided content will be returned to user.
 */
export type SingleBeforeModelCallback = (params: {
  context: Context;
  request: LlmRequest;
}) => LlmResponse | undefined | Promise<LlmResponse | undefined>;

/**
 * A single callback or a list of callbacks.
 *
 * When a list of callbacks is provided, the callbacks will be called in the
 * order they are listed until a callback does not return `undefined`.
 */
export type BeforeModelCallback =
  SingleBeforeModelCallback | SingleBeforeModelCallback[];

/**
 * A callback that runs after a response is received from the model.
 *
 * @param params.context The current callback context.
 * @param params.response The actual model response.
 * @returns The content to return to the user. When present, the actual model
 *     response will be ignored and the provided content will be returned to
 *     user.
 */
export type SingleAfterModelCallback = (params: {
  context: Context;
  response: LlmResponse;
}) => LlmResponse | undefined | Promise<LlmResponse | undefined>;

/**
 * A single callback or a list of callbacks.
 *
 * When a list of callbacks is provided, the callbacks will be called in the
 * order they are listed until a callback does not return `undefined`.
 */
export type AfterModelCallback =
  SingleAfterModelCallback | SingleAfterModelCallback[];

/**
 * A callback that runs when a model call encounters an error.
 *
 * @param params.context The current callback context.
 * @param params.request The raw model request.
 * @param params.error The error thrown during the model call.
 * @returns The response to return to the user. When present, the error is
 *     replaced with the returned response.
 */
export type SingleOnModelErrorCallback = (params: {
  context: Context;
  request: LlmRequest;
  error: Error;
}) => LlmResponse | undefined | Promise<LlmResponse | undefined>;

/**
 * A single callback or an array of callbacks invoked when a model call
 * encounters an error.
 *
 * When an array is provided, the callbacks run in order until one returns a
 * non-undefined response.
 */
export type OnModelErrorCallback =
  SingleOnModelErrorCallback | SingleOnModelErrorCallback[];

/**
 * A callback that runs before a tool is called.
 *
 * @param params.tool The tool to be called.
 * @param params.args The arguments to the tool.
 * @param params.context Context for the tool call.
 * @returns The tool response. When present, the returned tool response will
 *     be used and the framework will skip calling the actual tool.
 */
export type SingleBeforeToolCallback = (params: {
  tool: BaseTool;
  args: Record<string, unknown>;
  context: Context;
}) =>
  | Record<string, unknown>
  | undefined
  | Promise<Record<string, unknown> | undefined>;

/**
 * A single callback or a list of callbacks.
 *
 * When a list of callbacks is provided, the callbacks will be called in the
 * order they are listed until a callback does not return `undefined`.
 */
export type BeforeToolCallback =
  SingleBeforeToolCallback | SingleBeforeToolCallback[];

/**
 * A callback that runs after a tool is called.
 *
 * @param params.tool The tool to be called.
 * @param params.args The arguments to the tool.
 * @param params.context Context for the tool call.
 * @param params.response The response from the tool.
 * @returns When present, the returned record will be used as tool result.
 */
export type SingleAfterToolCallback = (params: {
  tool: BaseTool;
  args: Record<string, unknown>;
  context: Context;
  response: Record<string, unknown>;
}) =>
  | Record<string, unknown>
  | undefined
  | Promise<Record<string, unknown> | undefined>;

/**
 * A single callback or a list of callbacks.
 *
 * When a list of callbacks is provided, the callbacks will be called in the
 * order they are listed until a callback does not return `undefined`.
 */
export type AfterToolCallback =
  SingleAfterToolCallback | SingleAfterToolCallback[];

/**
 * A callback that runs when a tool call fails or cannot be resolved.
 *
 * @param params.tool The tool that failed or could not be resolved.
 * @param params.args The arguments passed to the tool.
 * @param params.context Context for the tool call.
 * @param params.error The error thrown during tool resolution or execution.
 * @returns When present, the returned record replaces the tool error response.
 */
export type SingleOnToolErrorCallback = (params: {
  tool: BaseTool;
  args: Record<string, unknown>;
  context: Context;
  error: Error;
}) =>
  | Record<string, unknown>
  | undefined
  | Promise<Record<string, unknown> | undefined>;

/**
 * A single callback or an array of callbacks invoked when a tool call fails.
 *
 * When an array is provided, the callbacks run in order until one returns a
 * non-nullish value.
 */
export type OnToolErrorCallback =
  SingleOnToolErrorCallback | SingleOnToolErrorCallback[];

/** A list of examples or an example provider. */
export type ExamplesUnion = Example[] | BaseExampleProvider;

/** A union of tool types that can be provided to an agent. */
export type ToolUnion = BaseTool | BaseToolset | BaseNode;

const ADK_AGENT_NAME_LABEL_KEY = 'adk_agent_name';

/**
 * The configuration options for creating an LLM-based agent.
 */
export interface LlmAgentConfig extends BaseAgentConfig {
  /**
   * The model to use for the agent.
   */
  model?: string | BaseLlm;

  /**
   * Instructions for the LLM model, guiding the agent's behavior.
   *
   * Object providers (such as `McpInstructionProvider`) are wrapped in a closure
   * on construction, so callers must retain their own reference to call
   * `close()`.
   */
  instruction?: string | InstructionProvider | InstructionProviderObject;

  /**
   * Literal static instructions sent unchanged to the model, keeping the
   * system prompt prefix stable for context caching.
   */
  staticInstruction?: ContentUnion;

  /**
   * Instructions for all the agents in the entire agent tree.
   *
   * ONLY the globalInstruction in root agent will take effect.
   *
   * For example: use globalInstruction to make all agents have a stable
   * identity or personality.
   *
   * Object providers (such as `McpInstructionProvider`) are wrapped in a closure
   * on construction, so callers must retain their own reference to call
   * `close()`.
   *
   * @deprecated Use GlobalInstructionPlugin instead.
   */
  globalInstruction?: string | InstructionProvider | InstructionProviderObject;

  /** Tools available to this agent. */
  tools?: ToolUnion[];

  /**
   * The additional content generation configurations.
   *
   * Three fields are rejected by {@link validateGenerateContentConfig}: `tools`
   * (set them through `tools`), `systemInstruction` (through `instruction`),
   * and `responseSchema` (through `outputSchema`). Every other
   * field is forwarded to the model as given. That includes `thinkingConfig`,
   * unless `planner` is a `BuiltInPlanner` with its own `thinkingConfig`: the
   * planner's `thinkingConfig` then takes precedence.
   *
   * For example: use this config to adjust model temperature, configure safety
   * settings, etc.
   */
  generateContentConfig?: GenerateContentConfig;

  /**
   * Disallows LLM-controlled transferring to the parent agent.
   *
   * NOTE: Setting this to `true` also prevents this agent from continuing to reply
   * to the end-user, and will transfer control back to the parent agent in the
   * next turn. This behavior prevents one-way transfer, in which end-user may be
   * stuck with one agent that cannot transfer to other agents in the agent tree.
   */
  disallowTransferToParent?: boolean;

  /** Disallows LLM-controlled transferring to the peer agents. */
  disallowTransferToPeers?: boolean;

  // TODO - b/425992518: consider more complex contex engineering mechanims.
  /**
   * Controls content inclusion in model requests.
   *
   * Options:
   *   default: Model receives relevant conversation history
   *   none: Model receives no prior history, operates solely on current
   *   instruction and input
   */
  includeContents?: 'default' | 'none';

  /**
   * The agent's execution mode when run as a workflow node.
   *
   * - `single_turn` (default): the agent runs once against the node input.
   * - `task`: the agent is given a `finish_task` tool and runs a multi-round
   *   loop until it calls `finish_task`, whose arguments (conforming to
   *   `outputSchema`) become the node output. Mirrors Python's `Agent(mode=...)`.
   */
  mode?: 'single_turn' | 'task';

  /** The input schema when agent is used as a tool. */
  inputSchema?: LlmAgentSchema;

  /**
   * The output schema when the agent replies.
   *
   * Works alongside {@link LlmAgentConfig.tools} and agent transfers
   * (`subAgents`, parent, and peers) without overriding
   * {@link LlmAgentConfig.disallowTransferToParent} or
   * {@link LlmAgentConfig.disallowTransferToPeers}. Native `responseSchema`
   * enforcement is used when no tools or transfer targets are present, or on
   * Vertex AI Gemini 2.0+ models; other models receive `SetModelResponseTool`
   * during turn-by-turn runs when tools or transfer targets are present.
   */
  outputSchema?: LlmAgentSchema;

  /**
   * The key in session state to store the output of the agent.
   *
   * Typically use cases:
   * - Extracts agent reply for later use, such as in tools, callbacks, etc.
   * - Connects agents to coordinate with each other.
   */
  outputKey?: string;

  /**
   * Callbacks to be called before calling the LLM.
   */
  beforeModelCallback?: BeforeModelCallback;

  /**
   * Callbacks to be called after calling the LLM.
   */
  afterModelCallback?: AfterModelCallback;

  /**
   * Callback or array of callbacks invoked when a model call encounters an
   * error.
   */
  onModelErrorCallback?: OnModelErrorCallback;

  /**
   * Callbacks to be called before calling the tool.
   */
  beforeToolCallback?: BeforeToolCallback;

  /**
   * Callbacks to be called after calling the tool.
   */
  afterToolCallback?: AfterToolCallback;

  /**
   * Callback or array of callbacks invoked when a tool fails to resolve or
   * throws an error.
   */
  onToolErrorCallback?: OnToolErrorCallback;

  /**
   * Processors to run before the LLM request is sent.
   */
  requestProcessors?: BaseLlmRequestProcessor[];

  /**
   * Processors to run after the LLM response is received.
   */
  responseProcessors?: BaseLlmResponseProcessor[];

  /**
   * A list of context compactors to evaluate in priority order.
   * Modifies the session history to keep context overhead within limits.
   */
  contextCompactors?: BaseContextCompactor[];

  /**
   * Allows the agent to execute code blocks from model responses using the
   * provided `BaseCodeExecutor`.
   *
   * NOTE: to use the model's built-in code executor, use the
   * `BuiltInCodeExecutor`.
   */
  codeExecutor?: BaseCodeExecutor;

  /**
   * Instructs the agent to make a plan and execute it step by step.
   *
   * NOTE: to use the model's built-in thinking features, set `thinkingConfig`
   * on a `BuiltInPlanner`.
   */
  planner?: BasePlanner;
}

const GOOGLE_SEARCH_AGENT_TOOL_JS_MODULE =
  '../tools/google_search_agent_tool.js';
const GOOGLE_SEARCH_AGENT_TOOL_TS_MODULE =
  '../tools/google_search_agent_tool.ts';

interface GoogleSearchAgentToolModule {
  createGoogleSearchAgent: (model: string | BaseLlm) => LlmAgent;
  GoogleSearchAgentTool: new (config: {agent: LlmAgent}) => BaseTool;
}

const DISCOVERY_ENGINE_TOOL_JS_MODULE =
  '../tools/discovery_engine_search_tool.js';
// Fallback for unbuilt TypeScript runs (such as Vitest and tsx) where compiled
// .js siblings are absent.
const DISCOVERY_ENGINE_TOOL_TS_MODULE =
  '../tools/discovery_engine_search_tool.ts';

interface DiscoveryEngineSearchToolModule {
  DiscoveryEngineSearchTool: DiscoveryEngineSearchToolConstructor;
}

function isModuleNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  return (
    error.code === 'ERR_MODULE_NOT_FOUND' || error.code === 'MODULE_NOT_FOUND'
  );
}

async function loadGoogleSearchAgentToolFactory(): Promise<GoogleSearchAgentToolFactory> {
  const registered = getRegisteredGoogleSearchAgentToolFactory();
  if (registered) {
    return registered;
  }

  try {
    const mod = (await import(
      GOOGLE_SEARCH_AGENT_TOOL_JS_MODULE
    )) as GoogleSearchAgentToolModule;
    return (model) =>
      new mod.GoogleSearchAgentTool({
        agent: mod.createGoogleSearchAgent(model),
      });
  } catch (error) {
    if (isModuleNotFoundError(error)) {
      try {
        const mod = (await import(
          GOOGLE_SEARCH_AGENT_TOOL_TS_MODULE
        )) as GoogleSearchAgentToolModule;
        return (model) =>
          new mod.GoogleSearchAgentTool({
            agent: mod.createGoogleSearchAgent(model),
          });
      } catch {
        // Keep the primary `.js` import error as the cause.
      }
    }
    throw new Error(
      'GoogleSearchTool with bypassMultiToolsLimit requires ' +
        'GoogleSearchAgentTool, which could not be resolved — import from ' +
        '@google/adk or ensure the runtime can resolve ' +
        'tools/google_search_agent_tool.',
      {cause: error},
    );
  }
}

async function loadDiscoveryEngineSearchToolClass(): Promise<DiscoveryEngineSearchToolConstructor> {
  const registered = getRegisteredDiscoveryEngineSearchTool();
  if (registered) {
    return registered;
  }

  try {
    const mod = (await import(
      DISCOVERY_ENGINE_TOOL_JS_MODULE
    )) as DiscoveryEngineSearchToolModule;
    return mod.DiscoveryEngineSearchTool;
  } catch (error) {
    if (isModuleNotFoundError(error)) {
      try {
        const mod = (await import(
          DISCOVERY_ENGINE_TOOL_TS_MODULE
        )) as DiscoveryEngineSearchToolModule;
        return mod.DiscoveryEngineSearchTool;
      } catch {
        // Keep the primary `.js` import error as the cause.
      }
    }
    throw new Error(
      'VertexAiSearchTool with bypassMultiToolsLimit requires ' +
        'DiscoveryEngineSearchTool (available in Node.js environments), ' +
        'which could not be resolved — import from the Node.js @google/adk ' +
        'entry point or ensure the runtime can resolve ' +
        'tools/discovery_engine_search_tool.',
      {cause: error},
    );
  }
}

async function convertToolUnionToTools({
  toolUnion,
  context,
  getModel,
  multipleTools = false,
}: {
  toolUnion: ToolUnion;
  context?: ReadonlyContext;
  getModel: () => string | BaseLlm | Promise<string | BaseLlm>;
  multipleTools?: boolean;
}): Promise<BaseTool[]> {
  if (
    multipleTools &&
    isGoogleSearchTool(toolUnion) &&
    toolUnion.bypassMultiToolsLimit
  ) {
    const createTool = await loadGoogleSearchAgentToolFactory();
    return [createTool(await getModel())];
  }
  if (
    multipleTools &&
    isVertexAiSearchTool(toolUnion) &&
    toolUnion.bypassMultiToolsLimit
  ) {
    const DiscoveryEngineSearchTool =
      await loadDiscoveryEngineSearchToolClass();
    return [
      new DiscoveryEngineSearchTool({
        dataStoreId: toolUnion.dataStoreId,
        dataStoreSpecs: toolUnion.dataStoreSpecs,
        searchEngineId: toolUnion.searchEngineId,
        filter: toolUnion.filter,
        maxResults: toolUnion.maxResults,
        name: toolUnion.customName,
        description: toolUnion.customDescription,
      }),
    ];
  }
  if (isBaseTool(toolUnion)) {
    return [toolUnion];
  }
  if (isBaseNode(toolUnion)) {
    // A node/Workflow passed as a tool is auto-wrapped as a NodeTool so the
    // model can call it (mirrors Python's Agent(tools=[node/workflow])).
    return [new NodeTool(toolUnion)];
  }
  return typeof toolUnion.getToolsWithPrefix === 'function'
    ? await toolUnion.getToolsWithPrefix(context)
    : await toolUnion.getTools(context);
}

function isToolAllowed({
  tool,
  toolUnion,
  allowedTools,
  multipleTools,
}: {
  tool: BaseTool;
  toolUnion: ToolUnion;
  allowedTools: string[] | undefined;
  multipleTools: boolean;
}): boolean {
  if (!allowedTools) {
    return true;
  }
  if (allowedTools.includes(tool.name)) {
    return true;
  }
  // When a bypassed search tool is wrapped after request processors ran (e.g.
  // due to SetModelResponseTool or pre-registered toolsDict entries), honor
  // an allowlist entry matching its unwrapped name too.
  return (
    multipleTools &&
    isBaseTool(toolUnion) &&
    ((isGoogleSearchTool(toolUnion) && toolUnion.bypassMultiToolsLimit) ||
      (isVertexAiSearchTool(toolUnion) && toolUnion.bypassMultiToolsLimit)) &&
    allowedTools.includes(toolUnion.name)
  );
}

function isEmptyMetadataEvent(event: Event, agentName: string): boolean {
  return (
    event.author === agentName &&
    !event.partial &&
    !event.errorCode &&
    !event.errorMessage &&
    !event.interrupted &&
    (!event.content?.parts || event.content.parts.length === 0) &&
    isDefaultEventActions(event.actions)
  );
}

function isOwnBranchEvent({
  event,
  agentName,
  branch,
}: {
  event: Event;
  agentName: string;
  branch?: string;
}): boolean {
  return (
    event.author === agentName && (!event.branch || event.branch === branch)
  );
}

function getStructuredModelResponse(
  functionResponseEvent: Event,
): string | undefined {
  const responseValue = functionResponseEvent.actions.setModelResponse;
  if (responseValue === undefined) {
    return undefined;
  }
  return JSON.stringify(responseValue) ?? '';
}

function createFinalModelResponseEvent(params: {
  invocationContext: InvocationContext;
  author: string;
  jsonResponse: string;
  setModelResponse: unknown;
}): Event {
  return createEvent({
    invocationId: params.invocationContext.invocationId,
    author: params.author,
    branch: params.invocationContext.branch,
    content: {
      role: 'model',
      parts: [{text: params.jsonResponse}],
    },
    actions: createEventActions({
      setModelResponse: params.setModelResponse,
    }),
  });
}

/**
 * A unique symbol to identify ADK agent classes.
 * Defined once and shared by all LlmAgent instances.
 */
const LLM_AGENT_SIGNATURE_SYMBOL = Symbol.for('google.adk.llmAgent');

/**
 * Type guard to check if an object is an instance of LlmAgent.
 * @param obj The object to check.
 * @returns True if the object is an instance of LlmAgent, false otherwise.
 */
export function isLlmAgent(obj: unknown): obj is LlmAgent {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    LLM_AGENT_SIGNATURE_SYMBOL in obj &&
    obj[LLM_AGENT_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Validates a `GenerateContentConfig` for use with {@link LlmAgent}.
 *
 * Rejects `tools`, `systemInstruction`, and `responseSchema`, which must be
 * configured on `LlmAgent` instead.
 *
 * @param generateContentConfig Optional generation configuration to validate.
 * @returns The validated configuration, or an empty object when omitted.
 */
export function validateGenerateContentConfig(
  generateContentConfig?: GenerateContentConfig,
): GenerateContentConfig {
  if (!generateContentConfig) {
    return {};
  }
  if (generateContentConfig.tools) {
    throw new Error('All tools must be set via LlmAgent.tools.');
  }
  if (generateContentConfig.systemInstruction) {
    throw new Error('System instruction must be set via LlmAgent.instruction.');
  }
  if (generateContentConfig.responseSchema) {
    throw new Error('Response schema must be set via LlmAgent.outputSchema.');
  }
  return generateContentConfig;
}

/**
 * An agent that uses a large language model to generate responses.
 */
export class LlmAgent extends BaseAgent<LlmAgentConfig> {
  /** A unique symbol to identify ADK LLM agent class. */
  readonly [LLM_AGENT_SIGNATURE_SYMBOL] = true;

  model?: string | BaseLlm;
  instruction: string | InstructionProvider;
  /**
   * Literal static instructions sent unchanged to the model, keeping the
   * system prompt prefix stable for context caching.
   */
  staticInstruction?: ContentUnion;
  /** @deprecated Use GlobalInstructionPlugin instead. */
  globalInstruction: string | InstructionProvider;
  tools: ToolUnion[];
  generateContentConfig?: GenerateContentConfig;
  disallowTransferToParent: boolean;
  disallowTransferToPeers: boolean;
  includeContents: 'default' | 'none';

  /**
   * Whether {@link includeContents} was set by the caller rather than defaulted.
   *
   * A workflow node runs its agent for a single turn on the input the graph
   * handed it, so the agent must not also read the surrounding conversation —
   * unless the author asked for it. Mirrors Python checking
   * `'include_contents' in agent.model_fields_set`.
   */
  readonly includeContentsExplicit: boolean;
  mode?: 'single_turn' | 'task';
  inputSchema?: Schema;
  outputSchema?: Schema;
  /**
   * The input schema exactly as it was supplied, before conversion into the
   * genai dialect.
   *
   * `inputSchema` is normalized to a genai `Schema` because that is what the
   * model API and function declarations require, but that conversion is lossy:
   * a Zod refinement, transform, or custom error message has no genai
   * equivalent. Validation therefore uses the original, falling back to the
   * converted form when the schema was given in the genai dialect to begin
   * with.
   */
  readonly inputSchemaSource?: SchemaLike;
  /** The output schema as supplied — see {@link inputSchemaSource}. */
  readonly outputSchemaSource?: SchemaLike;
  outputKey?: string;
  private _finishTaskTool?: FinishTaskTool;
  private hasWarnedGlobalInstruction = false;
  beforeModelCallback?: BeforeModelCallback;
  afterModelCallback?: AfterModelCallback;
  onModelErrorCallback?: OnModelErrorCallback;
  beforeToolCallback?: BeforeToolCallback;
  afterToolCallback?: AfterToolCallback;
  onToolErrorCallback?: OnToolErrorCallback;
  requestProcessors: BaseLlmRequestProcessor[];
  responseProcessors: BaseLlmResponseProcessor[];
  codeExecutor?: BaseCodeExecutor;
  planner?: BasePlanner;

  constructor(config: LlmAgentConfig) {
    // Node defaults for an agent used in a graph, matching adk-python's
    // `build_node`: an agent re-runs on resume (its turn is what the reply is
    // addressed to), and a task-mode agent holds the graph until it produces an
    // output, since a turn that only asks the user a question produces none.
    super({
      ...config,
      rerunOnResume: config.rerunOnResume ?? true,
      waitForOutput: config.waitForOutput ?? config.mode === 'task',
    });
    this.model = config.model;
    this.instruction = normalizeInstructionInput(config.instruction);
    this.staticInstruction = config.staticInstruction;
    this.globalInstruction = normalizeInstructionInput(
      config.globalInstruction,
    );
    this.tools = config.tools ?? [];
    this.disallowTransferToParent = config.disallowTransferToParent ?? false;
    this.disallowTransferToPeers = config.disallowTransferToPeers ?? false;
    this.includeContents = config.includeContents ?? 'default';
    this.includeContentsExplicit = config.includeContents !== undefined;
    this.inputSchemaSource = config.inputSchema;
    this.outputSchemaSource = config.outputSchema;
    this.inputSchema = isZodObject(config.inputSchema)
      ? zodObjectToSchema(config.inputSchema)
      : config.inputSchema;
    this.outputSchema = isZodObject(config.outputSchema)
      ? zodObjectToSchema(config.outputSchema)
      : config.outputSchema;
    this.mode = config.mode;
    this.outputKey = config.outputKey;
    if (this.outputKey && isInternalStateKey(this.outputKey)) {
      throw new InputValidationError(
        `LlmAgent '${this.name}' cannot use ADK-internal state key ` +
          `${JSON.stringify(this.outputKey)} as outputKey.`,
      );
    }
    this.beforeModelCallback = config.beforeModelCallback;
    this.afterModelCallback = config.afterModelCallback;
    this.onModelErrorCallback = config.onModelErrorCallback;
    this.beforeToolCallback = config.beforeToolCallback;
    this.afterToolCallback = config.afterToolCallback;
    this.onToolErrorCallback = config.onToolErrorCallback;
    this.codeExecutor = config.codeExecutor;
    this.planner = config.planner;

    // TODO - b/425992518: Define these processor arrays.
    // The order is load-bearing: processors depend on what earlier ones
    // wrote to the request. Place a new processor where its inputs are ready.
    this.requestProcessors = config.requestProcessors ?? [
      BASIC_LLM_REQUEST_PROCESSOR,
      AUTH_PREPROCESSOR,
      REQUEST_CONFIRMATION_LLM_REQUEST_PROCESSOR,
      REQUEST_INPUT_LLM_REQUEST_PROCESSOR,
      IDENTITY_LLM_REQUEST_PROCESSOR,
      INSTRUCTIONS_LLM_REQUEST_PROCESSOR,
      CONTENT_REQUEST_PROCESSOR,
      CONTEXT_CACHE_REQUEST_PROCESSOR,
      // Planning clears the thought flags that the planning response
      // processor sets, so it must run after the contents are built and
      // before code execution rewrites them.
      NL_PLANNING_REQUEST_PROCESSOR,
      INTERACTIONS_REQUEST_PROCESSOR,
      CODE_EXECUTION_REQUEST_PROCESSOR,
      TOOL_FILTER_REQUEST_PROCESSOR,
    ];

    if (
      !config.requestProcessors &&
      config.contextCompactors &&
      config.contextCompactors.length > 0
    ) {
      // Find where CONTENT_REQUEST_PROCESSOR is to place compaction immediately before it.
      const contentIndex = this.requestProcessors.indexOf(
        CONTENT_REQUEST_PROCESSOR,
      );
      if (contentIndex !== -1) {
        this.requestProcessors.splice(
          contentIndex,
          0,
          new ContextCompactorRequestProcessor(config.contextCompactors),
        );
      } else {
        this.requestProcessors.push(
          new ContextCompactorRequestProcessor(config.contextCompactors),
        );
      }
    }

    this.responseProcessors = config.responseProcessors ?? [
      NL_PLANNING_RESPONSE_PROCESSOR,
      // Runs the code blocks that a client-side code executor receives.
      CODE_EXECUTION_RESPONSE_PROCESSOR,
    ];

    // Preserve the agent transfer behavior.
    const agentTransferDisabled =
      this.disallowTransferToParent &&
      this.disallowTransferToPeers &&
      !this.subAgents?.length;
    if (!agentTransferDisabled) {
      this.requestProcessors.push(AGENT_TRANSFER_LLM_REQUEST_PROCESSOR);
    }

    // Validate generateContentConfig.
    this.generateContentConfig = validateGenerateContentConfig(
      config.generateContentConfig,
    );
    if (
      this.generateContentConfig.thinkingConfig &&
      isBuiltInPlanner(this.planner) &&
      this.planner.thinkingConfig
    ) {
      logger.warn(
        `Agent ${this.name}: both generateContentConfig.thinkingConfig and planner.thinkingConfig are set. The planner's thinkingConfig takes precedence.`,
      );
    }
  }

  /**
   * Returns whether this agent configures a `NodeTool` or auto-wrapped node
   * with the given tool name.
   *
   * @internal
   */
  override isNodeToolName(toolName: string): boolean {
    return this.tools.some(
      (toolUnion) =>
        (isNodeTool(toolUnion) && toolUnion.name === toolName) ||
        (isBaseNode(toolUnion) &&
          toolUnion.inputSchema !== undefined &&
          toolUnion.name === toolName),
    );
  }

  /**
   * The configured model string or `BaseLlm` instance for this agent, walking
   * ancestor `LlmAgent`s when unset.
   *
   * @internal
   */
  get configuredModel(): string | BaseLlm | undefined {
    if (isBaseLlm(this.model)) {
      return this.model;
    }

    if (typeof this.model === 'string' && this.model) {
      return this.model;
    }

    let ancestorAgent = this.parentAgent;
    while (ancestorAgent) {
      if (isLlmAgent(ancestorAgent)) {
        return ancestorAgent.configuredModel;
      }
      ancestorAgent = ancestorAgent.parentAgent;
    }
    return undefined;
  }

  /**
   * The resolved BaseLlm instance.
   *
   * When not set, the agent will inherit the model from its ancestor.
   */
  get canonicalModel(): BaseLlm {
    const configured = this.configuredModel;
    if (isBaseLlm(configured)) {
      return configured;
    }

    if (typeof configured === 'string') {
      return LLMRegistry.newLlm(configured);
    }

    throw new Error(`No model found for ${this.name}.`);
  }

  /**
   * Resolves the effective `BaseLlm` for an invocation, giving registered
   * plugins an opportunity to override the model before `canonicalModel`
   * constructs a live client.
   *
   * @internal
   */
  async resolveLlm(invocationContext: InvocationContext): Promise<BaseLlm> {
    return (
      (await invocationContext.pluginManager.runResolveModelOverride({
        invocationContext,
        agent: this,
      })) ?? this.canonicalModel
    );
  }

  /**
   * The `finish_task` tool for this agent (task mode). Lazily created and cached
   * so its declaration (derived from `outputSchema`) is stable across turns.
   */
  get finishTaskTool(): FinishTaskTool {
    if (!this._finishTaskTool) {
      this._finishTaskTool = new FinishTaskTool(this.outputSchema);
    }
    return this._finishTaskTool;
  }

  /**
   * The resolved instruction field to construct instruction for this
   * agent.
   *
   * This method is only for use by Agent Development Kit.
   * @param context The context to retrieve the session state.
   * @returns The resolved instruction field.
   */
  async canonicalInstruction(
    context: ReadonlyContext,
  ): Promise<{instruction: string; requireStateInjection: boolean}> {
    if (typeof this.instruction === 'string') {
      return {instruction: this.instruction, requireStateInjection: true};
    }
    return {
      instruction: await this.instruction(context),
      requireStateInjection: false,
    };
  }

  /**
   * The resolved globalInstruction field to construct global instruction.
   *
   * This method is only for use by Agent Development Kit.
   * @param context The context to retrieve the session state.
   * @returns The resolved globalInstruction field.
   * @deprecated Use GlobalInstructionPlugin instead.
   */
  async canonicalGlobalInstruction(
    context: ReadonlyContext,
  ): Promise<{instruction: string; requireStateInjection: boolean}> {
    if (this.globalInstruction && !this.hasWarnedGlobalInstruction) {
      this.hasWarnedGlobalInstruction = true;
      logger.warn(
        'globalInstruction field is deprecated and will be removed in a ' +
          'future version. Use GlobalInstructionPlugin instead for the same ' +
          'functionality at the App level.',
      );
    }
    if (typeof this.globalInstruction === 'string') {
      return {
        instruction: this.globalInstruction,
        requireStateInjection: true,
      };
    }
    return {
      instruction: await this.globalInstruction(context),
      requireStateInjection: false,
    };
  }

  /**
   * The resolved tools field as a list of BaseTool based on the context.
   *
   * This method is only for use by Agent Development Kit.
   */
  async canonicalTools(context?: ReadonlyContext): Promise<BaseTool[]> {
    const multipleTools =
      this.tools.length > 1 ||
      (this.mode === 'task' && this.tools.length > 0) ||
      getTransferTargets(this).length > 0;
    const getModel = () =>
      this.configuredModel ??
      (context
        ? this.resolveLlm(context.invocationContext)
        : this.canonicalModel);
    const resolvedTools: BaseTool[] = [];
    for (const toolUnion of this.tools) {
      const tools = await convertToolUnionToTools({
        toolUnion,
        context,
        getModel,
        multipleTools,
      });
      resolvedTools.push(...tools);
    }
    return resolvedTools;
  }

  /**
   * Normalizes a callback or an array of callbacks into an array of callbacks.
   *
   * @param callback The callback or an array of callbacks.
   * @returns An array of callbacks.
   */
  private static normalizeCallbackArray<T>(callback?: T | T[]): T[] {
    if (!callback) {
      return [];
    }
    if (Array.isArray(callback)) {
      return callback;
    }
    return [callback];
  }

  /**
   * The resolved beforeModelCallback field as a list of
   * SingleBeforeModelCallback.
   *
   * This method is only for use by Agent Development Kit.
   */
  get canonicalBeforeModelCallbacks(): SingleBeforeModelCallback[] {
    return LlmAgent.normalizeCallbackArray(this.beforeModelCallback);
  }

  /**
   * The resolved afterModelCallback field as a list of
   * SingleAfterModelCallback.
   *
   * This method is only for use by Agent Development Kit.
   */
  get canonicalAfterModelCallbacks(): SingleAfterModelCallback[] {
    return LlmAgent.normalizeCallbackArray(this.afterModelCallback);
  }

  /**
   * The resolved onModelErrorCallback field as an array of
   * {@link SingleOnModelErrorCallback}.
   *
   * This getter is only for use by Agent Development Kit.
   */
  get canonicalOnModelErrorCallbacks(): SingleOnModelErrorCallback[] {
    return LlmAgent.normalizeCallbackArray(this.onModelErrorCallback);
  }

  /**
   * The resolved beforeToolCallback field as a list of
   * BeforeToolCallback.
   *
   * This method is only for use by Agent Development Kit.
   */
  get canonicalBeforeToolCallbacks(): SingleBeforeToolCallback[] {
    return LlmAgent.normalizeCallbackArray(this.beforeToolCallback);
  }

  /**
   * The resolved afterToolCallback field as a list of AfterToolCallback.
   *
   * This method is only for use by Agent Development Kit.
   */
  get canonicalAfterToolCallbacks(): SingleAfterToolCallback[] {
    return LlmAgent.normalizeCallbackArray(this.afterToolCallback);
  }

  /**
   * The resolved onToolErrorCallback field as an array of
   * {@link SingleOnToolErrorCallback}.
   *
   * This method is only for use by Agent Development Kit.
   */
  get canonicalOnToolErrorCallbacks(): SingleOnToolErrorCallback[] {
    return LlmAgent.normalizeCallbackArray(this.onToolErrorCallback);
  }

  /**
   * Saves the agent's final response to the session state if configured.
   *
   * It extracts the text content from the final response event, optionally
   * parses it as JSON based on the output schema, and stores the result in the
   * session state using the specified output key.
   *
   * @param event The event to process.
   */
  private maybeSaveOutputToState(event: Event) {
    if (event.author !== this.name) {
      logger.debug(
        `Skipping output save for agent ${this.name}: event authored by ${
          event.author
        }`,
      );
      return;
    }
    if (!this.outputKey) {
      logger.debug(
        `Skipping output save for agent ${this.name}: outputKey is not set`,
      );
      return;
    }
    if (isInternalStateKey(this.outputKey)) {
      logger.warn(
        `Skipping output save for agent ${this.name}: outputKey ` +
          `${JSON.stringify(this.outputKey)} is an ADK-internal state key.`,
      );
      return;
    }
    if (!isFinalResponse(event)) {
      logger.debug(
        `Skipping output save for agent ${
          this.name
        }: event is not a final response`,
      );
      return;
    }
    if (event.actions.setModelResponse !== undefined) {
      defineStateProperty(
        event.actions.stateDelta,
        this.outputKey,
        event.actions.setModelResponse,
      );
      return;
    }
    if (!event.content?.parts?.length) {
      logger.debug(
        `Skipping output save for agent ${this.name}: event content is empty`,
      );
      return;
    }
    // A final event with no answer text, such as a function response ending
    // the turn through skipSummarization, has no output to save. Writing ''
    // would overwrite whatever a tool already put under `outputKey`.
    if (
      !event.content.parts.some(
        (part) => part.text !== undefined && !part.thought,
      )
    ) {
      logger.debug(
        `Skipping output save for agent ${this.name}: event has no text`,
      );
      return;
    }

    // Thoughts are the model's reasoning, not its output.
    const resultStr: string = event.content.parts
      .filter((part) => !part.thought)
      .map((part) => (part.text ? part.text : ''))
      .join('');
    let result: unknown = resultStr;
    if (this.outputSchema) {
      // If the result from the final chunk is just whitespace or empty,
      // it means this is an empty final chunk of a stream.
      // Do not attempt to parse it as JSON.
      if (!resultStr.trim()) {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(resultStr);
      } catch (e) {
        // A model can return malformed JSON. Log and keep the raw text so the
        // failure is visible without dropping the response, exactly as this
        // path already behaved.
        logger.error(`Error parsing output for agent ${this.name}`, e);
        defineStateProperty(
          event.actions.stateDelta,
          this.outputKey,
          resultStr,
        );
        return;
      }
      try {
        result = this.validateOutput(parsed);
      } catch (e) {
        // Well-formed JSON that violates the schema. Report it, but still
        // write the parsed value: `outputKey` has always held the object the
        // model returned, and substituting the raw string on failure would
        // change the type a consumer reads. Rejecting outright is defensible,
        // but is a separate behaviour change.
        logger.error(
          `Output for agent ${this.name} does not satisfy its output schema`,
          e,
        );
        result = parsed;
      }
    }
    defineStateProperty(event.actions.stateDelta, this.outputKey, result);
  }

  /**
   * Validates a value against this agent's output schema, in whichever dialect
   * it was declared, and returns the parsed value.
   *
   * Prefers the schema as supplied ({@link outputSchemaSource}) over the genai
   * form derived from it, since the conversion drops constraints Zod can
   * express and genai cannot.
   *
   * @throws if the value does not satisfy the schema.
   */
  validateOutput(value: unknown): unknown {
    return parseWithSchema(this.outputSchemaSource ?? this.outputSchema, value);
  }

  /**
   * Runs this agent as a workflow node.
   *
   * Where {@link BaseAgent.runImpl} delegates straight to `runAsync`, an
   * `LlmAgent` has a node input to inject into the conversation, instruction
   * placeholders to resolve against it, a reply to promote to node output, and
   * — in `task` mode — a `finish_task` round-trip to drive. All of that lives
   * in `runLlmAgentAsNode`, mirroring adk-python's `LlmAgent._run_impl`
   * delegating to `run_llm_agent_as_node`.
   */
  protected override async *runImpl(
    ctx: NodeContext,
    nodeInput: unknown,
  ): AsyncGenerator<Event, void, void> {
    yield* runLlmAgentAsNode(this, ctx, nodeInput);
  }

  protected async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    if (context.abortSignal?.aborted) {
      return;
    }

    const agentState = this.loadAgentState(context);
    if (agentState !== undefined) {
      const agentToTransfer = this.getSubagentToResume(context);
      if (agentToTransfer) {
        const resumePauseTracker = new PauseTracker();
        let completedDelegation = false;
        let pausedDelegation = false;
        // Clear this parent's active state while delegating so a transfer
        // back from the sub-agent runs the parent's flow instead of
        // re-entering this delegation branch.
        context.setAgentState(this.name);
        try {
          for await (const event of new Aclosing(
            agentToTransfer.runAsync(context),
          )) {
            if (context.abortSignal?.aborted) {
              return;
            }

            resumePauseTracker.observe(context, event);
            yield event;

            if (context.abortSignal?.aborted) {
              return;
            }
          }
          completedDelegation = true;
        } finally {
          const delegationEnded =
            Object.hasOwn(context.endOfAgents, agentToTransfer.name) &&
            Boolean(context.endOfAgents[agentToTransfer.name]);
          pausedDelegation =
            resumePauseTracker.shouldPause ||
            (!delegationEnded && isLastBranchEventPaused(context));
          const stillActive =
            (!completedDelegation ||
              pausedDelegation ||
              context.abortSignal?.aborted) &&
            !Object.hasOwn(context.agentStates, this.name) &&
            !(
              Object.hasOwn(context.endOfAgents, this.name) &&
              Boolean(context.endOfAgents[this.name])
            );
          if (stillActive) {
            context.setAgentState(this.name, {agentState});
          }
        }

        if (pausedDelegation || context.abortSignal?.aborted) {
          return;
        }

        if (
          context.isResumable &&
          !(
            Object.hasOwn(context.endOfAgents, this.name) &&
            Boolean(context.endOfAgents[this.name])
          )
        ) {
          context.setAgentState(this.name, {endOfAgent: true});
          yield this.createAgentStateEvent(context);
        }
        return;
      }
    }

    let paused = false;
    const replayedCallEvents = new Set<Event>();
    while (true) {
      if (context.abortSignal?.aborted) {
        return;
      }

      let lastEvent: Event | undefined = undefined;
      let lastMeaningfulEvent: Event | undefined = undefined;
      let stepTransferred = false;
      const pauseTracker = new PauseTracker();
      for await (const event of new Aclosing(
        this.runOneStepAsync(context, replayedCallEvents),
      )) {
        if (context.abortSignal?.aborted) {
          return;
        }

        lastEvent = event;
        if (!isEmptyMetadataEvent(event, this.name)) {
          lastMeaningfulEvent = event;
        }
        if (
          isOwnBranchEvent({
            event,
            agentName: this.name,
            branch: context.branch,
          }) &&
          event.actions.transferToAgent
        ) {
          stepTransferred = true;
        }
        this.maybeSaveOutputToState(event);
        pauseTracker.observe(context, event);
        yield event;
      }

      const trailingPaused = hasPausedTrailingEvent(context);
      if (pauseTracker.shouldPause || trailingPaused) {
        paused = true;
      }

      if (
        !lastEvent ||
        context.endInvocation ||
        pauseTracker.shouldPause ||
        trailingPaused
      ) {
        break;
      }

      if (
        stepTransferred ||
        isFinalResponse(lastMeaningfulEvent ?? lastEvent)
      ) {
        break;
      }

      if (lastEvent.partial) {
        logger.warn('The last event is partial, which is not expected.');
        break;
      }
    }

    if (paused || context.abortSignal?.aborted) {
      return;
    }

    if (context.isResumable) {
      if (hasPausedTrailingEvent(context)) {
        return;
      }
      context.setAgentState(this.name, {endOfAgent: true});
      yield this.createAgentStateEvent(context);
    }
  }

  protected async *runLiveImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    for await (const event of new Aclosing(this.runLiveFlow(context))) {
      if (context.abortSignal?.aborted) {
        return;
      }

      this.maybeSaveOutputToState(event);
      yield event;
    }
    if (context.endInvocation) {
      return;
    }
  }

  // --------------------------------------------------------------------------
  // #START LlmFlow Logic
  // --------------------------------------------------------------------------
  /**
   * Runs the bidirectional (live) flow for this agent.
   *
   * Establishes a live connection to the model, drains the invocation's
   * `liveRequestQueue` into the connection on a parallel task, and yields
   * events derived from server messages until the queue closes, the model
   * finishes, or an agent transfer occurs.
   *
   * If the live connection drops (network failure, server `goAway`) and a
   * session resumption handle has been observed, the flow transparently
   * reconnects using that handle up to {@link MAX_LIVE_RECONNECT_ATTEMPTS}
   * times. Subsequent reconnects skip `sendHistory` because the server
   * already holds the conversation state associated with the handle.
   */
  private async *runLiveFlow(
    invocationContext: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    if (!invocationContext.liveRequestQueue) {
      throw new Error('liveRequestQueue is required for LlmAgent.runLiveFlow.');
    }

    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: Object.create(null),
      liveConnectConfig: {},
    };

    // =========================================================================
    // Preprocess: same processors as runAsync. Yields agent-emitted events
    // (e.g. instruction injection metadata events) to the caller.
    // =========================================================================
    for await (const event of new Aclosing(
      this.runLivePreprocess(invocationContext, llmRequest),
    )) {
      yield event;
    }

    if (
      invocationContext.endInvocation ||
      invocationContext.abortSignal?.aborted
    ) {
      return;
    }

    if (this.outputSchema && this.mode !== 'task') {
      logger.warn(
        `Agent ${this.name} sets outputSchema, which is not supported in live mode and will be ignored. To capture structured data during a live session, give the agent a tool that writes it to session state.`,
      );
    }

    const llm = await this.resolveLlm(invocationContext);
    if (invocationContext.abortSignal?.aborted) {
      return;
    }

    // =========================================================================
    // Apply live-only request config from the run config.
    // =========================================================================
    applyLiveRunConfig({
      runConfig: invocationContext.runConfig,
      llmRequest,
      model: llm.model,
    });

    // Seed the invocation handle from runConfig.sessionResumption so an
    // initial connect with a caller-provided handle skips history replay and
    // enables reconnects before the server issues a new handle.
    const configuredHandle =
      llmRequest.liveConnectConfig?.sessionResumption?.handle;
    if (!invocationContext.liveSessionResumptionHandle && configuredHandle) {
      invocationContext.liveSessionResumptionHandle = configuredHandle;
    }
    let reconnectAttempts = 0;

    // Outer reconnect loop. Re-enters on recoverable failures when a session
    // resumption handle is available; the server restores state on the new
    // connection so we skip history replay.
    while (true) {
      if (invocationContext.abortSignal?.aborted) {
        return;
      }

      // Apply the latest resumption handle before each connect attempt.
      const handle = invocationContext.liveSessionResumptionHandle;
      if (handle) {
        llmRequest.liveConnectConfig ??= {};
        llmRequest.liveConnectConfig.sessionResumption = {
          ...llmRequest.liveConnectConfig.sessionResumption,
          handle,
          transparent:
            llmRequest.liveConnectConfig.sessionResumption?.transparent ?? true,
        };
      }

      let connection: BaseLlmConnection;
      try {
        connection = await llm.connect(llmRequest);
      } catch (err) {
        if (
          isRecoverableLiveError(err) &&
          invocationContext.liveSessionResumptionHandle
        ) {
          reconnectAttempts += 1;
          if (reconnectAttempts > MAX_LIVE_RECONNECT_ATTEMPTS) {
            logger.error(
              `Max live reconnection attempts reached (${reconnectAttempts}).`,
              err,
            );
            throw err;
          }
          logger.info(
            `Live connect failed (attempt ${reconnectAttempts}); retrying with session handle.`,
            err,
          );
          continue;
        }
        throw err;
      }

      // Skip history replay when resuming -- server already has the state.
      if (
        llmRequest.contents.length > 0 &&
        !invocationContext.liveSessionResumptionHandle
      ) {
        await recordSendData(
          {
            invocationContext,
            eventId: createNewEventId(),
            data: llmRequest.contents,
          },
          () => connection.sendHistory(llmRequest.contents),
        );
      }

      let sendError: unknown;
      const sendAbort = new AbortController();
      // Stop the send loop when either the invocation aborts or this
      // attempt's connection is torn down. AbortSignal.any cleans up its
      // listeners on the input signals automatically.
      const combinedAbort = invocationContext.abortSignal
        ? AbortSignal.any([invocationContext.abortSignal, sendAbort.signal])
        : sendAbort.signal;
      // An idle receive() ends only when the connection closes, and the send
      // loop does not close it when the invocation aborts: it returns, and it
      // drops a `close` request that it reads in the same tick. Close the
      // connection here, so that an abort ends the receive loop at once.
      const invocationAbortSignal = invocationContext.abortSignal;
      const closeOnInvocationAbort = () => {
        sendAbort.abort();
        connection.close().catch((error: unknown) => {
          logger.warn('Error closing live connection after an abort:', error);
        });
      };
      if (invocationAbortSignal?.aborted) {
        closeOnInvocationAbort();
      } else {
        invocationAbortSignal?.addEventListener(
          'abort',
          closeOnInvocationAbort,
          {once: true},
        );
      }
      invocationContext.activeStreamingTools ??= {};
      const sendTask = this.runSendLoop(
        invocationContext,
        connection,
        invocationContext.liveRequestQueue,
        combinedAbort,
        invocationContext.abortSignal,
        invocationContext.activeStreamingTools,
      );
      sendTask.catch((error) => {
        logger.error('Error in live send loop:', error);
        sendError = error;
        sendAbort.abort(error);
        connection.close().catch((err) => {
          logger.warn('Error closing connection after send loop failure:', err);
        });
      });

      let reconnect = false;
      try {
        for await (const event of new Aclosing(
          this.runReceiveLoop(
            invocationContext,
            connection,
            llmRequest,
            sendAbort,
            sendTask,
          ),
        )) {
          yield event;
        }
      } catch (err) {
        const canReconnect =
          !!invocationContext.liveSessionResumptionHandle &&
          (err instanceof LiveReconnectSignal || isRecoverableLiveError(err));
        if (canReconnect) {
          reconnect = true;
          logger.info(
            'Live connection closed; will reconnect with session handle.',
            err,
          );
        } else {
          throw err;
        }
      } finally {
        invocationAbortSignal?.removeEventListener(
          'abort',
          closeOnInvocationAbort,
        );
        // Cancel the send loop and close the connection on every exit path,
        // including early consumer breaks.
        await this.teardownLiveConnection(sendAbort, connection, sendTask);
      }

      if (invocationContext.abortSignal?.aborted) {
        return;
      }

      if (sendError) {
        throw sendError;
      }

      if (!reconnect) {
        return;
      }

      reconnectAttempts += 1;
      if (reconnectAttempts > MAX_LIVE_RECONNECT_ATTEMPTS) {
        throw new Error(
          `Max live reconnection attempts reached (${reconnectAttempts}).`,
        );
      }
    }
  }

  private async *runLivePreprocess(
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
  ): AsyncGenerator<Event, void, void> {
    for (const processor of this.requestProcessors) {
      for await (const event of new Aclosing(
        processor.runAsync(invocationContext, llmRequest),
      )) {
        if (invocationContext.abortSignal?.aborted) {
          return;
        }
        yield event;
      }
      if (
        invocationContext.endInvocation ||
        invocationContext.abortSignal?.aborted
      ) {
        return;
      }
    }
    const multipleTools =
      this.tools.length > 1 ||
      Object.keys(llmRequest.toolsDict).length > 0 ||
      getTransferTargets(this).length > 0;
    const getModel = () =>
      this.configuredModel ?? this.resolveLlm(invocationContext);
    for (const toolUnion of this.tools) {
      const toolContext = new Context({invocationContext});
      if (isBaseToolset(toolUnion)) {
        await toolUnion.processLlmRequest(toolContext, llmRequest);
        if (invocationContext.abortSignal?.aborted) {
          return;
        }
      }
      const tools = (
        await convertToolUnionToTools({
          toolUnion,
          context: new ReadonlyContext(invocationContext),
          getModel,
          multipleTools,
        })
      ).filter((tool) =>
        isToolAllowed({
          tool,
          toolUnion,
          allowedTools: llmRequest.allowedTools,
          multipleTools,
        }),
      );
      if (invocationContext.abortSignal?.aborted) {
        return;
      }
      for (const tool of tools) {
        await tool.processLlmRequest({toolContext, llmRequest});
        if (invocationContext.abortSignal?.aborted) {
          return;
        }
      }
    }
  }

  private async runSendLoop(
    invocationContext: InvocationContext,
    connection: BaseLlmConnection,
    liveRequestQueue: LiveRequestQueue,
    sendAbortSignal?: AbortSignal,
    invocationAbortSignal?: AbortSignal,
    activeStreamingTools?: Record<string, ActiveStreamingTool>,
  ): Promise<void> {
    while (true) {
      if (sendAbortSignal?.aborted || invocationAbortSignal?.aborted) {
        return;
      }
      let liveRequest: LiveRequest;
      try {
        // Pass the abort signal so a parked read is released on teardown
        // (reconnect, agent transfer) instead of stranding a waiter that
        // would later steal a request from the next connection's send loop.
        liveRequest = await liveRequestQueue.get(sendAbortSignal);
      } catch (error) {
        if (sendAbortSignal?.aborted || invocationAbortSignal?.aborted) {
          return;
        }
        throw error;
      }
      // A read that resolves in the same tick as the teardown still returns
      // its request. Drop it: the connection is closing, and the request
      // must not reach the streaming tools or the live audio cache. A dropped
      // `close` request does not close the connection here: runLiveFlow closes
      // it on a teardown and on an invocation abort. The log names that case.
      if (sendAbortSignal?.aborted || invocationAbortSignal?.aborted) {
        logger.debug(
          liveRequest.close
            ? 'Dropped a close request that was read during teardown.'
            : 'Dropped a live request that was read during teardown.',
        );
        return;
      }
      if (activeStreamingTools) {
        for (const activeStreamingTool of Object.values(activeStreamingTools)) {
          if (activeStreamingTool.stream) {
            activeStreamingTool.stream.send(liveRequest);
          }
        }
      }
      try {
        await this.dispatchLiveRequest(
          invocationContext,
          connection,
          liveRequest,
        );
      } catch (error) {
        if (sendAbortSignal?.aborted || invocationAbortSignal?.aborted) {
          logger.debug('Send failed after teardown:', error);
          return;
        }
        logger.error('Error dispatching live request to model:', error);
        throw error;
      }
      // Cooperative yield: avoid starving the event loop when the queue is
      // backlogged so receive-loop events get a chance to interleave.
      await Promise.resolve();
      if (liveRequest.close) {
        return;
      }
    }
  }

  private async dispatchLiveRequest(
    invocationContext: InvocationContext,
    connection: BaseLlmConnection,
    liveRequest: LiveRequest,
  ): Promise<void> {
    if (liveRequest.close) {
      await connection.close();
      return;
    }
    if (liveRequest.activityStart) {
      await connection.sendActivityStart?.();
      return;
    }
    if (liveRequest.activityEnd) {
      await connection.sendActivityEnd?.();
      return;
    }
    if (liveRequest.blob) {
      if (invocationContext.runConfig?.saveLiveBlob) {
        cacheRealtimeAudio({
          invocationContext,
          blob: liveRequest.blob,
          cacheType: 'input',
        });
      }
      await connection.sendRealtime(liveRequest.blob);
      return;
    }
    if (liveRequest.content) {
      await connection.sendContent(liveRequest.content);
    }
  }

  /**
   * Tears down a live attempt: stops the send loop, closes the connection
   * (swallowing close errors), and waits for the send task to settle. Used
   * before reconnecting or propagating an error.
   */
  private async teardownLiveConnection(
    sendAbort: AbortController,
    connection: BaseLlmConnection,
    sendTask: Promise<void>,
  ): Promise<void> {
    sendAbort.abort();
    try {
      await connection.close();
    } catch (error) {
      logger.warn('Error closing live connection:', error);
    }
    await sendTask.catch(() => undefined);
  }

  private async *runReceiveLoop(
    invocationContext: InvocationContext,
    connection: BaseLlmConnection,
    llmRequest: LlmRequest,
    sendAbort: AbortController,
    sendTask: Promise<void>,
  ): AsyncGenerator<Event, void, void> {
    // A connection's receive() may end after each model turn, so call it
    // again until a call yields nothing, which means the connection closed.
    // A custom BaseLlmConnection must therefore return an empty receive()
    // once it is closed, or this loop does not end.
    let receivedAny = true;
    while (receivedAny) {
      receivedAny = false;
      for await (const llmResponse of new Aclosing(connection.receive())) {
        receivedAny = true;
        if (invocationContext.abortSignal?.aborted) {
          return;
        }
        if (sendAbort.signal.aborted) {
          return;
        }

        // Capture the latest server-provided resumption handle on the
        // invocation context so that any subsequent reconnect attempt can
        // resume server-side state instead of replaying history.
        if (llmResponse.liveSessionResumptionUpdate?.newHandle) {
          invocationContext.liveSessionResumptionHandle =
            llmResponse.liveSessionResumptionUpdate.newHandle;
        }

        // GoAway is the server's "I'm about to close; reconnect with your
        // resumption handle" signal. Throw a sentinel to break the outer
        // reconnect loop in runLiveFlow.
        if (llmResponse.goAway) {
          logger.info(
            'Received goAway from live server; triggering reconnect.',
          );
          throw new LiveReconnectSignal('goAway');
        }

        // Input transcriptions are the user speaking; echoed user-role
        // content (e.g. function responses) likewise belongs to the user side.
        const author =
          llmResponse.inputTranscription || llmResponse.content?.role === 'user'
            ? 'user'
            : this.name;

        const modelResponseEvent = createEvent({
          invocationId: invocationContext.invocationId,
          author,
          branch: invocationContext.branch,
        });

        for await (const event of new Aclosing(
          this.postprocessLive(
            invocationContext,
            llmRequest,
            llmResponse,
            modelResponseEvent,
          ),
        )) {
          yield event;

          // Send function responses directly through the connection rather
          // than via the live request queue. The TS LiveRequestQueue rejects
          // sends after close (strict semantics), and callers commonly close
          // the queue at end-of-input before the model finishes ferrying tool
          // results back. Python's queue tolerates post-close sends, but
          // porting that semantics is out of scope here.
          if (event.content && getFunctionResponses(event).length > 0) {
            await connection.sendContent(event.content);
          }

          const taskCompleted = getFunctionResponses(event).some(
            (r) => r.name === 'task_completed',
          );
          if (taskCompleted) {
            await sleep(TRANSFER_AGENT_DELAY_MS);
            return;
          }

          // Handle agent transfer triggered by a transfer_to_agent function
          // response. The active connection is closed and the destination
          // sub-agent's runLive is yielded into the same generator.
          const transferTo = event.actions?.transferToAgent;
          if (transferTo) {
            // Brief delay lets the model finish flushing pending audio for
            // the in-flight turn before we tear down the connection.
            await sleep(TRANSFER_AGENT_DELAY_MS);
            // Stop the parent send loop before the sub-agent starts its own,
            // so the two never consume the shared liveRequestQueue
            // concurrently (mirrors `send_task.cancel()` in the Python flow).
            sendAbort.abort();
            await connection.close();
            // The abort does not stop a send that is in flight. Wait for the
            // loop to end, so that it does not dispatch or cache a request
            // after the sub-agent starts. runLiveFlow reports a send error.
            await sendTask.catch(() => undefined);
            const agent = requireAgent(invocationContext);
            const subAgent = agent.rootAgent.findAgent(transferTo);
            if (subAgent) {
              const previousAgent = invocationContext.agent;
              invocationContext.agent = subAgent;
              // Child agent starts its own live session; do not carry over
              // the parent's resumption handle or runConfig handle.
              const previousHandle =
                invocationContext.liveSessionResumptionHandle;
              const previousRunConfig = invocationContext.runConfig;
              invocationContext.liveSessionResumptionHandle = undefined;
              if (previousRunConfig?.sessionResumption?.handle !== undefined) {
                const sessionResumption = {
                  ...previousRunConfig.sessionResumption,
                };
                delete sessionResumption.handle;
                invocationContext.runConfig = {
                  ...previousRunConfig,
                  sessionResumption,
                };
              }
              try {
                for await (const subEvent of new Aclosing(
                  subAgent.runLive(invocationContext),
                )) {
                  yield subEvent;
                }
              } finally {
                invocationContext.agent = previousAgent;
                invocationContext.liveSessionResumptionHandle = previousHandle;
                invocationContext.runConfig = previousRunConfig;
              }
            }
            return;
          }
        }
      }
    }
  }

  private async *postprocessLive(
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
    llmResponse: LlmResponse,
    modelResponseEvent: Event,
  ): AsyncGenerator<Event, void, void> {
    for (const processor of this.responseProcessors) {
      for await (const event of new Aclosing(
        processor.runAsync(invocationContext, llmResponse),
      )) {
        yield event;
      }
    }

    // Skip purely empty responses, but allow control signals to surface.
    if (
      !llmResponse.content &&
      !llmResponse.errorCode &&
      !llmResponse.interrupted &&
      !llmResponse.turnComplete &&
      !llmResponse.inputTranscription &&
      !llmResponse.outputTranscription &&
      !llmResponse.usageMetadata &&
      !llmResponse.liveSessionResumptionUpdate
    ) {
      return;
    }

    // The connection layer (GeminiLlmConnection.receive) emits resumption
    // updates and transcriptions as standalone, single-field responses --
    // never combined with `content`. Each is therefore handled with an early
    // return; if that invariant changes, co-located fields would be dropped
    // here and these branches would need to merge instead.
    if (llmResponse.liveSessionResumptionUpdate) {
      yield createEvent({
        ...modelResponseEvent,
        liveSessionResumptionUpdate: llmResponse.liveSessionResumptionUpdate,
      });
      return;
    }

    if (llmResponse.inputTranscription) {
      yield createEvent({
        ...modelResponseEvent,
        inputTranscription: llmResponse.inputTranscription,
        partial: llmResponse.partial,
      });
      return;
    }
    if (llmResponse.outputTranscription) {
      yield createEvent({
        ...modelResponseEvent,
        outputTranscription: llmResponse.outputTranscription,
        partial: llmResponse.partial,
      });
      return;
    }

    // With saveLiveBlob, the end of a turn and an interruption save the cached
    // audio. On a barge-in the interrupted event goes out before the save, so
    // the caller can stop queued playback at once. Otherwise the audio is saved
    // first, so a caller that stops reading at turnComplete has the saved turn.
    const saveLiveBlob = invocationContext.runConfig?.saveLiveBlob;
    const isBargeIn = llmResponse.interrupted && !llmResponse.turnComplete;
    if (saveLiveBlob) {
      // Unlike adk-python, the audio of this response is cached before the
      // save, so audio that arrives with a control signal stays in its turn.
      for (const part of llmResponse.content?.parts ?? []) {
        if (part.inlineData) {
          cacheRealtimeAudio({
            invocationContext,
            blob: part.inlineData,
            cacheType: 'output',
          });
        }
      }
    }
    if (saveLiveBlob && !isBargeIn) {
      yield* await flushRealtimeCachesOnControlEvent(
        invocationContext,
        llmResponse,
      );
    }

    const mergedEvent = createEvent({
      ...modelResponseEvent,
      ...llmResponse,
    });

    const functionCalls = getFunctionCalls(mergedEvent);
    if (mergedEvent.content && functionCalls.length) {
      populateClientFunctionCallId(mergedEvent);
      if (!mergedEvent.partial) {
        mergedEvent.longRunningToolIds = Array.from(
          getLongRunningFunctionCalls(functionCalls, llmRequest.toolsDict),
        );
      }
    }

    yield mergedEvent;

    if (saveLiveBlob && isBargeIn) {
      yield* await flushRealtimeCachesOnControlEvent(
        invocationContext,
        llmResponse,
      );
    }

    // Execute any function calls returned in this event.
    if (!functionCalls.length || mergedEvent.partial) {
      return;
    }

    const functionResponseEvent = await handleFunctionCallsLive({
      invocationContext,
      functionCallEvent: mergedEvent,
      toolsDict: llmRequest.toolsDict,
      beforeToolCallbacks: this.canonicalBeforeToolCallbacks,
      afterToolCallbacks: this.canonicalAfterToolCallbacks,
      onToolErrorCallbacks: this.canonicalOnToolErrorCallbacks,
    });
    if (!functionResponseEvent) {
      return;
    }
    const authEvent = generateAuthEvent(
      invocationContext,
      functionResponseEvent,
    );
    if (authEvent) {
      yield authEvent;
    }
    yield functionResponseEvent;
  }

  private async *runOneStepAsync(
    invocationContext: InvocationContext,
    replayedCallEvents: Set<Event>,
  ): AsyncGenerator<Event, void, void> {
    invocationContext.canonicalToolsCache = undefined;

    // Short-circuit immediately when resuming on an unresolved long-running
    // function call with no subsequent user event, avoiding wasted request or
    // toolset processing. When a user event follows (for example, plain-text
    // confirmation, NodeTool input, or a partial multi-LRO reply), run through
    // the resume preprocessors first and re-check before compaction, content
    // assembly, caching, and toolset resolution.
    const trailingPause = getTrailingCallPauseState(invocationContext);
    let lastResumeProcessorIndex = -1;
    for (let i = 0; i < this.requestProcessors.length; i++) {
      if (RESUME_REQUEST_PROCESSORS.has(this.requestProcessors[i])) {
        lastResumeProcessorIndex = i;
      }
    }
    if (
      trailingPause.isPaused &&
      (!trailingPause.hasUserEventAfterCall || lastResumeProcessorIndex === -1)
    ) {
      return;
    }

    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: Object.create(null),
      liveConnectConfig: {},
    };

    // =========================================================================
    // Preprocess before calling the LLM
    // =========================================================================
    // Runs request processors.
    let preprocessYieldedFinalResponse = false;
    for (let i = 0; i < this.requestProcessors.length; i++) {
      const processor = this.requestProcessors[i];
      for await (const event of new Aclosing(
        processor.runAsync(invocationContext, llmRequest),
      )) {
        if (invocationContext.abortSignal?.aborted) {
          return;
        }

        const ownEvent = isOwnBranchEvent({
          event,
          agentName: this.name,
          branch: invocationContext.branch,
        });

        if (
          ownEvent &&
          getFunctionResponses(event).length > 0 &&
          isFinalResponse(event)
        ) {
          preprocessYieldedFinalResponse = true;
        }

        yield event;

        const nextAgentName = ownEvent
          ? event.actions.transferToAgent
          : undefined;
        if (nextAgentName) {
          const nextAgent = this.getAgentByName(
            invocationContext,
            nextAgentName,
          );
          for await (const transferEvent of new Aclosing(
            nextAgent.runAsync(invocationContext),
          )) {
            if (invocationContext.abortSignal?.aborted) {
              return;
            }

            yield transferEvent;
          }
          return;
        }
      }

      if (
        preprocessYieldedFinalResponse ||
        invocationContext.endInvocation ||
        invocationContext.abortSignal?.aborted
      ) {
        return;
      }

      if (
        i === lastResumeProcessorIndex &&
        hasPausedTrailingEvent(invocationContext)
      ) {
        return;
      }
    }
    // TODO - b/425992518: check if tool preprocessors can be simplified.
    // Run pre-processors for tools.
    const allTools = [...this.tools];
    const outputSchemaForTool = this.outputSchemaSource ?? this.outputSchema;
    if (this.mode === 'task') {
      // Task mode: the agent completes by calling `finish_task` (whose params
      // mirror the output schema) rather than emitting structured output.
      allTools.push(this.finishTaskTool);
    } else if (outputSchemaForTool) {
      const useSetModelResponseTool =
        await resolveShouldUseSetModelResponseTool({
          agent: this,
          invocationContext,
          llmRequest,
        });
      if (invocationContext.abortSignal?.aborted) {
        return;
      }
      if (useSetModelResponseTool) {
        if (llmRequest.config) {
          delete llmRequest.config.responseSchema;
          if (this.generateContentConfig?.responseMimeType !== undefined) {
            llmRequest.config.responseMimeType =
              this.generateContentConfig.responseMimeType;
          } else {
            delete llmRequest.config.responseMimeType;
          }
        }
        if (
          !systemInstructionIncludes(
            llmRequest.config?.systemInstruction,
            SET_MODEL_RESPONSE_INSTRUCTION,
          )
        ) {
          appendInstructions(llmRequest, [SET_MODEL_RESPONSE_INSTRUCTION]);
        }
        if (
          !allTools.some(isSetModelResponseTool) &&
          !Object.hasOwn(llmRequest.toolsDict, SET_MODEL_RESPONSE_TOOL_NAME)
        ) {
          allTools.push(new SetModelResponseTool(outputSchemaForTool));
        }
      }
    }
    // Collect turn metadata and event actions
    // TODO - b/425992518: misleading, this is passing metadata.
    const modelResponseEvent = createEvent({
      invocationId: invocationContext.invocationId,
      author: this.name,
      branch: invocationContext.branch,
    });
    const multipleTools =
      allTools.length > 1 ||
      Object.keys(llmRequest.toolsDict).length > 0 ||
      getTransferTargets(this).length > 0;
    const getModel = () =>
      this.configuredModel ?? this.resolveLlm(invocationContext);
    const resolvedCanonicalTools: BaseTool[] = [];
    for (let i = 0; i < allTools.length; i++) {
      const toolUnion = allTools[i];
      const toolContext = new Context({
        invocationContext,
        eventActions: modelResponseEvent.actions,
      });

      if (isBaseToolset(toolUnion)) {
        await toolUnion.processLlmRequest(toolContext, llmRequest);

        if (invocationContext.abortSignal?.aborted) {
          return;
        }
      }

      // process all tools from this tool union
      const convertedTools = await convertToolUnionToTools({
        toolUnion,
        context: new ReadonlyContext(invocationContext),
        getModel,
        multipleTools,
      });
      if (invocationContext.abortSignal?.aborted) {
        return;
      }
      if (i < this.tools.length) {
        resolvedCanonicalTools.push(...convertedTools);
      }
      const tools = convertedTools.filter((tool) => {
        // If allowedTools is not set, allow all tools. Otherwise, only allow
        // tools that are in the allowedTools set.
        // The allowedTools set is populated by request processors.
        return (
          isToolAllowed({
            tool,
            toolUnion,
            allowedTools: llmRequest.allowedTools,
            multipleTools,
          }) || tool.name === SET_MODEL_RESPONSE_TOOL_NAME
        );
      });

      for (const tool of tools) {
        await tool.processLlmRequest({toolContext, llmRequest});

        if (invocationContext.abortSignal?.aborted) {
          return;
        }
      }
    }
    invocationContext.canonicalToolsCache = resolvedCanonicalTools;
    // =========================================================================
    // Global runtime interruption
    // =========================================================================
    // TODO - b/425992518: global runtime interruption, hacky, fix.
    if (
      invocationContext.endInvocation ||
      invocationContext.abortSignal?.aborted
    ) {
      return;
    }

    // Resume the LLM agent based on the trailing turn window: user content
    // continues the normal flow, whereas unexecuted non-long-running calls on a
    // non-partial functionCall event authored by this agent (with no subsequent
    // agent content response on this branch) are dispatched directly without
    // issuing a duplicate LLM call. Limiting replay to non-partial events
    // authored by this agent prevents replaying streamed partial chunks or
    // foreign/user-supplied calls; omitting answered and long-running calls
    // lets mixed `[fast, lro]` turns recover fast calls once the LRO is
    // answered without re-running paused or answered calls; tracking
    // `replayedCallEvents` prevents replaying the same source event twice if a
    // caller iterates `runAsync` without persisting yielded events.
    const unexecutedCall = getUnexecutedAgentFunctionCallEvent(
      invocationContext,
      this.name,
    );
    if (unexecutedCall && !replayedCallEvents.has(unexecutedCall.sourceEvent)) {
      if (invocationContext.shouldPauseInvocation(unexecutedCall.replayEvent)) {
        return;
      }
      replayedCallEvents.add(unexecutedCall.sourceEvent);
      for await (const event of new Aclosing(
        this.handleFunctionCallsPostprocess({
          invocationContext,
          functionCallEvent: unexecutedCall.replayEvent,
          llmRequest,
        }),
      )) {
        if (invocationContext.abortSignal?.aborted) {
          return;
        }
        yield event;
      }
      return;
    }

    // =========================================================================
    // Calls the LLM
    // =========================================================================
    try {
      for await (const llmResponse of new Aclosing(
        this.callLlmAsync(invocationContext, llmRequest, modelResponseEvent),
      )) {
        if (invocationContext.abortSignal?.aborted) {
          return;
        }

        const recordedError = stepErrorState.get(modelResponseEvent);
        if (
          recordedError?.kind === 'unrecoveredError' &&
          recordedError.response === llmResponse
        ) {
          stepErrorState.delete(modelResponseEvent);
          yield createEvent({
            invocationId: invocationContext.invocationId,
            author: this.name,
            branch: invocationContext.branch,
            ...llmResponse,
          });
          return;
        }

        if (invocationContext.runConfig?.supportCfc && isEvent(llmResponse)) {
          modelResponseEvent.id = createNewEventId();
          modelResponseEvent.timestamp = Date.now();
          yield llmResponse;
          continue;
        }

        // ======================================================================
        // Postprocess after calling the LLM
        // ======================================================================
        for await (const event of new Aclosing(
          this.postprocess(
            invocationContext,
            llmRequest,
            llmResponse,
            modelResponseEvent,
          ),
        )) {
          if (invocationContext.abortSignal?.aborted) {
            return;
          }

          // Partial chunks of one streaming response share the base id;
          // mint a fresh id only after a complete event so distinct
          // responses differ.
          if (!event.partial) {
            modelResponseEvent.id = createNewEventId();
          }
          yield event;
        }
      }
    } catch (stepError: unknown) {
      if (isInvocationCancellation(stepError, invocationContext.abortSignal)) {
        throw stepError;
      }
      if (invocationContext.abortSignal?.aborted) {
        return;
      }
      const recordedError = stepErrorState.get(modelResponseEvent);
      if (
        recordedError?.kind === 'callbackError' &&
        Object.is(recordedError.value, stepError)
      ) {
        propagateErrorToTransferSink(invocationContext, recordedError);
        throw stepError;
      }
      if (stepError instanceof Error) {
        const {errorCode, errorMessage} = parseErrorResponseFields(stepError);
        yield createEvent({
          invocationId: invocationContext.invocationId,
          author: this.name,
          branch: invocationContext.branch,
          errorCode,
          errorMessage,
        });
        return;
      }
      if (
        recordedError?.kind === 'loggedUnknownError' &&
        Object.is(recordedError.value, stepError)
      ) {
        propagateErrorToTransferSink(invocationContext, recordedError);
      } else {
        logger.error('Unknown error during response generation', stepError);
        propagateErrorToTransferSink(invocationContext, {
          kind: 'loggedUnknownError',
          value: stepError,
        });
      }
      throw stepError;
    }
  }

  private async *postprocess(
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
    llmResponse: LlmResponse,
    modelResponseEvent: Event,
  ): AsyncGenerator<Event, void, void> {
    // =========================================================================
    // Runs response processors
    // =========================================================================
    for (const processor of this.responseProcessors) {
      for await (const event of new Aclosing(
        processor.runAsync(invocationContext, llmResponse),
      )) {
        if (invocationContext.abortSignal?.aborted) {
          return;
        }

        yield event;
      }
    }

    // =========================================================================
    // Builds the merged model response event
    // =========================================================================
    // A response with NO content that carries usageMetadata or cacheMetadata
    // is a stream-end metadata report, not an absent model response. In SSE
    // streaming, close() reports token counts this way whenever the turn's
    // parts were already yielded (for example, a tool-call-only turn), and
    // Gemini.generateContentAsync synthesizes {partial: false, cacheMetadata}
    // when a stream finishes without emitting usageMetadata so session history
    // records the active cache for reuse instead of orphaning it.
    //
    // Deliberately narrow: this covers `content === undefined` ONLY. A response
    // with an empty PARTS ARRAY stays suppressed, because emitting one puts
    // `content: {parts: []}` into session history and Vertex then rejects the
    // NEXT request with HTTP 400 (#21, #22). A content-less event carries no
    // such content, and buildContents() skips events without `content.role`, so
    // it never enters history at all.
    const isMetadataOnlyReport =
      !llmResponse.content &&
      (!!llmResponse.usageMetadata || !!llmResponse.cacheMetadata);

    // If no model response, skip.
    if (
      (!llmResponse.content || llmResponse.content.parts?.length === 0) &&
      !llmResponse.errorCode &&
      !llmResponse.errorMessage &&
      !llmResponse.interrupted &&
      !isMetadataOnlyReport
    ) {
      return;
    }

    // Stamp at build time so each streamed chunk gets its own timestamp and
    // timestamp order matches append order.
    modelResponseEvent.timestamp = Date.now();
    // Merge llm response with model response event.
    const mergedEvent = createEvent({
      ...modelResponseEvent,
      ...llmResponse,
    });

    if (mergedEvent.content) {
      const functionCalls = getFunctionCalls(mergedEvent);
      if (functionCalls && functionCalls.length) {
        populateClientFunctionCallId(mergedEvent);
        // TODO - b/425992518: hacky, transaction log, simplify.
        // Long running is a property of tool in registry.
        if (!mergedEvent.partial) {
          mergedEvent.longRunningToolIds = Array.from(
            getLongRunningFunctionCalls(functionCalls, llmRequest.toolsDict),
          );
        }
      }
    }
    yield mergedEvent;

    // =========================================================================
    // Process function calls if any, which inlcudes agent transfer.
    // =========================================================================
    if (!getFunctionCalls(mergedEvent)?.length) {
      return;
    }

    // Partial events are not saved to the session, and the final event repeats
    // their function calls, so only the final event runs them.
    if (mergedEvent.partial) {
      return;
    }

    for await (const event of new Aclosing(
      this.handleFunctionCallsPostprocess({
        invocationContext,
        functionCallEvent: mergedEvent,
        llmRequest,
        modelResponseEvent,
      }),
    )) {
      if (invocationContext.abortSignal?.aborted) {
        return;
      }

      yield event;
    }
  }

  private async *handleFunctionCallsPostprocess({
    invocationContext,
    functionCallEvent,
    llmRequest,
    modelResponseEvent,
  }: {
    invocationContext: InvocationContext;
    functionCallEvent: Event;
    llmRequest: LlmRequest;
    modelResponseEvent?: Event;
  }): AsyncGenerator<Event, void, void> {
    if (invocationContext.runConfig?.pauseOnToolCalls) {
      invocationContext.endInvocation = true;
      return;
    }

    // Call functions
    // TODO - b/425992518: bloated funciton input, fix.
    // Tool callback passed to get rid of cyclic dependency.
    // A NodeTool (running a node/workflow) streams the node's intermediate and
    // interrupt events into `invocationContext.eventQueue`; drain it concurrently
    // so those events interleave into this agent's output stream. The tool runs
    // in a self-contained task that captures its result/error and always closes
    // the queue, so there is a single error path (no unhandled rejection).
    const eventQueue = new AsyncQueue<Event>();
    invocationContext.eventQueue = eventQueue;
    const toolTask = (async (): Promise<{
      event: Event | null;
      error?: unknown;
    }> => {
      try {
        const event = await handleFunctionCallsAsync({
          invocationContext: invocationContext,
          functionCallEvent,
          toolsDict: llmRequest.toolsDict,
          beforeToolCallbacks: this.canonicalBeforeToolCallbacks,
          afterToolCallbacks: this.canonicalAfterToolCallbacks,
          onToolErrorCallbacks: this.canonicalOnToolErrorCallbacks,
        });
        return {event};
      } catch (error) {
        return {event: null, error};
      } finally {
        eventQueue.close();
      }
    })();
    for await (const queuedEvent of eventQueue) {
      yield queuedEvent;
    }
    const {event: functionResponseEvent, error: toolError} = await toolTask;
    invocationContext.eventQueue = undefined;
    if (toolError) {
      throw toolError;
    }

    if (!functionResponseEvent || invocationContext.abortSignal?.aborted) {
      return;
    }

    // Yiels an authentication event if any.
    // TODO - b/425992518: transaction log session, simplify.
    const authEvent = generateAuthEvent(
      invocationContext,
      functionResponseEvent,
    );
    if (authEvent) {
      yield authEvent;
    }

    // Yields a tool confirmation event if any.
    const toolConfirmationEvent = generateRequestConfirmationEvent({
      invocationContext: invocationContext,
      functionCallEvent,
      functionResponseEvent: functionResponseEvent,
    });
    if (toolConfirmationEvent) {
      // Parallel calls that needed no confirmation have already run. Their
      // responses are stored before the pause, or the resumed request carries
      // those calls without responses, which the model rejects. Each action is
      // stored once: the responses keep the state and artifact changes, and
      // the gate keeps the confirmation request and stays the final event.
      if (hasSettledResponses(functionResponseEvent)) {
        // Only requestedToolConfirmations and skipSummarization move to the
        // gate. Every other field (stateDelta, artifactDelta,
        // requestedAuthConfigs, transferToAgent, escalate, agentState, ...)
        // intentionally stays on functionResponseEvent.
        const {requestedToolConfirmations, skipSummarization, ...settled} =
          functionResponseEvent.actions;
        functionResponseEvent.actions = createEventActions(settled);
        toolConfirmationEvent.actions = createEventActions({
          requestedToolConfirmations,
          skipSummarization,
        });
        yield functionResponseEvent;
      }
      yield toolConfirmationEvent;
      invocationContext.endInvocation = true;
      return;
    }

    yield functionResponseEvent;

    const structuredResponse = getStructuredModelResponse(
      functionResponseEvent,
    );
    if (structuredResponse !== undefined) {
      yield createFinalModelResponseEvent({
        invocationContext,
        author: this.name,
        jsonResponse: structuredResponse,
        setModelResponse: functionResponseEvent.actions.setModelResponse,
      });
    }

    // If model instruct to transfer to an agent, run the transferred agent.
    const nextAgentName = functionResponseEvent.actions.transferToAgent;
    if (nextAgentName) {
      const nextAgent = this.getAgentByName(invocationContext, nextAgentName);
      const {session, invocationId, nodeToolDepth, branch} = invocationContext;
      const sink: TransferErrorSink = {
        invocationId,
        nodeToolDepth,
        branch,
        propagated: [],
      };
      const sinks: Set<TransferErrorSink> =
        activeTransferSinks.get(session) ?? new Set();
      if (modelResponseEvent) {
        activeTransferSinks.set(session, sinks.add(sink));
      }
      try {
        for await (const event of new Aclosing(
          nextAgent.runAsync(invocationContext),
        )) {
          if (invocationContext.abortSignal?.aborted) {
            return;
          }

          yield event;
        }
      } catch (error: unknown) {
        if (modelResponseEvent) {
          const matched = [...sink.propagated]
            .reverse()
            .find((s) => Object.is(s.value, error));
          if (matched) {
            stepErrorState.set(modelResponseEvent, matched);
          }
        }
        throw error;
      } finally {
        if (modelResponseEvent) {
          sinks.delete(sink);
          if (sinks.size === 0) {
            activeTransferSinks.delete(session);
          }
        }
      }
    }
  }

  private getSubagentToResume(
    context: InvocationContext,
  ): BaseAgent | undefined {
    const events = context.getEvents({
      currentInvocation: true,
      currentBranch: true,
    });
    if (events.length === 0) {
      return undefined;
    }

    let lastEvent: Event | undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      if (!isContentlessUserEvent(events[i])) {
        lastEvent = events[i];
        break;
      }
    }
    if (!lastEvent) {
      return undefined;
    }

    if (lastEvent.author === this.name) {
      return this.getTransferToAgentOrNone(context, lastEvent, this.name);
    }

    if (
      lastEvent.author === 'user' &&
      getFunctionResponses(lastEvent).length > 0
    ) {
      const functionCallEvent = findMatchingFunctionCall(
        context.getEvents({currentInvocation: true}),
        lastEvent,
      );
      if (!functionCallEvent) {
        throw new Error(
          `No agent to transfer to for resuming agent from function response ${this.name}`,
        );
      }
      if (functionCallEvent.author === this.name) {
        return undefined;
      }
    }

    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (event.actions.transferToAgent === this.name) {
        return undefined;
      }
      const agent = this.getTransferToAgentOrNone(context, event, this.name);
      if (agent) {
        return agent;
      }
    }

    return undefined;
  }

  private getTransferToAgentOrNone(
    context: InvocationContext,
    event: Event,
    fromAgent: string,
  ): BaseAgent | undefined {
    const functionResponses = getFunctionResponses(event);
    if (functionResponses.length === 0) {
      return undefined;
    }
    const targetAgent = event.actions.transferToAgent;
    if (
      targetAgent === undefined ||
      event.author !== fromAgent ||
      targetAgent === fromAgent
    ) {
      return undefined;
    }
    for (const functionResponse of functionResponses) {
      if (functionResponse.name === 'transfer_to_agent') {
        return this.getAgentByName(context, targetAgent);
      }
    }
    return undefined;
  }

  /**
   * Retrieves an agent from the agent tree by its name.
   *
   * Prefers declared transfer targets of this agent before falling back to
   * a depth-first search from the root agent.
   *
   * @param invocationContext The current invocation context.
   * @param agentName The name of the agent to retrieve.
   * @returns The agent with the given name.
   * @throws Error if the agent is not found.
   */
  private getAgentByName(
    invocationContext: InvocationContext,
    agentName: string,
  ): BaseAgent {
    for (const target of getTransferTargets(this)) {
      if (target.name === agentName) {
        return target;
      }
    }

    const rootAgent = requireAgent(invocationContext).rootAgent;
    const agentToRun = rootAgent.findAgent(agentName);
    if (!agentToRun) {
      const available = collectAvailableAgentNames(rootAgent);
      throw new Error(
        `Agent '${agentName}' not found.\n` +
          `Available agents: ${available.join(', ')}\n\n` +
          'Possible causes:\n' +
          '  1. Agent not registered before being referenced\n' +
          '  2. Agent name mismatch (typo or case sensitivity)\n' +
          '  3. Timing issue (agent referenced before creation)\n\n' +
          'Suggested fixes:\n' +
          '  - Verify agent is registered with root agent\n' +
          '  - Check agent name spelling and case\n' +
          '  - Ensure agents are created before being referenced',
      );
    }
    return agentToRun;
  }

  protected async *callLlmAsync(
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
    modelResponseEvent: Event,
  ): AsyncGenerator<LlmResponse, void, void> {
    stepErrorState.delete(modelResponseEvent);

    // Runs before_model_callback if it exists.
    const beforeModelResponse = await this.handleBeforeModelCallback(
      invocationContext,
      llmRequest,
      modelResponseEvent,
    );

    if (invocationContext.abortSignal?.aborted) {
      return;
    }

    if (beforeModelResponse) {
      yield beforeModelResponse;
      return;
    }

    llmRequest.config ??= {};
    llmRequest.config.labels ??= {};

    // Add agent name as a label to the llm_request. This will help with slicing
    // the billing reports on a per-agent basis.
    if (!llmRequest.config.labels[ADK_AGENT_NAME_LABEL_KEY]) {
      llmRequest.config.labels[ADK_AGENT_NAME_LABEL_KEY] = this.name;
    }

    invocationContext.incrementLlmCallCount();
    if (invocationContext.runConfig?.supportCfc) {
      invocationContext.liveRequestQueue ??= new LiveRequestQueue();
      const liveRequestQueue = invocationContext.liveRequestQueue;
      try {
        yield* this.consumeModelStream({
          responseGenerator: this.runLiveFlow(invocationContext),
          invocationContext,
          llmRequest,
          modelResponseEvent,
          liveRequestQueue,
        });
      } finally {
        liveRequestQueue.close();
      }
    } else {
      const llm = await this.resolveLlm(invocationContext);
      if (invocationContext.abortSignal?.aborted) {
        return;
      }
      await invocationContext.pluginManager.runBeforeModelCall({
        invocationContext,
        agent: this,
        llmRequest,
      });
      if (invocationContext.abortSignal?.aborted) {
        return;
      }
      const responsesGenerator = recordInference(
        {invocationContext, llmRequest, modelResponseEvent},
        () =>
          closeableStream(
            llm.generateContentAsync(
              llmRequest,
              /* stream= */ invocationContext.runConfig?.streamingMode ===
                StreamingMode.SSE,
              invocationContext.abortSignal,
            ),
          ),
      );

      yield* this.consumeModelStream({
        responseGenerator: responsesGenerator,
        invocationContext,
        llmRequest,
        modelResponseEvent,
      });
    }
  }

  private async handleBeforeModelCallback(
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
    modelResponseEvent: Event,
  ): Promise<LlmResponse | undefined> {
    // TODO - b/425992518: Clean up eventActions from Context here as
    // modelResponseEvent.actions is always empty.
    const callbackContext = new Context({
      invocationContext,
      eventActions: modelResponseEvent.actions,
    });

    // Plugin callbacks before canonical callbacks
    const beforeModelCallbackResponse =
      await invocationContext.pluginManager.runBeforeModelCallback({
        callbackContext,
        llmRequest,
      });
    if (invocationContext.abortSignal?.aborted) {
      return;
    }

    if (beforeModelCallbackResponse) {
      return beforeModelCallbackResponse;
    }

    // If no override was returned from the plugins, run the canonical callbacks
    for (const callback of this.canonicalBeforeModelCallbacks) {
      const callbackResponse = await callback({
        context: callbackContext,
        request: llmRequest,
      });

      if (invocationContext.abortSignal?.aborted) {
        return;
      }

      if (callbackResponse) {
        return callbackResponse;
      }
    }
    return undefined;
  }

  private async maybeAddGroundingMetadata({
    invocationContext,
    llmResponse,
    llmRequest,
    response,
  }: {
    invocationContext: InvocationContext;
    llmResponse: LlmResponse;
    llmRequest: LlmRequest;
    response?: LlmResponse;
  }): Promise<LlmResponse | undefined> {
    const groundingMetadata = readTempGroundingMetadata(
      invocationContext.session?.state,
    );
    if (!groundingMetadata) {
      return response;
    }

    let hasPropagatingTool = Object.values(llmRequest.toolsDict).some(
      propagatesGroundingMetadata,
    );
    if (!hasPropagatingTool) {
      let tools = invocationContext.canonicalToolsCache;
      if (tools === undefined) {
        tools = await this.canonicalTools(
          new ReadonlyContext(invocationContext),
        );
        if (invocationContext.abortSignal?.aborted) {
          return undefined;
        }
        invocationContext.canonicalToolsCache = tools;
      }
      hasPropagatingTool = tools.some(propagatesGroundingMetadata);
    }

    if (!hasPropagatingTool) {
      return response;
    }

    return {
      ...(response ?? llmResponse),
      groundingMetadata,
    };
  }

  private async handleAfterModelCallback({
    invocationContext,
    llmResponse,
    modelResponseEvent,
    llmRequest,
  }: {
    invocationContext: InvocationContext;
    llmResponse: LlmResponse;
    modelResponseEvent: Event;
    llmRequest: LlmRequest;
  }): Promise<LlmResponse | undefined> {
    const callbackContext = new Context({
      invocationContext,
      eventActions: modelResponseEvent.actions,
    });

    // Plugin callbacks before canonical callbacks
    const afterModelCallbackResponse =
      await invocationContext.pluginManager.runAfterModelCallback({
        callbackContext,
        llmResponse,
      });
    if (invocationContext.abortSignal?.aborted) {
      return undefined;
    }

    if (afterModelCallbackResponse) {
      const responseWithGrounding = await this.maybeAddGroundingMetadata({
        invocationContext,
        llmResponse,
        llmRequest,
        response: afterModelCallbackResponse,
      });
      if (invocationContext.abortSignal?.aborted) {
        return undefined;
      }
      return inheritUnsetModelFields(
        llmResponse,
        responseWithGrounding ?? afterModelCallbackResponse,
      );
    }

    // If no override was returned from the plugins, run the canonical callbacks
    for (const callback of this.canonicalAfterModelCallbacks) {
      let callbackResponse: LlmResponse | undefined;
      try {
        callbackResponse = await callback({
          context: callbackContext,
          response: llmResponse,
        });
      } catch (callbackError: unknown) {
        if (
          callbackError &&
          (typeof callbackError === 'object' ||
            typeof callbackError === 'function')
        ) {
          canonicalAfterModelCallbackErrors.add(callbackError);
        }
        throw callbackError;
      }

      if (invocationContext.abortSignal?.aborted) {
        return undefined;
      }

      if (callbackResponse) {
        const responseWithGrounding = await this.maybeAddGroundingMetadata({
          invocationContext,
          llmResponse,
          llmRequest,
          response: callbackResponse,
        });
        if (invocationContext.abortSignal?.aborted) {
          return undefined;
        }
        return inheritUnsetModelFields(
          llmResponse,
          responseWithGrounding ?? callbackResponse,
        );
      }
    }

    return this.maybeAddGroundingMetadata({
      invocationContext,
      llmResponse,
      llmRequest,
    });
  }

  private async handleOnModelErrorCallback({
    invocationContext,
    llmRequest,
    modelResponseEvent,
    error,
  }: {
    invocationContext: InvocationContext;
    llmRequest: LlmRequest;
    modelResponseEvent: Event;
    error: Error;
  }): Promise<LlmResponse | undefined> {
    const callbackContext = new Context({
      invocationContext,
      eventActions: modelResponseEvent.actions,
    });

    // Plugin callbacks before canonical callbacks.
    const pluginResponse =
      await invocationContext.pluginManager.runOnModelErrorCallback({
        callbackContext,
        llmRequest,
        error,
      });
    if (invocationContext.abortSignal?.aborted) {
      return undefined;
    }

    if (pluginResponse) {
      return pluginResponse;
    }

    for (const callback of this.canonicalOnModelErrorCallbacks) {
      const callbackResponse = await callback({
        context: callbackContext,
        request: llmRequest,
        error,
      });

      if (invocationContext.abortSignal?.aborted) {
        return undefined;
      }

      if (callbackResponse) {
        return callbackResponse;
      }
    }

    return undefined;
  }

  private async *streamModelResponses<T extends LlmResponse>(
    responseGenerator: AsyncGenerator<T, void, void>,
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
    modelResponseEvent: Event,
  ): AsyncGenerator<
    | {kind: 'response'; response: T | LlmResponse}
    | {kind: 'error'; response: LlmResponse},
    void,
    void
  > {
    try {
      for await (const response of new Aclosing(responseGenerator)) {
        if (invocationContext.abortSignal?.aborted) {
          return;
        }

        yield {kind: 'response', response};
      }
    } catch (modelError: unknown) {
      if (isInvocationCancellation(modelError, invocationContext.abortSignal)) {
        throw modelError;
      }
      if (invocationContext.abortSignal?.aborted) {
        return;
      }
      if (modelError instanceof Error) {
        let recoveredResponse: LlmResponse | undefined;
        try {
          recoveredResponse = await this.handleOnModelErrorCallback({
            invocationContext,
            llmRequest,
            modelResponseEvent,
            error: modelError,
          });
        } catch (callbackError: unknown) {
          if (
            isInvocationCancellation(
              callbackError,
              invocationContext.abortSignal,
            )
          ) {
            throw callbackError;
          }
          if (invocationContext.abortSignal?.aborted) {
            return;
          }
          stepErrorState.set(modelResponseEvent, {
            kind: 'callbackError',
            value: callbackError,
          });
          throw callbackError;
        }
        if (invocationContext.abortSignal?.aborted) {
          return;
        }
        if (recoveredResponse) {
          yield {kind: 'response', response: recoveredResponse};
        } else {
          yield {
            kind: 'error',
            response: parseErrorResponseFields(modelError),
          };
        }
      } else {
        logger.error('Unknown error during response generation', modelError);
        stepErrorState.set(modelResponseEvent, {
          kind: 'loggedUnknownError',
          value: modelError,
        });
        throw modelError;
      }
    }
  }

  private async *consumeModelStream({
    responseGenerator,
    invocationContext,
    llmRequest,
    modelResponseEvent,
    liveRequestQueue,
  }: {
    responseGenerator: AsyncGenerator<LlmResponse, void, void>;
    invocationContext: InvocationContext;
    llmRequest: LlmRequest;
    modelResponseEvent: Event;
    liveRequestQueue?: LiveRequestQueue;
  }): AsyncGenerator<LlmResponse, void, void> {
    for await (const outcome of new Aclosing(
      this.streamModelResponses(
        responseGenerator,
        invocationContext,
        llmRequest,
        modelResponseEvent,
      ),
    )) {
      if (invocationContext.abortSignal?.aborted) {
        return;
      }

      if (outcome.kind === 'error') {
        stepErrorState.set(modelResponseEvent, {
          kind: 'unrecoveredError',
          response: outcome.response,
        });
        yield outcome.response;
        return;
      }

      const llmResponse = outcome.response;
      let alteredLlmResponse: LlmResponse | undefined;
      try {
        alteredLlmResponse = await this.handleAfterModelCallback({
          invocationContext,
          llmResponse,
          modelResponseEvent,
          llmRequest,
        });
      } catch (afterModelError: unknown) {
        if (
          !afterModelError ||
          (typeof afterModelError !== 'object' &&
            typeof afterModelError !== 'function') ||
          !canonicalAfterModelCallbackErrors.has(afterModelError)
        ) {
          throw afterModelError;
        }
        if (
          isInvocationCancellation(
            afterModelError,
            invocationContext.abortSignal,
          )
        ) {
          throw afterModelError;
        }
        if (invocationContext.abortSignal?.aborted) {
          return;
        }
        if (!(afterModelError instanceof Error)) {
          logger.error(
            'Unknown error during response generation',
            afterModelError,
          );
          stepErrorState.set(modelResponseEvent, {
            kind: 'loggedUnknownError',
            value: afterModelError,
          });
          throw afterModelError;
        }
        let recoveredResponse: LlmResponse | undefined;
        try {
          recoveredResponse = await this.handleOnModelErrorCallback({
            invocationContext,
            llmRequest,
            modelResponseEvent,
            error: afterModelError,
          });
        } catch (callbackError: unknown) {
          if (
            isInvocationCancellation(
              callbackError,
              invocationContext.abortSignal,
            )
          ) {
            throw callbackError;
          }
          if (invocationContext.abortSignal?.aborted) {
            return;
          }
          stepErrorState.set(modelResponseEvent, {
            kind: 'callbackError',
            value: callbackError,
          });
          throw callbackError;
        }
        if (invocationContext.abortSignal?.aborted) {
          return;
        }
        if (!recoveredResponse) {
          const errorResponse = parseErrorResponseFields(afterModelError);
          stepErrorState.set(modelResponseEvent, {
            kind: 'unrecoveredError',
            response: errorResponse,
          });
          yield errorResponse;
          return;
        }
        alteredLlmResponse = recoveredResponse;
      }

      if (invocationContext.abortSignal?.aborted) {
        return;
      }

      if (liveRequestQueue) {
        const effectiveResponse =
          alteredLlmResponse && isEvent(llmResponse)
            ? createEvent({...llmResponse, ...alteredLlmResponse})
            : (alteredLlmResponse ?? llmResponse);
        // Only yield partial responses in SSE streaming mode.
        if (
          invocationContext.runConfig?.streamingMode === StreamingMode.SSE ||
          !effectiveResponse.partial
        ) {
          yield effectiveResponse;
        }
        if (effectiveResponse.turnComplete) {
          liveRequestQueue.close();
        }
      } else {
        yield alteredLlmResponse ?? llmResponse;
      }
    }
  }

  /**
   * @deprecated `LlmAgent` now handles model errors directly inside
   * {@link callLlmAsync} and step errors inside `runOneStepAsync`, so overrides
   * of `runAndHandleError` are no longer invoked by `LlmAgent`. Because
   * {@link callLlmAsync} catches unrecovered model errors internally and yields
   * `{errorCode, errorMessage}` responses instead of throwing, subclasses
   * wrapping `super.callLlmAsync` should configure
   * {@link LlmAgentConfig.onModelErrorCallback} or inspect `response.errorCode`
   * instead of relying on `runAndHandleError` or `try`/`catch`.
   */
  protected async *runAndHandleError<T extends LlmResponse | Event>(
    responseGenerator: AsyncGenerator<T, void, void>,
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
    modelResponseEvent: Event,
  ): AsyncGenerator<T, void, void> {
    for await (const outcome of new Aclosing(
      this.streamModelResponses(
        responseGenerator,
        invocationContext,
        llmRequest,
        modelResponseEvent,
      ),
    )) {
      if (outcome.kind === 'response') {
        yield outcome.response as T;
      } else if (modelResponseEvent.actions) {
        yield createEvent({
          invocationId: invocationContext.invocationId,
          author: this.name,
          branch: invocationContext.branch,
          ...outcome.response,
        }) as T;
      } else {
        yield outcome.response as T;
      }
    }
  }

  // --------------------------------------------------------------------------
  // #END LlmFlow Logic
  // --------------------------------------------------------------------------

  // TODO - b/425992518: LlmAgent features not implemented yet.
  // - codeExecutor
  // - configuring agents from a YAML file
}

type PropagatedStepErrorState =
  | {kind: 'callbackError'; value: unknown}
  | {kind: 'loggedUnknownError'; value: unknown};

type StepErrorState =
  {kind: 'unrecoveredError'; response: LlmResponse} | PropagatedStepErrorState;

interface TransferErrorSink {
  readonly invocationId: string;
  readonly nodeToolDepth: number;
  readonly branch?: string;
  readonly propagated: PropagatedStepErrorState[];
}

const stepErrorState = new WeakMap<Event, StepErrorState>();
// Only the agent's own afterModelCallback counts as a model-callback error
// for onModelErrorCallback. Plugin afterModelCallback throws (for example
// reflect-and-retry exceeding its limit) remain step errors.
const canonicalAfterModelCallbackErrors = new WeakSet<object>();
const activeTransferSinks = new WeakMap<Session, Set<TransferErrorSink>>();

function propagateErrorToTransferSink(
  invocationContext: InvocationContext,
  state: PropagatedStepErrorState,
): void {
  for (const sink of activeTransferSinks.get(invocationContext.session) ?? []) {
    if (
      sink.invocationId === invocationContext.invocationId &&
      sink.nodeToolDepth === invocationContext.nodeToolDepth &&
      isSegmentPrefix(invocationContext.branch ?? '', sink.branch ?? '')
    ) {
      sink.propagated.push(state);
    }
  }
}

function parseErrorResponseFields(error: Error): {
  errorCode: string;
  errorMessage: string;
} {
  let errorCode = 'UNKNOWN_ERROR';
  let errorMessage = error.message;

  try {
    const errorResponse = JSON.parse(error.message) as {
      error?: {code?: number | string; message?: string};
    };
    if (errorResponse?.error) {
      errorCode = errorResponse.error.code
        ? `${errorResponse.error.code}`
        : 'UNKNOWN_ERROR';
      errorMessage = errorResponse.error.message || errorMessage;
    }
  } catch {
    // Ignore JSON parse error, use original message.
  }

  return {errorCode, errorMessage};
}

function collectAvailableAgentNames(agent: BaseAgent): string[] {
  return [agent.name, ...agent.subAgents.flatMap(collectAvailableAgentNames)];
}
