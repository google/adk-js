/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BasePlugin,
  type BaseTool,
  Context,
  type InvocationContext,
  isAgentTool,
  type LlmRequest,
  type LlmResponse,
  logger,
  type State,
} from '@google/adk';
import type {Content} from '@google/genai';
import {isDeepStrictEqual} from 'node:util';
import {
  getErrorMessage,
  isFileNotFoundError,
  isPlainObject,
  normalizeLlmRequestForComparison,
  normalizeToolArgsForComparison,
  parseRecordingSessionConfig,
  readRecordingsFile,
  type RecordingSessionConfig,
  resolveRecordingsFilePath,
  snapshotLlmResponse,
} from './recordings_yaml.js';
import type {
  LlmRecording,
  Recording,
  Recordings,
  ToolRecording,
} from './test_types.js';

const REPLAY_VERIFICATION_ERROR_SYMBOL = Symbol.for(
  'google.adk.replayVerificationError',
);
const REPLAY_CONFIG_ERROR_SYMBOL = Symbol.for('google.adk.replayConfigError');
const REPLAY_PLUGIN_SYMBOL = Symbol.for('google.adk.replayPlugin');
const REPLAY_CONFIG_KEY = '_adk_replay_config';

/** Error raised when a replayed model or tool call fails verification. */
export class ReplayVerificationError extends Error {
  readonly [REPLAY_VERIFICATION_ERROR_SYMBOL] = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ReplayVerificationError';
    Object.setPrototypeOf(this, ReplayVerificationError.prototype);
  }
}

/** Checks whether `obj` is a {@link ReplayVerificationError}. */
export function isReplayVerificationError(
  obj: unknown,
): obj is ReplayVerificationError {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    REPLAY_VERIFICATION_ERROR_SYMBOL in obj &&
    obj[REPLAY_VERIFICATION_ERROR_SYMBOL] === true
  );
}

/** Error raised when replay configuration or recordings files are invalid. */
export class ReplayConfigError extends Error {
  readonly [REPLAY_CONFIG_ERROR_SYMBOL] = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ReplayConfigError';
    Object.setPrototypeOf(this, ReplayConfigError.prototype);
  }
}

/** Checks whether `obj` is a {@link ReplayConfigError}. */
export function isReplayConfigError(obj: unknown): obj is ReplayConfigError {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    REPLAY_CONFIG_ERROR_SYMBOL in obj &&
    obj[REPLAY_CONFIG_ERROR_SYMBOL] === true
  );
}

/** Configuration options for {@link ReplayPlugin}. */
export interface ReplayPluginOptions {
  /** Unique name for this plugin instance. Defaults to `'adk_replay'`. */
  name?: string;
}

/** Checks whether `obj` is a {@link ReplayPlugin} instance. */
export function isReplayPlugin(obj: unknown): obj is ReplayPlugin {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    REPLAY_PLUGIN_SYMBOL in obj &&
    obj[REPLAY_PLUGIN_SYMBOL] === true
  );
}

interface InvocationReplayState {
  testCasePath: string;
  userMessageIndex: number;
  recordings: Recordings;
  agentLlmReplayIndices: Map<string, number>;
  agentToolReplayIndices: Map<string, number>;
}

function parseReplaySessionConfig(
  state: State,
): RecordingSessionConfig | undefined {
  try {
    return parseRecordingSessionConfig(state, REPLAY_CONFIG_KEY);
  } catch (error: unknown) {
    throw new ReplayConfigError(getErrorMessage(error), {cause: error});
  }
}

function isSubstantiveLlmResponse(response: LlmResponse): boolean {
  return (
    (response.content?.parts !== undefined &&
      response.content.parts.length > 0) ||
    Boolean(response.errorCode || response.errorMessage || response.interrupted)
  );
}

function mergeTrailingMetadata(
  target: LlmResponse,
  trailing: LlmResponse,
): void {
  const cloned = snapshotLlmResponse(trailing);
  if (
    target.usageMetadata === undefined &&
    cloned.usageMetadata !== undefined
  ) {
    target.usageMetadata = cloned.usageMetadata;
  }
  if (
    target.cacheMetadata === undefined &&
    cloned.cacheMetadata !== undefined
  ) {
    target.cacheMetadata = cloned.cacheMetadata;
  }
  if (target.avgLogprobs === undefined && cloned.avgLogprobs !== undefined) {
    target.avgLogprobs = cloned.avgLogprobs;
  }
  if (
    target.logprobsResult === undefined &&
    cloned.logprobsResult !== undefined
  ) {
    target.logprobsResult = cloned.logprobsResult;
  }
  if (target.finishReason === undefined && cloned.finishReason !== undefined) {
    target.finishReason = cloned.finishReason;
  }
}

function selectReplayLlmResponse(
  llmRecording: LlmRecording,
  agentName: string,
): LlmResponse {
  const responses = llmRecording.llmResponses;
  if (responses && responses.length > 0) {
    const substantiveNonPartial: LlmResponse[] = [];
    let substantiveIndex = -1;
    for (let i = 0; i < responses.length; i++) {
      const candidate = responses[i];
      if (!candidate.partial && isSubstantiveLlmResponse(candidate)) {
        substantiveNonPartial.push(candidate);
        substantiveIndex = i;
      }
    }

    if (substantiveNonPartial.length > 1) {
      throw new ReplayConfigError(
        `LLM recording for agent '${agentName}' contains ${substantiveNonPartial.length} substantive non-partial responses. Multi-event SSE recordings require model-level streaming replay, which ReplayPlugin.beforeModelCallback cannot represent as a single LlmResponse.`,
      );
    }

    if (substantiveNonPartial.length === 1) {
      const selected = snapshotLlmResponse(substantiveNonPartial[0]);
      for (let i = substantiveIndex + 1; i < responses.length; i++) {
        const trailing = responses[i];
        if (!trailing.partial && !isSubstantiveLlmResponse(trailing)) {
          mergeTrailingMetadata(selected, trailing);
        }
      }
      return selected;
    }

    let fallbackIndex = -1;
    for (let i = responses.length - 1; i >= 0; i--) {
      if (!responses[i].partial) {
        fallbackIndex = i;
        break;
      }
    }
    if (fallbackIndex === -1) {
      fallbackIndex = responses.length - 1;
    }
    const selected = snapshotLlmResponse(responses[fallbackIndex]);
    for (let i = 0; i < responses.length; i++) {
      if (i !== fallbackIndex && !responses[i].partial) {
        mergeTrailingMetadata(selected, responses[i]);
      }
    }
    return selected;
  }

  if (llmRecording.llmResponse) {
    return snapshotLlmResponse(llmRecording.llmResponse);
  }

  throw new ReplayConfigError(
    `LLM recording for agent '${agentName}' has no llmResponses or llmResponse.`,
  );
}

function isAbortOrCancellationError(
  error: unknown,
  signal?: AbortSignal,
): boolean {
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
      const name = 'name' in current ? current.name : undefined;
      if (name === 'AbortError' || name === 'InvocationAbortedError') {
        return true;
      }
      if (!('cause' in current)) {
        return false;
      }
      current = current.cause;
    } catch {
      return false;
    }
  }
  return false;
}

function hasRecordedToolError(toolRecording: ToolRecording): boolean {
  const response = toolRecording.toolResponse?.response;
  if (response instanceof Map) {
    return response.has('error');
  }
  return isPlainObject(response) && Object.hasOwn(response, 'error');
}

/**
 * Plugin for replaying recorded LLM responses and tool outputs in
 * configuration-driven (`_adk_replay_config`) or legacy in-memory mode.
 *
 * In configuration-driven mode, {@link ReplayPlugin.beforeModelCallback}
 * verifies the `LlmRequest` and returns a single `LlmResponse` (the single
 * substantive non-partial entry in `llmResponses` with unset trailing metadata
 * merged, falling back to a single non-partial entry or `llmResponse`),
 * throwing {@link ReplayConfigError} if multiple substantive non-partial
 * `llmResponses` require model-level streaming replay.
 *
 * Security note: `_adk_replay_config` reads filesystem paths (`dir`) from
 * caller-writable session state, so only register this plugin in local or CI
 * conformance test runners—never on untrusted multi-tenant servers.
 */
export class ReplayPlugin extends BasePlugin {
  readonly [REPLAY_PLUGIN_SYMBOL] = true;

  private readonly invocationStates = new Map<string, InvocationReplayState>();
  private readonly legacyRecordings?: Recording[];
  private readonly legacyContext?: {userMessageIndex: number};
  private readonly consumedLegacyRecordings = new WeakSet<Recording>();

  /**
   * Creates a config-driven {@link ReplayPlugin} that activates when session
   * state contains `_adk_replay_config`.
   */
  constructor(options?: ReplayPluginOptions);
  /**
   * Creates a legacy in-memory {@link ReplayPlugin} bound to a static list of
   * recordings and turn index.
   *
   * @deprecated Use `new ReplayPlugin(options?)` with `_adk_replay_config` in
   *     session state instead.
   */
  constructor(recordings: Recording[], context: {userMessageIndex: number});
  constructor(
    optionsOrRecordings?: ReplayPluginOptions | Recording[],
    context?: {userMessageIndex: number},
  ) {
    super(
      Array.isArray(optionsOrRecordings)
        ? 'replay-plugin'
        : (optionsOrRecordings?.name ?? 'adk_replay'),
    );
    if (Array.isArray(optionsOrRecordings)) {
      if (!context) {
        throw new TypeError(
          'Legacy ReplayPlugin constructor requires a context object with userMessageIndex.',
        );
      }
      this.legacyRecordings = optionsOrRecordings;
      this.legacyContext = context;
    }
  }

  override async beforeRunCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
  }): Promise<Content | undefined> {
    if (this.legacyRecordings) {
      return undefined;
    }

    const ctx = new Context({invocationContext});
    const config = parseReplaySessionConfig(ctx.state);
    if (!config) {
      return undefined;
    }

    const recordingsFilePath = resolveRecordingsFilePath(
      config.dir,
      config.rawStreamingMode,
    );

    let recordings: Recordings;
    try {
      recordings = await readRecordingsFile(recordingsFilePath);
    } catch (error: unknown) {
      if (isFileNotFoundError(error)) {
        throw new ReplayConfigError(
          `Recordings file not found: ${recordingsFilePath}`,
          {cause: error},
        );
      }
      throw new ReplayConfigError(
        `Failed to load recordings from ${recordingsFilePath}: ${getErrorMessage(error)}`,
        {cause: error},
      );
    }

    config.rawConfig['_adk_replay_recordings'] = recordings;

    this.invocationStates.set(invocationContext.invocationId, {
      testCasePath: config.dir,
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

  override async beforeModelCallback({
    callbackContext,
    llmRequest,
  }: {
    callbackContext: Context;
    llmRequest: LlmRequest;
  }): Promise<LlmResponse | undefined> {
    if (this.legacyRecordings && this.legacyContext) {
      return this.runLegacyBeforeModelCallback(
        callbackContext,
        this.legacyRecordings,
        this.legacyContext,
      );
    }

    if (!parseReplaySessionConfig(callbackContext.state)) {
      return undefined;
    }

    const state = this.requireInvocationState(callbackContext.invocationId);
    const agentName = callbackContext.agentName;
    const llmRecording = this.verifyAndGetNextLlmRecordingForAgent(
      state,
      agentName,
      llmRequest,
    );

    logger.debug(`Verified and replaying LLM response for agent ${agentName}`);
    return selectReplayLlmResponse(llmRecording, agentName);
  }

  override async beforeToolCallback({
    tool,
    toolArgs,
    toolContext,
  }: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
  }): Promise<Record<string, unknown> | undefined> {
    if (this.legacyRecordings && this.legacyContext) {
      return this.runLegacyBeforeToolCallback(
        tool,
        toolArgs,
        toolContext,
        this.legacyRecordings,
        this.legacyContext,
      );
    }

    if (!parseReplaySessionConfig(toolContext.state)) {
      return undefined;
    }

    const state = this.requireInvocationState(toolContext.invocationId);
    const agentName = toolContext.agentName;
    const toolRecording = this.verifyAndGetNextToolRecordingForAgent(
      state,
      agentName,
      tool.name,
      toolArgs,
    );

    if (!isAgentTool(tool)) {
      const hasRecordedError = hasRecordedToolError(toolRecording);
      try {
        await tool.runAsync({args: toolArgs, toolContext});
      } catch (error: unknown) {
        if (
          isAbortOrCancellationError(error, toolContext.abortSignal) ||
          !hasRecordedError
        ) {
          throw error;
        }
        logger.debug(
          `Expected error from replayed tool ${tool.name} for agent ${agentName}: ${getErrorMessage(error)}`,
        );
      }
    }

    logger.debug(
      `Verified and replaying tool response for agent ${agentName}: tool=${tool.name}`,
    );

    if (!toolRecording.toolResponse) {
      throw new Error(
        `Tool recording for agent '${agentName}' has no toolResponse.`,
      );
    }

    const response = toolRecording.toolResponse.response;
    if (response instanceof Map) {
      return Object.fromEntries(response);
    }
    return response ?? {};
  }

  override async afterRunCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
  }): Promise<void> {
    if (this.legacyRecordings) {
      return;
    }

    const ctx = new Context({invocationContext});
    let config: RecordingSessionConfig | undefined;
    try {
      config = parseReplaySessionConfig(ctx.state);
    } catch (error: unknown) {
      this.invocationStates.delete(invocationContext.invocationId);
      throw error;
    }
    if (!config) {
      this.invocationStates.delete(invocationContext.invocationId);
      return;
    }

    this.invocationStates.delete(invocationContext.invocationId);
    logger.debug(
      `Cleaned up replay state for invocation ${invocationContext.invocationId}`,
    );
  }

  override async onRunErrorCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
    error: Error;
  }): Promise<void> {
    if (this.legacyRecordings) {
      return;
    }

    this.invocationStates.delete(invocationContext.invocationId);
  }

  private requireInvocationState(invocationId: string): InvocationReplayState {
    const state = this.invocationStates.get(invocationId);
    if (!state) {
      throw new ReplayConfigError(
        'Replay state not initialized. Ensure beforeRunCallback created it.',
      );
    }
    return state;
  }

  private verifyAndGetNextLlmRecordingForAgent(
    state: InvocationReplayState,
    agentName: string,
    llmRequest: LlmRequest,
  ): LlmRecording {
    const currentIndex = state.agentLlmReplayIndices.get(agentName) ?? 0;
    const agentLlmRecordings = state.recordings.recordings
      .filter(
        (recording) =>
          recording.agentName === agentName &&
          recording.userMessageIndex === state.userMessageIndex &&
          recording.llmRecording !== undefined,
      )
      .map((recording) => recording.llmRecording)
      .filter(
        (recording): recording is LlmRecording => recording !== undefined,
      );

    if (currentIndex >= agentLlmRecordings.length) {
      throw new ReplayVerificationError(
        `Runtime sent more LLM requests than expected for agent '${agentName}' at userMessageIndex ${state.userMessageIndex}. Expected ${agentLlmRecordings.length}, but got request at index ${currentIndex}`,
      );
    }

    const expectedRecording = agentLlmRecordings[currentIndex];
    state.agentLlmReplayIndices.set(agentName, currentIndex + 1);

    if (!expectedRecording.llmRequest) {
      throw new Error(
        `LLM recording for agent '${agentName}' has no llmRequest.`,
      );
    }

    const recordedSnapshot = normalizeLlmRequestForComparison(
      expectedRecording.llmRequest,
    );
    const currentSnapshot = normalizeLlmRequestForComparison(llmRequest);

    if (!isDeepStrictEqual(recordedSnapshot, currentSnapshot)) {
      throw new ReplayVerificationError(
        `LLM request mismatch for agent '${agentName}' (index ${currentIndex}):\nrecorded: ${JSON.stringify(recordedSnapshot)}\ncurrent: ${JSON.stringify(currentSnapshot)}`,
      );
    }

    return expectedRecording;
  }

  private verifyAndGetNextToolRecordingForAgent(
    state: InvocationReplayState,
    agentName: string,
    toolName: string,
    toolArgs: Record<string, unknown>,
  ): ToolRecording {
    const currentIndex = state.agentToolReplayIndices.get(agentName) ?? 0;
    const agentToolRecordings = state.recordings.recordings
      .filter(
        (recording) =>
          recording.agentName === agentName &&
          recording.userMessageIndex === state.userMessageIndex &&
          recording.toolRecording !== undefined,
      )
      .map((recording) => recording.toolRecording)
      .filter(
        (recording): recording is ToolRecording => recording !== undefined,
      );

    if (currentIndex >= agentToolRecordings.length) {
      throw new ReplayVerificationError(
        `Runtime sent more tool requests than expected for agent '${agentName}' at userMessageIndex ${state.userMessageIndex}. Expected ${agentToolRecordings.length}, but got request at index ${currentIndex}`,
      );
    }

    const expectedRecording = agentToolRecordings[currentIndex];
    state.agentToolReplayIndices.set(agentName, currentIndex + 1);

    if (!expectedRecording.toolCall) {
      throw new Error(
        `Tool recording for agent '${agentName}' has no toolCall.`,
      );
    }

    if (expectedRecording.toolCall.name !== toolName) {
      throw new ReplayVerificationError(
        `Tool name mismatch for agent '${agentName}' at index ${currentIndex}:\nrecorded: '${expectedRecording.toolCall.name ?? ''}'\ncurrent: '${toolName}'`,
      );
    }

    const recordedArgs = normalizeToolArgsForComparison(
      expectedRecording.toolCall.args,
    );
    const currentArgs = normalizeToolArgsForComparison(toolArgs);
    if (!isDeepStrictEqual(recordedArgs, currentArgs)) {
      throw new ReplayVerificationError(
        `Tool args mismatch for agent '${agentName}' at index ${currentIndex}:\nrecorded: ${JSON.stringify(recordedArgs)}\ncurrent: ${JSON.stringify(currentArgs)}`,
      );
    }

    return expectedRecording;
  }

  private runLegacyBeforeModelCallback(
    callbackContext: Context,
    recordings: Recording[],
    context: {userMessageIndex: number},
  ): LlmResponse {
    const agentName = callbackContext.agentName;
    const index = recordings.findIndex(
      (r) =>
        r.userMessageIndex === context.userMessageIndex &&
        r.agentName === agentName &&
        Boolean(
          r.llmRecording?.llmResponse ||
          (r.llmRecording?.llmResponses &&
            r.llmRecording.llmResponses.length > 0),
        ) &&
        !this.consumedLegacyRecordings.has(r),
    );

    if (index === -1) {
      throw new Error(
        `No LLM recording found for agent ${agentName} at turn ${context.userMessageIndex}`,
      );
    }

    const rec = recordings[index];
    this.consumedLegacyRecordings.add(rec);
    if (!rec.llmRecording) {
      throw new Error(
        `No LLM recording found for agent ${agentName} at turn ${context.userMessageIndex}`,
      );
    }
    return selectReplayLlmResponse(rec.llmRecording, agentName);
  }

  private runLegacyBeforeToolCallback(
    tool: BaseTool,
    toolArgs: Record<string, unknown>,
    toolContext: Context,
    recordings: Recording[],
    context: {userMessageIndex: number},
  ): Record<string, unknown> | undefined {
    const agentName = toolContext.invocationContext.agent?.name ?? '';
    const toolName = tool.name;

    const index = recordings.findIndex(
      (r) =>
        r.userMessageIndex === context.userMessageIndex &&
        r.agentName === agentName &&
        r.toolRecording?.toolCall?.name === toolName &&
        !this.consumedLegacyRecordings.has(r),
    );

    if (index === -1) {
      throw new Error(
        `No tool recording found for agent ${agentName}, tool ${toolName} at turn ${context.userMessageIndex}`,
      );
    }

    const rec = recordings[index];
    this.consumedLegacyRecordings.add(rec);

    // Returning the recorded response short-circuits the real tool call, so
    // built-in tools whose only observable effect is on EventActions must have
    // that effect replicated here.
    switch (toolName) {
      case 'transfer_to_agent': {
        // `agent_name` is the wire spelling; recordings captured before the
        // rename still carry `agentName`, so both are read here.
        const target = toolArgs['agent_name'] ?? toolArgs['agentName'];
        if (typeof target === 'string') {
          toolContext.actions.transferToAgent = target;
        }
        break;
      }
      case 'exit_loop':
        toolContext.actions.escalate = true;
        toolContext.actions.skipSummarization = true;
        break;
    }

    if (!rec.toolRecording?.toolResponse) {
      throw new Error(
        `Tool recording for agent '${agentName}' has no toolResponse.`,
      );
    }

    const response = rec.toolRecording.toolResponse.response;
    if (response instanceof Map) {
      return Object.fromEntries(response);
    }
    return response ?? {};
  }
}
