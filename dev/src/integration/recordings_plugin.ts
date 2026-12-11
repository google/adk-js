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
  type LlmAgent,
  LlmRequest,
  LlmResponse,
  logger,
} from '@google/adk';
import {Content} from '@google/genai';
import {
  formatErrorDetail,
  isFileNotFoundError,
  parseRecordingSessionConfig,
  readRecordingsFile,
  resolveRecordingsFilePath,
  snapshotLlmRequest,
  snapshotLlmResponse,
  snapshotToolArgs,
  snapshotToolResponse,
  SupportedStreamingMode,
  writeRecordingsFile,
} from './recordings_yaml.js';
import type {Recording, Recordings} from './test_types.js';

const RECORDINGS_CONFIG_KEY = '_adk_recordings_config';
const DEFAULT_PLUGIN_NAME = 'adk_recordings';
const RECORDINGS_PLUGIN_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.recordingsPlugin',
);

interface InvocationRecordingState {
  readonly dir: string;
  readonly userMessageIndex: number;
  readonly streamingMode: SupportedStreamingMode;
  readonly records: Recordings;
  readonly pendingLlmRecordings: Map<string, Recording>;
  readonly pendingToolRecordings: Map<string, Recording>;
  readonly pendingRecordingsOrder: Recording[];
}

/**
 * Configuration options for {@link RecordingsPlugin}.
 */
export interface RecordingsPluginOptions {
  /** Optional plugin name. Defaults to `'adk_recordings'`. */
  readonly name?: string;
}

/**
 * Type guard checking whether `obj` is a {@link RecordingsPlugin} instance.
 *
 * @param obj Value to inspect.
 * @returns True when `obj` carries the `RecordingsPlugin` signature symbol.
 */
export function isRecordingsPlugin(obj: unknown): obj is RecordingsPlugin {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    RECORDINGS_PLUGIN_SIGNATURE_SYMBOL in obj &&
    obj[RECORDINGS_PLUGIN_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Plugin for recording ADK agent LLM and tool interactions to YAML files.
 *
 * Activated per invocation when session state contains `_adk_recordings_config`
 * with a non-empty `dir` string and non-negative integer `user_message_index`
 * (or `userMessageIndex`). Optional `streaming_mode` / `streamingMode` selects
 * `generated-recordings.yaml` (`'none'` or omitted) or
 * `generated-recordings-sse.yaml` (`'sse'`). Each target `dir` supports only
 * a single concurrent recorder because `beforeRunCallback` reads the existing
 * file and `afterRunCallback` rewrites it.
 *
 * Trust boundary: `_adk_recordings_config` is read from caller-writable
 * session state (it is not blocked by `isCallerAllowedStateKey` or
 * `assertCallerAllowedStateKeys`), and `_adk_recordings_config.dir` selects
 * the filesystem directory where recordings are read and written. Register
 * `RecordingsPlugin` only in local or CI conformance test runners, never on
 * shared or untrusted multi-tenant servers.
 */
export class RecordingsPlugin extends BasePlugin {
  readonly [RECORDINGS_PLUGIN_SIGNATURE_SYMBOL] = true;

  private readonly invocationStates = new Map<
    string,
    InvocationRecordingState
  >();

  constructor(options: RecordingsPluginOptions = {}) {
    super(options.name ?? DEFAULT_PLUGIN_NAME);
  }

  /** Initializes per-invocation recording state when recording mode is enabled. */
  override async beforeRunCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
  }): Promise<Content | undefined> {
    const ctx = new Context({invocationContext});
    const config = parseRecordingSessionConfig(
      ctx.state.get(RECORDINGS_CONFIG_KEY),
    );
    if (!config) {
      return undefined;
    }

    const filePath = resolveRecordingsFilePath(
      config.dir,
      config.streamingMode,
    );
    let records: Recordings;
    try {
      records = await readRecordingsFile(filePath);
    } catch (error: unknown) {
      if (!isFileNotFoundError(error)) {
        logger.error(
          `Failed to load recordings from ${filePath}; starting with empty recordings (existing file will be overwritten on save): ${formatErrorDetail(error)}`,
        );
      }
      records = {recordings: []};
    }

    const state: InvocationRecordingState = {
      dir: config.dir,
      userMessageIndex: config.userMessageIndex,
      streamingMode: config.streamingMode,
      records,
      pendingLlmRecordings: new Map(),
      pendingToolRecordings: new Map(),
      pendingRecordingsOrder: [],
    };
    this.invocationStates.set(invocationContext.invocationId, state);
    logger.debug(
      `Created recording state for invocation ${invocationContext.invocationId}: dir=${config.dir}, userMessageIndex=${config.userMessageIndex}, streamingMode=${config.streamingMode}`,
    );
    return undefined;
  }

  /** Captures an immutable request snapshot and registers a pending LLM recording. */
  override async beforeModelCallback({
    callbackContext,
    llmRequest,
  }: {
    callbackContext: Context;
    llmRequest: LlmRequest;
  }): Promise<LlmResponse | undefined> {
    const config = parseRecordingSessionConfig(
      callbackContext.state.get(RECORDINGS_CONFIG_KEY),
    );
    if (!config) {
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
      `Created pending LLM recording for agent ${callbackContext.agentName}: model=${llmRequest.model ?? ''}, contents=${llmRequest.contents.length}`,
    );
    return undefined;
  }

  /**
   * Refreshes the pending LLM request snapshot immediately before
   * `BaseLlm.generateContentAsync` so downstream `beforeModelCallback` edits
   * are captured while model-internal request mutations are excluded.
   *
   * @internal
   */
  override async beforeModelCall({
    invocationContext,
    agent,
    llmRequest,
  }: {
    invocationContext: InvocationContext;
    agent: LlmAgent;
    llmRequest: LlmRequest;
  }): Promise<void> {
    const ctx = new Context({invocationContext});
    const config = parseRecordingSessionConfig(
      ctx.state.get(RECORDINGS_CONFIG_KEY),
    );
    if (!config) {
      return;
    }

    const state = this.requireInvocationState(invocationContext.invocationId);
    const requestSnapshot = snapshotLlmRequest(llmRequest);
    const existingPending = state.pendingLlmRecordings.get(agent.name);
    if (
      existingPending?.llmRecording &&
      (existingPending.llmRecording.llmResponses?.length ?? 0) === 0
    ) {
      existingPending.llmRecording.llmRequest = requestSnapshot;
      return;
    }

    const pendingRecording: Recording = {
      userMessageIndex: state.userMessageIndex,
      agentName: agent.name,
      llmRecording: {
        llmRequest: requestSnapshot,
        llmResponses: [],
      },
    };
    state.pendingLlmRecordings.set(agent.name, pendingRecording);
    state.pendingRecordingsOrder.push(pendingRecording);
  }

  /** Appends each response chunk snapshot to the agent's pending LLM recording. */
  override async afterModelCallback({
    callbackContext,
    llmResponse,
  }: {
    callbackContext: Context;
    llmResponse: LlmResponse;
  }): Promise<LlmResponse | undefined> {
    const config = parseRecordingSessionConfig(
      callbackContext.state.get(RECORDINGS_CONFIG_KEY),
    );
    if (!config) {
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

  /** Captures tool arguments at invocation time and registers a pending tool recording. */
  override async beforeToolCallback({
    tool,
    toolArgs,
    toolContext,
  }: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
  }): Promise<Record<string, unknown> | undefined> {
    const config = parseRecordingSessionConfig(
      toolContext.state.get(RECORDINGS_CONFIG_KEY),
    );
    if (!config) {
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

  /** Completes the matching pending tool recording with a normalized response snapshot. */
  override async afterToolCallback({
    tool,
    toolContext,
    result,
  }: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    result: Record<string, unknown>;
  }): Promise<Record<string, unknown> | undefined> {
    const config = parseRecordingSessionConfig(
      toolContext.state.get(RECORDINGS_CONFIG_KEY),
    );
    if (!config) {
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

  /** Validates active recording state when a tool execution throws an error. */
  override async onToolErrorCallback({
    tool,
    toolContext,
    error,
  }: {
    tool: BaseTool;
    toolArgs: Record<string, unknown>;
    toolContext: Context;
    error: Error;
  }): Promise<Record<string, unknown> | undefined> {
    const config = parseRecordingSessionConfig(
      toolContext.state.get(RECORDINGS_CONFIG_KEY),
    );
    if (!config) {
      return undefined;
    }

    this.requireInvocationState(toolContext.invocationId);
    logger.debug(
      `Tool error occurred for agent ${toolContext.agentName}: tool=${tool.name}, id=${toolContext.functionCallId ?? ''}, error=${formatErrorDetail(error)}`,
    );
    return undefined;
  }

  /** Finalizes completed recordings, writes them atomically to YAML, and cleans up state. */
  override async afterRunCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
  }): Promise<void> {
    const invocationId = invocationContext.invocationId;
    try {
      const ctx = new Context({invocationContext});
      const config = parseRecordingSessionConfig(
        ctx.state.get(RECORDINGS_CONFIG_KEY),
      );
      if (!config) {
        return;
      }

      const state = this.requireInvocationState(invocationId);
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

      const filePath = resolveRecordingsFilePath(
        state.dir,
        state.streamingMode,
      );
      try {
        await writeRecordingsFile(filePath, state.records);
      } catch (error: unknown) {
        logger.error(
          `Failed to save recordings to ${filePath}: ${formatErrorDetail(error)}`,
        );
        throw error;
      }
      logger.debug(
        `Saved ${state.records.recordings.length} recordings to ${filePath}`,
      );
    } finally {
      this.invocationStates.delete(invocationId);
    }
  }

  /** Cleans up per-invocation recording state when a run fails. */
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
