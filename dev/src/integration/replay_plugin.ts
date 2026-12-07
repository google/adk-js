/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BasePlugin,
  BaseTool,
  Context,
  InvocationContext,
  isAgentTool,
  LlmRequest,
  LlmResponse,
  logger,
} from '@google/adk';
import {Content} from '@google/genai';
import {isDeepStrictEqual} from 'node:util';
import {
  formatErrorDetail,
  isFileNotFoundError,
  isPlainObject,
  normalizeLlmRequestForComparison,
  normalizeToolArgsForComparison,
  parseRecordingSessionConfig,
  readRecordingsFile,
  resolveRecordingsFilePath,
  setOwnProperty,
  snapshotLlmResponse,
} from './recordings_yaml.js';
import type {LlmRecording, Recording, Recordings} from './test_types.js';

const REPLAY_CONFIG_KEY = '_adk_replay_config';
const DEFAULT_REPLAY_PLUGIN_NAME = 'adk_replay';

const REPLAY_PLUGIN_SIGNATURE_SYMBOL = Symbol.for('google.adk.replayPlugin');
const REPLAY_VERIFICATION_ERROR_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.replayVerificationError',
);
const REPLAY_CONFIG_ERROR_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.replayConfigError',
);

const TRAILING_METADATA_FIELDS = [
  'usageMetadata',
  'cacheMetadata',
  'groundingMetadata',
  'citationMetadata',
  'avgLogprobs',
  'logprobsResult',
  'finishReason',
] as const satisfies readonly (keyof LlmResponse)[];

/**
 * Error thrown when a replayed LLM request or tool call does not match the recorded interaction.
 */
export class ReplayVerificationError extends Error {
  readonly [REPLAY_VERIFICATION_ERROR_SIGNATURE_SYMBOL] = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ReplayVerificationError';
    Object.setPrototypeOf(this, ReplayVerificationError.prototype);
  }
}

/**
 * Type guard checking whether `obj` is a {@link ReplayVerificationError}.
 */
export function isReplayVerificationError(
  obj: unknown,
): obj is ReplayVerificationError {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    ((REPLAY_VERIFICATION_ERROR_SIGNATURE_SYMBOL in obj &&
      obj[REPLAY_VERIFICATION_ERROR_SIGNATURE_SYMBOL] === true) ||
      (obj instanceof Error && obj.name === 'ReplayVerificationError'))
  );
}

/**
 * Error thrown when replay configuration or recorded fixture files are invalid or missing.
 */
export class ReplayConfigError extends Error {
  readonly [REPLAY_CONFIG_ERROR_SIGNATURE_SYMBOL] = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ReplayConfigError';
    Object.setPrototypeOf(this, ReplayConfigError.prototype);
  }
}

/**
 * Type guard checking whether `obj` is a {@link ReplayConfigError}.
 */
export function isReplayConfigError(obj: unknown): obj is ReplayConfigError {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    ((REPLAY_CONFIG_ERROR_SIGNATURE_SYMBOL in obj &&
      obj[REPLAY_CONFIG_ERROR_SIGNATURE_SYMBOL] === true) ||
      (obj instanceof Error && obj.name === 'ReplayConfigError'))
  );
}

/**
 * Configuration options for {@link ReplayPlugin}.
 */
export interface ReplayPluginOptions {
  /** Optional plugin name. Defaults to `'adk_replay'`. */
  readonly name?: string;
}

/**
 * Type guard checking whether `obj` is a {@link ReplayPlugin} instance.
 */
export function isReplayPlugin(obj: unknown): obj is ReplayPlugin {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    REPLAY_PLUGIN_SIGNATURE_SYMBOL in obj &&
    obj[REPLAY_PLUGIN_SIGNATURE_SYMBOL] === true
  );
}

interface InvocationReplayState {
  readonly dir: string;
  readonly userMessageIndex: number;
  readonly recordings: Recordings;
  readonly agentLlmReplayIndices: Map<string, number>;
  readonly agentToolReplayIndices: Map<string, number>;
}

interface LegacyReplayState {
  readonly recordings: Recording[];
  readonly context: {userMessageIndex: number};
  readonly consumed: WeakSet<Recording>;
}

function hasContentParts(response: LlmResponse): boolean {
  return Boolean(response.content?.parts && response.content.parts.length > 0);
}

function isSubstantiveLlmResponse(
  response: LlmResponse,
  hasEarlierContent: boolean,
): boolean {
  if (
    hasContentParts(response) ||
    response.interrupted ||
    response.liveSessionResumptionUpdate ||
    response.goAway ||
    response.inputTranscription ||
    response.outputTranscription
  ) {
    return true;
  }
  // In non-progressive SSE, GeminiStreamingResponseAggregator.close() emits a
  // content-less trailing aggregate carrying errorCode/errorMessage whenever
  // finishReason !== STOP; treat that trailing chunk as metadata when an
  // earlier non-partial chunk already delivered content.
  if (!hasEarlierContent) {
    return Boolean(response.errorCode || response.errorMessage);
  }
  return false;
}

function copyUnsetMetadataField<
  K extends (typeof TRAILING_METADATA_FIELDS)[number],
>(target: LlmResponse, source: LlmResponse, field: K): void {
  if (target[field] === undefined && source[field] !== undefined) {
    target[field] = source[field];
  }
}

function mergeTrailingMetadata(
  base: LlmResponse,
  trailingChunks: readonly LlmResponse[],
): LlmResponse {
  const merged = snapshotLlmResponse(base);
  for (const chunk of trailingChunks) {
    const clonedChunk = snapshotLlmResponse(chunk);
    for (const field of TRAILING_METADATA_FIELDS) {
      copyUnsetMetadataField(merged, clonedChunk, field);
    }
  }
  return merged;
}

function selectReplayLlmResponse(
  llmRecording: LlmRecording,
  agentName: string,
): LlmResponse {
  if (llmRecording.llmResponses !== undefined) {
    if (llmRecording.llmResponses.length === 0) {
      throw new ReplayConfigError(
        `LLM recording for agent '${agentName}' has empty llmResponses.`,
      );
    }
    const nonPartial = llmRecording.llmResponses.filter((r) => !r.partial);
    if (nonPartial.length === 0) {
      throw new ReplayConfigError(
        `LLM recording for agent '${agentName}' has no non-partial llmResponses.`,
      );
    }
    const substantive: LlmResponse[] = [];
    let hasEarlierContent = false;
    for (const response of nonPartial) {
      if (isSubstantiveLlmResponse(response, hasEarlierContent)) {
        substantive.push(response);
      }
      if (hasContentParts(response)) {
        hasEarlierContent = true;
      }
    }
    if (substantive.length > 1) {
      throw new ReplayConfigError(
        `LLM recording for agent '${agentName}' contains ${substantive.length} substantive non-partial responses; multi-response SSE turns require model-level streaming replay.`,
      );
    }
    if (substantive.length === 1) {
      const selected = substantive[0];
      const selectedIndex = nonPartial.indexOf(selected);
      return mergeTrailingMetadata(
        selected,
        nonPartial.slice(selectedIndex + 1),
      );
    }
    return mergeTrailingMetadata(nonPartial[0], nonPartial.slice(1));
  }

  if (llmRecording.llmResponse !== undefined) {
    return snapshotLlmResponse(llmRecording.llmResponse);
  }

  throw new ReplayConfigError(
    `LLM recording for agent '${agentName}' has no llmResponses.`,
  );
}

function cloneToolResponse(response: unknown): Record<string, unknown> {
  if (response === undefined) {
    return {};
  }
  const mapped =
    response instanceof Map ? Object.fromEntries(response) : response;
  return normalizeToolArgsForComparison(mapped);
}

function recordedResponseHasError(response: unknown): boolean {
  if (response instanceof Map) {
    return response.has('error');
  }
  return isPlainObject(response) && Object.hasOwn(response, 'error');
}

function isAbortOrCancellation(error: unknown, signal?: AbortSignal): boolean {
  if (!signal?.aborted) {
    return false;
  }
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 32 && !seen.has(current); depth++) {
    if (Object.is(current, signal.reason)) {
      return true;
    }
    seen.add(current);
    if (typeof current !== 'object' || current === null) {
      return false;
    }
    try {
      const name = Reflect.get(current, 'name');
      if (name === 'AbortError' || name === 'InvocationAbortedError') {
        return true;
      }
      if (!('cause' in current)) {
        return false;
      }
      current = Reflect.get(current, 'cause');
    } catch {
      return false;
    }
  }
  return false;
}

function resolveReplayPluginName(
  optionsOrRecordings?: ReplayPluginOptions | Recording[],
  context?: {userMessageIndex: number},
): string {
  if (Array.isArray(optionsOrRecordings)) {
    if (!context || typeof context.userMessageIndex !== 'number') {
      throw new TypeError(
        'Legacy ReplayPlugin constructor requires a context with userMessageIndex.',
      );
    }
    return 'replay-plugin';
  }
  if (optionsOrRecordings === undefined) {
    return DEFAULT_REPLAY_PLUGIN_NAME;
  }
  if (!isPlainObject(optionsOrRecordings)) {
    throw new TypeError('ReplayPluginOptions must be a plain object.');
  }
  const name = optionsOrRecordings['name'];
  if (name === undefined) {
    return DEFAULT_REPLAY_PLUGIN_NAME;
  }
  if (typeof name !== 'string') {
    throw new TypeError('ReplayPluginOptions.name must be a string.');
  }
  return name;
}

/**
 * Plugin for replaying recorded LLM and tool interactions during conformance runs.
 *
 * When constructed with `new ReplayPlugin(options?)`, replay activates per
 * invocation whenever session state carries `_adk_replay_config` with a
 * non-empty `dir` string and non-negative integer `user_message_index` (or
 * `userMessageIndex`). Optional `streaming_mode` / `streamingMode` selects
 * `generated-recordings.yaml` (`'none'` or omitted) or
 * `generated-recordings-sse.yaml` (`'sse'`).
 *
 * Trust boundary: `_adk_replay_config` is read from caller-writable session
 * state (it is not blocked by `isCallerAllowedStateKey` or
 * `assertCallerAllowedStateKeys`), and `_adk_replay_config.dir` selects the
 * filesystem directory read for recordings YAML files. Register `ReplayPlugin`
 * only in local or CI conformance test runners, never on shared or untrusted
 * multi-tenant servers.
 */
export class ReplayPlugin extends BasePlugin {
  readonly [REPLAY_PLUGIN_SIGNATURE_SYMBOL] = true;

  private readonly invocationStates?: Map<string, InvocationReplayState>;
  private readonly legacyState?: LegacyReplayState;

  /** Creates a config-driven replay plugin activated by `_adk_replay_config` in session state. */
  constructor(options?: ReplayPluginOptions);
  /**
   * Creates a legacy positional replay plugin over an in-memory recording list.
   *
   * @deprecated Use `new ReplayPlugin(options?)` with `_adk_replay_config` in
   *     session state instead.
   */
  constructor(recordings: Recording[], context: {userMessageIndex: number});
  constructor(
    optionsOrRecordings?: ReplayPluginOptions | Recording[],
    context?: {userMessageIndex: number},
  ) {
    super(resolveReplayPluginName(optionsOrRecordings, context));
    if (Array.isArray(optionsOrRecordings)) {
      if (!context || typeof context.userMessageIndex !== 'number') {
        throw new TypeError(
          'Legacy ReplayPlugin constructor requires a context with userMessageIndex.',
        );
      }
      this.legacyState = {
        recordings: optionsOrRecordings,
        context,
        consumed: new WeakSet<Recording>(),
      };
      return;
    }
    this.invocationStates = new Map<string, InvocationReplayState>();
  }

  /** Loads and validates recorded interactions when `_adk_replay_config` is active. */
  override async beforeRunCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
  }): Promise<Content | undefined> {
    if (!this.invocationStates) {
      return undefined;
    }

    const ctx = new Context({invocationContext});
    const rawConfig = ctx.state.get(REPLAY_CONFIG_KEY);
    let config;
    try {
      config = parseRecordingSessionConfig(rawConfig);
    } catch (error: unknown) {
      throw new ReplayConfigError(formatErrorDetail(error), {cause: error});
    }
    if (!config) {
      return undefined;
    }

    let filePath: string;
    try {
      filePath = resolveRecordingsFilePath(config.dir, config.streamingMode);
    } catch (error: unknown) {
      throw new ReplayConfigError(formatErrorDetail(error), {cause: error});
    }

    let recordings: Recordings;
    try {
      recordings = await readRecordingsFile(filePath);
    } catch (error: unknown) {
      if (isFileNotFoundError(error)) {
        throw new ReplayConfigError(`Recordings file not found: ${filePath}`, {
          cause: error,
        });
      }
      throw new ReplayConfigError(
        `Failed to load recordings from ${filePath}: ${formatErrorDetail(error)}`,
        {cause: error},
      );
    }

    if (isPlainObject(rawConfig)) {
      if (Object.isExtensible(rawConfig)) {
        setOwnProperty(rawConfig, '_adk_replay_recordings', recordings);
      } else {
        ctx.state.set(REPLAY_CONFIG_KEY, {
          ...rawConfig,
          _adk_replay_recordings: recordings,
        });
      }
    }

    this.invocationStates.set(invocationContext.invocationId, {
      dir: config.dir,
      userMessageIndex: config.userMessageIndex,
      recordings,
      agentLlmReplayIndices: new Map(),
      agentToolReplayIndices: new Map(),
    });
    logger.debug(
      `Loaded replay state for invocation ${invocationContext.invocationId}: dir=${config.dir}, userMessageIndex=${config.userMessageIndex}, recordings=${recordings.recordings.length}`,
    );
    return undefined;
  }

  /** Verifies the outgoing `LlmRequest` and returns the recorded `LlmResponse`. */
  override async beforeModelCallback({
    callbackContext,
    llmRequest,
  }: {
    callbackContext: Context;
    llmRequest: LlmRequest;
  }): Promise<LlmResponse | undefined> {
    const agentName = callbackContext.agentName;
    const legacyState = this.legacyState;
    if (legacyState) {
      const rec = legacyState.recordings.find(
        (r) =>
          r.userMessageIndex === legacyState.context.userMessageIndex &&
          r.agentName === agentName &&
          (Boolean(r.llmRecording?.llmResponses?.length) ||
            Boolean(r.llmRecording?.llmResponse)) &&
          !legacyState.consumed.has(r),
      );
      if (!rec?.llmRecording) {
        throw new Error(
          `No LLM recording found for agent ${agentName} at turn ${legacyState.context.userMessageIndex}`,
        );
      }
      legacyState.consumed.add(rec);
      return selectReplayLlmResponse(rec.llmRecording, agentName);
    }

    if (!this.invocationStates) {
      return undefined;
    }

    let config;
    try {
      config = parseRecordingSessionConfig(
        callbackContext.state.get(REPLAY_CONFIG_KEY),
      );
    } catch (error: unknown) {
      throw new ReplayConfigError(formatErrorDetail(error), {cause: error});
    }
    if (!config) {
      return undefined;
    }

    const state = this.invocationStates.get(callbackContext.invocationId);
    if (!state) {
      throw new ReplayConfigError(
        'Replay state not initialized. Ensure beforeRunCallback created it.',
      );
    }

    const agentLlmRecordings = state.recordings.recordings.flatMap((r) =>
      r.agentName === agentName &&
      r.userMessageIndex === state.userMessageIndex &&
      r.llmRecording
        ? [r.llmRecording]
        : [],
    );
    const currentIndex = state.agentLlmReplayIndices.get(agentName) ?? 0;
    if (currentIndex >= agentLlmRecordings.length) {
      throw new ReplayVerificationError(
        `Runtime sent more LLM requests than expected for agent '${agentName}' at userMessageIndex ${state.userMessageIndex}. Expected ${agentLlmRecordings.length}, but got request at index ${currentIndex}`,
      );
    }

    state.agentLlmReplayIndices.set(agentName, currentIndex + 1);
    const llmRecording = agentLlmRecordings[currentIndex];
    if (!llmRecording.llmRequest) {
      throw new ReplayConfigError(
        `LLM recording for agent '${agentName}' at index ${currentIndex} has no llmRequest.`,
      );
    }

    const normalizedRecorded = normalizeLlmRequestForComparison(
      llmRecording.llmRequest,
    );
    const normalizedCurrent = normalizeLlmRequestForComparison(llmRequest);
    if (!isDeepStrictEqual(normalizedRecorded, normalizedCurrent)) {
      throw new ReplayVerificationError(
        `LLM request mismatch in turn ${state.userMessageIndex} for agent '${agentName}' (index ${currentIndex}):\nrecorded: ${JSON.stringify(normalizedRecorded)}\ncurrent: ${JSON.stringify(normalizedCurrent)}`,
      );
    }

    logger.debug(
      `Verified and replaying LLM response for agent ${agentName} (index ${currentIndex})`,
    );
    return selectReplayLlmResponse(llmRecording, agentName);
  }

  /** Verifies the tool call, invokes non-`AgentTool` tools for side effects, and returns a cloned recorded response. */
  override async beforeToolCallback(params: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
  }): Promise<Record<string, unknown> | undefined> {
    const legacyState = this.legacyState;
    if (legacyState) {
      return this.handleLegacyBeforeTool(legacyState, params);
    }

    if (!this.invocationStates) {
      return undefined;
    }

    let config;
    try {
      config = parseRecordingSessionConfig(
        params.toolContext.state.get(REPLAY_CONFIG_KEY),
      );
    } catch (error: unknown) {
      throw new ReplayConfigError(formatErrorDetail(error), {cause: error});
    }
    if (!config) {
      return undefined;
    }

    const state = this.invocationStates.get(params.toolContext.invocationId);
    if (!state) {
      throw new ReplayConfigError(
        'Replay state not initialized. Ensure beforeRunCallback created it.',
      );
    }

    const agentName = params.toolContext.agentName;
    const agentToolRecordings = state.recordings.recordings.flatMap((r) =>
      r.agentName === agentName &&
      r.userMessageIndex === state.userMessageIndex &&
      r.toolRecording
        ? [r.toolRecording]
        : [],
    );
    const currentIndex = state.agentToolReplayIndices.get(agentName) ?? 0;
    if (currentIndex >= agentToolRecordings.length) {
      throw new ReplayVerificationError(
        `Runtime sent more tool requests than expected for agent '${agentName}' at userMessageIndex ${state.userMessageIndex}. Expected ${agentToolRecordings.length}, but got request at index ${currentIndex}`,
      );
    }

    state.agentToolReplayIndices.set(agentName, currentIndex + 1);
    const toolRecording = agentToolRecordings[currentIndex];
    if (!toolRecording.toolCall) {
      throw new ReplayConfigError(
        `Tool recording for agent '${agentName}' has no toolCall.`,
      );
    }

    if (toolRecording.toolCall.name !== params.tool.name) {
      throw new ReplayVerificationError(
        `Tool name mismatch for agent '${agentName}' at index ${currentIndex}:\nrecorded: '${toolRecording.toolCall.name ?? ''}'\ncurrent: '${params.tool.name}'`,
      );
    }

    const recordedArgs = normalizeToolArgsForComparison(
      toolRecording.toolCall.args,
    );
    const currentArgs = normalizeToolArgsForComparison(params.toolArgs);
    if (!isDeepStrictEqual(recordedArgs, currentArgs)) {
      throw new ReplayVerificationError(
        `Tool args mismatch for agent '${agentName}' at index ${currentIndex}:\nrecorded: ${JSON.stringify(recordedArgs)}\ncurrent: ${JSON.stringify(currentArgs)}`,
      );
    }

    if (!isAgentTool(params.tool)) {
      try {
        await params.tool.runAsync({
          args: params.toolArgs,
          toolContext: params.toolContext,
        });
      } catch (error: unknown) {
        if (
          isAbortOrCancellation(error, params.toolContext.abortSignal) ||
          !recordedResponseHasError(toolRecording.toolResponse?.response)
        ) {
          throw error;
        }
      }
    }

    if (!toolRecording.toolResponse) {
      throw new ReplayConfigError(
        `Tool recording for agent '${agentName}' has no toolResponse.`,
      );
    }

    logger.debug(
      `Verified and replaying tool response for agent ${agentName}: tool=${params.tool.name}`,
    );
    return cloneToolResponse(toolRecording.toolResponse.response);
  }

  /** Discards per-invocation replay state when the run completes. */
  override async afterRunCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
  }): Promise<void> {
    if (!this.invocationStates) {
      return;
    }
    this.invocationStates.delete(invocationContext.invocationId);
    logger.debug(
      `Cleaned up replay state for invocation ${invocationContext.invocationId}`,
    );
  }

  /** Discards per-invocation replay state when the run fails. */
  override async onRunErrorCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
    error: Error;
  }): Promise<void> {
    if (!this.invocationStates) {
      return;
    }
    this.invocationStates.delete(invocationContext.invocationId);
    logger.debug(
      `Cleaned up replay state after error for invocation ${invocationContext.invocationId}`,
    );
  }

  private handleLegacyBeforeTool(
    legacyState: LegacyReplayState,
    params: {
      tool: BaseTool;
      toolArgs: Record<string, unknown>;
      toolContext: Context;
    },
  ): Record<string, unknown> {
    const agentName = params.toolContext.invocationContext.agent?.name ?? '';
    const toolName = params.tool.name;

    const rec = legacyState.recordings.find(
      (r) =>
        r.userMessageIndex === legacyState.context.userMessageIndex &&
        r.agentName === agentName &&
        r.toolRecording?.toolCall?.name === toolName &&
        !legacyState.consumed.has(r),
    );
    if (!rec) {
      throw new Error(
        `No tool recording found for agent ${agentName}, tool ${toolName} at turn ${legacyState.context.userMessageIndex}`,
      );
    }

    legacyState.consumed.add(rec);

    // Returning the recorded response short-circuits the real tool call, so
    // built-in tools whose only observable effect is on EventActions must have
    // that effect replicated here.
    switch (toolName) {
      case 'transfer_to_agent': {
        const args = params.toolArgs;
        params.toolContext.actions.transferToAgent = (args['agent_name'] ??
          args['agentName']) as string;
        break;
      }
      case 'exit_loop':
        params.toolContext.actions.escalate = true;
        params.toolContext.actions.skipSummarization = true;
        break;
    }

    const toolResponse = rec.toolRecording?.toolResponse;
    if (!toolResponse) {
      throw new Error(
        `Tool recording for agent ${agentName}, tool ${toolName} at turn ${legacyState.context.userMessageIndex} has no toolResponse.`,
      );
    }

    return cloneToolResponse(toolResponse.response);
  }
}
