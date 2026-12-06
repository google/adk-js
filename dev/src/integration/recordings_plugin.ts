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
  type LlmRequest,
  type LlmResponse,
  logger,
} from '@google/adk';
import type {Content} from '@google/genai';
import {
  getErrorMessage,
  isFileNotFoundError,
  parseRecordingSessionConfig,
  readRecordingsFile,
  type RecordingSessionConfig,
  type RecordingStreamingMode,
  resolveRecordingsFilePath,
  resolveStreamingMode,
  snapshotLlmRequest,
  snapshotLlmResponse,
  snapshotToolArgs,
  snapshotToolResponse,
  writeRecordingsFile,
} from './recordings_yaml.js';
import type {Recording, Recordings} from './test_types.js';

const RECORDINGS_PLUGIN_SYMBOL = Symbol.for('google.adk.recordingsPlugin');
const RECORDINGS_CONFIG_KEY = '_adk_recordings_config';

/** Configuration options for {@link RecordingsPlugin}. */
export interface RecordingsPluginOptions {
  /** Unique name for this plugin instance. Defaults to `'adk_recordings'`. */
  name?: string;
}

/** Checks whether `obj` is a {@link RecordingsPlugin} instance. */
export function isRecordingsPlugin(obj: unknown): obj is RecordingsPlugin {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    RECORDINGS_PLUGIN_SYMBOL in obj &&
    obj[RECORDINGS_PLUGIN_SYMBOL] === true
  );
}

interface InvocationRecordingState {
  testCasePath: string;
  userMessageIndex: number;
  streamingMode: RecordingStreamingMode;
  records: Recordings;
  pendingLlmRecordings: Map<string, Recording>;
  pendingToolRecordings: Map<string, Recording>;
  pendingRecordingsOrder: Recording[];
}

/**
 * Plugin that records ADK agent LLM and tool interactions to YAML files when
 * `_adk_recordings_config` is configured in session state.
 *
 * Security note: `_adk_recordings_config` reads filesystem paths (`dir`) from
 * caller-writable session state, so only register this plugin in local or CI
 * conformance test runners—never on untrusted multi-tenant servers.
 */
export class RecordingsPlugin extends BasePlugin {
  readonly [RECORDINGS_PLUGIN_SYMBOL] = true;

  private readonly invocationStates = new Map<
    string,
    InvocationRecordingState
  >();

  constructor(options: RecordingsPluginOptions = {}) {
    super(options.name ?? 'adk_recordings');
  }

  override async beforeRunCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
  }): Promise<Content | undefined> {
    const ctx = new Context({invocationContext});
    const config = parseRecordingSessionConfig(
      ctx.state,
      RECORDINGS_CONFIG_KEY,
    );
    if (!config) {
      return undefined;
    }

    const streamingMode = resolveStreamingMode(config.rawStreamingMode);
    const recordingsFilePath = resolveRecordingsFilePath(
      config.dir,
      streamingMode,
    );

    let records: Recordings;
    try {
      records = await readRecordingsFile(recordingsFilePath);
    } catch (error: unknown) {
      if (isFileNotFoundError(error)) {
        records = {recordings: []};
      } else {
        logger.error(
          `Failed to load recordings from ${recordingsFilePath}: ${getErrorMessage(error)}`,
        );
        records = {recordings: []};
      }
    }

    const state: InvocationRecordingState = {
      testCasePath: config.dir,
      userMessageIndex: config.userMessageIndex,
      streamingMode,
      records,
      pendingLlmRecordings: new Map(),
      pendingToolRecordings: new Map(),
      pendingRecordingsOrder: [],
    };
    this.invocationStates.set(invocationContext.invocationId, state);

    logger.debug(
      `Created recording state for invocation ${invocationContext.invocationId}: dir=${config.dir}, userMessageIndex=${config.userMessageIndex}`,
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
    if (
      !parseRecordingSessionConfig(callbackContext.state, RECORDINGS_CONFIG_KEY)
    ) {
      return undefined;
    }

    const state = this.requireInvocationState(callbackContext.invocationId);
    const pendingRecording: Recording = {
      userMessageIndex: state.userMessageIndex,
      agentName: callbackContext.agentName,
      llmRecording: {
        llmRequest: snapshotLlmRequest(llmRequest),
        llmResponses: [],
      },
    };

    state.pendingLlmRecordings.set(callbackContext.agentName, pendingRecording);
    state.pendingRecordingsOrder.push(pendingRecording);

    logger.debug(
      `Created pending LLM recording for agent ${callbackContext.agentName}: model=${llmRequest.model ?? ''}, contents=${llmRequest.contents?.length ?? 0}`,
    );
    return undefined;
  }

  override async afterModelCallback({
    callbackContext,
    llmResponse,
  }: {
    callbackContext: Context;
    llmResponse: LlmResponse;
  }): Promise<LlmResponse | undefined> {
    if (
      !parseRecordingSessionConfig(callbackContext.state, RECORDINGS_CONFIG_KEY)
    ) {
      return undefined;
    }

    const state = this.requireInvocationState(callbackContext.invocationId);
    const agentName = callbackContext.agentName;
    const pendingRecording = state.pendingLlmRecordings.get(agentName);

    if (pendingRecording?.llmRecording?.llmResponses) {
      pendingRecording.llmRecording.llmResponses.push(
        snapshotLlmResponse(llmResponse),
      );
      logger.debug(`Appended LLM response to recording for agent ${agentName}`);
    } else {
      logger.warn(
        `No pending LLM recording found for agent ${agentName}, skipping response`,
      );
    }

    return undefined;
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
    if (
      !parseRecordingSessionConfig(toolContext.state, RECORDINGS_CONFIG_KEY)
    ) {
      return undefined;
    }

    const functionCallId = toolContext.functionCallId;
    if (!functionCallId) {
      logger.warn(
        `No functionCallId provided for tool ${tool.name}, skipping recording`,
      );
      return undefined;
    }

    const state = this.requireInvocationState(toolContext.invocationId);
    const pendingRecording: Recording = {
      userMessageIndex: state.userMessageIndex,
      agentName: toolContext.agentName,
      toolRecording: {
        toolCall: {
          id: functionCallId,
          name: tool.name,
          args: snapshotToolArgs(toolArgs),
        },
      },
    };

    state.pendingToolRecordings.set(functionCallId, pendingRecording);
    state.pendingRecordingsOrder.push(pendingRecording);

    logger.debug(
      `Created pending tool recording for agent ${toolContext.agentName}: tool=${tool.name}, id=${functionCallId}`,
    );
    return undefined;
  }

  override async afterToolCallback({
    tool,
    toolArgs: _toolArgs,
    toolContext,
    result,
  }: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    result: unknown;
  }): Promise<Record<string, unknown> | undefined> {
    if (
      !parseRecordingSessionConfig(toolContext.state, RECORDINGS_CONFIG_KEY)
    ) {
      return undefined;
    }

    const functionCallId = toolContext.functionCallId;
    if (!functionCallId) {
      logger.warn(
        `No functionCallId provided for tool ${tool.name} result, skipping completion`,
      );
      return undefined;
    }

    const state = this.requireInvocationState(toolContext.invocationId);
    const pendingRecording = state.pendingToolRecordings.get(functionCallId);
    if (pendingRecording) {
      state.pendingToolRecordings.delete(functionCallId);
      if (pendingRecording.toolRecording) {
        pendingRecording.toolRecording.toolResponse = {
          id: functionCallId,
          name: tool.name,
          response: snapshotToolResponse(result),
        };
      }
      logger.debug(
        `Completed tool recording for agent ${pendingRecording.agentName}: tool=${tool.name}, id=${functionCallId}`,
      );
    } else {
      logger.warn(
        `No pending tool recording found for id ${functionCallId}, skipping result`,
      );
    }

    return undefined;
  }

  override async onToolErrorCallback({
    tool,
    toolArgs: _toolArgs,
    toolContext,
    error,
  }: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    error: Error;
  }): Promise<Record<string, unknown> | undefined> {
    if (
      !parseRecordingSessionConfig(toolContext.state, RECORDINGS_CONFIG_KEY)
    ) {
      return undefined;
    }

    this.requireInvocationState(toolContext.invocationId);
    logger.debug(
      `Tool error occurred for agent ${toolContext.agentName}: tool=${tool.name}, id=${toolContext.functionCallId ?? ''}, error=${getErrorMessage(error)}`,
    );
    return undefined;
  }

  override async afterRunCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
  }): Promise<void> {
    const ctx = new Context({invocationContext});
    let config: RecordingSessionConfig | undefined;
    try {
      config = parseRecordingSessionConfig(ctx.state, RECORDINGS_CONFIG_KEY);
    } catch (error: unknown) {
      this.invocationStates.delete(invocationContext.invocationId);
      throw error;
    }
    if (!config) {
      this.invocationStates.delete(invocationContext.invocationId);
      return;
    }

    const state = this.requireInvocationState(invocationContext.invocationId);
    try {
      for (const pending of state.pendingRecordingsOrder) {
        if (pending.llmRecording) {
          if (
            pending.llmRecording.llmResponses &&
            pending.llmRecording.llmResponses.length > 0
          ) {
            state.records.recordings.push(pending);
          } else {
            logger.warn(
              `Incomplete LLM recording for agent ${pending.agentName}, skipping`,
            );
          }
        } else if (pending.toolRecording) {
          if (pending.toolRecording.toolResponse !== undefined) {
            state.records.recordings.push(pending);
          } else {
            logger.warn(
              `Incomplete tool recording for agent ${pending.agentName}, skipping`,
            );
          }
        }
      }

      const recordingsFilePath = resolveRecordingsFilePath(
        state.testCasePath,
        state.streamingMode,
      );
      await writeRecordingsFile(recordingsFilePath, state.records);
      logger.info(
        `Saved ${state.records.recordings.length} recordings to ${recordingsFilePath}`,
      );
    } finally {
      this.invocationStates.delete(invocationContext.invocationId);
    }
  }

  override async onRunErrorCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
    error: Error;
  }): Promise<void> {
    this.invocationStates.delete(invocationContext.invocationId);
  }

  private requireInvocationState(
    invocationId: string,
  ): InvocationRecordingState {
    const state = this.invocationStates.get(invocationId);
    if (!state) {
      throw new Error(
        'Recording state not initialized. Ensure beforeRunCallback created it.',
      );
    }
    return state;
  }
}
