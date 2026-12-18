/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  GenerateContentConfig,
  LiveConnectConfig,
  ProactivityConfig,
} from '@google/genai';
import {isPlainObject} from 'lodash-es';

import {Event} from '../../events/event.js';
import {isBaseLlm} from '../../models/base_llm.js';
import {LlmRequest, setOutputSchema} from '../../models/llm_request.js';
import {isGemini3xLive, isGemini4OrNewerLive} from '../../utils/model_name.js';
import {canUseOutputSchemaWithTools} from '../../utils/output_schema_utils.js';
import {InvocationContext} from '../invocation_context.js';
import {isLlmAgent, LlmAgent} from '../llm_agent.js';
import {
  type RunConfig,
  shouldIncludeOutputAudioTranscription,
} from '../run_config.js';
import {
  hasTransferTargets,
  isAgentTransferLlmRequestProcessor,
} from './agent_transfer_llm_request_processor.js';
import {BaseLlmRequestProcessor} from './base_llm_processor.js';

/**
 * Returns whether the agent exposes function tools (directly via `agent.tools`
 * or via an active `transfer_to_agent` processor with reachable targets).
 */
export function hasFunctionTools(agent: LlmAgent): boolean {
  return (
    Boolean(agent.tools?.length) ||
    (Boolean(
      agent.requestProcessors?.some(isAgentTransferLlmRequestProcessor),
    ) &&
      hasTransferTargets(agent))
  );
}

/**
 * Copies the agent's `generateContentConfig` for a single request.
 *
 * A spread copy alone would leave every nested array and object shared with the
 * agent, so a write while the request is built, such as the `adk_agent_name`
 * label or an edit in a `beforeModelCallback`, would persist on the agent and
 * reach its later requests and those of any other agent given the same config.
 * Each array and plain object is copied one level deep, as in adk-python, and
 * so are the `httpOptions` headers.
 */
function copyRequestScopedFields(
  config: GenerateContentConfig,
): GenerateContentConfig {
  const copy: Record<string, unknown> = {...config};
  for (const [key, value] of Object.entries(copy)) {
    if (Array.isArray(value)) {
      copy[key] = [...value];
    } else if (isPlainObject(value)) {
      copy[key] = {...(value as Record<string, unknown>)};
    }
  }
  const requestConfig = copy as GenerateContentConfig;
  if (requestConfig.httpOptions?.headers) {
    requestConfig.httpOptions.headers = {...requestConfig.httpOptions.headers};
  }
  return requestConfig;
}

function isStructuredOutputTurn(
  agent: LlmAgent,
  invocationContext: InvocationContext,
): boolean {
  return (
    agent.mode !== 'task' &&
    !invocationContext.liveRequestQueue &&
    !invocationContext.runConfig?.supportCfc
  );
}

function hasRequestTools(agent: LlmAgent, llmRequest: LlmRequest): boolean {
  return (
    hasFunctionTools(agent) || Object.keys(llmRequest.toolsDict).length > 0
  );
}

function needsOutputSchemaToolCheck(
  agent: LlmAgent,
  invocationContext: InvocationContext,
  llmRequest: LlmRequest,
): boolean {
  return (
    Boolean(agent.outputSchema) &&
    isStructuredOutputTurn(agent, invocationContext) &&
    hasRequestTools(agent, llmRequest)
  );
}

/**
 * Returns a shallow copy of `proactivity` without `proactiveAudio`, or
 * `undefined` when no other non-nullish properties remain.
 */
function stripProactiveAudio(
  proactivity: ProactivityConfig,
): ProactivityConfig | undefined {
  const {proactiveAudio: _omitted, ...remaining} = proactivity;
  return Object.values(remaining).some((value) => value != null)
    ? remaining
    : undefined;
}

/**
 * Applies `enableAffectiveDialog` and `proactivity` from `runConfig` onto
 * `liveConnectConfig`, stripping fields unsupported by Gemini 3+ and 4+ Live
 * models without mutating `runConfig.proactivity`.
 *
 * @internal
 */
export function applyLiveAffectiveAndProactivityConfig({
  liveConnectConfig,
  runConfig,
  model,
  preserveWhenUnset = false,
}: {
  liveConnectConfig: LiveConnectConfig;
  runConfig: Pick<RunConfig, 'enableAffectiveDialog' | 'proactivity'>;
  model: string | undefined;
  preserveWhenUnset?: boolean;
}): void {
  if (isGemini3xLive(model)) {
    delete liveConnectConfig.enableAffectiveDialog;
    const sourceProactivity = preserveWhenUnset
      ? (runConfig.proactivity ?? liveConnectConfig.proactivity)
      : runConfig.proactivity;
    const sanitizedProactivity =
      sourceProactivity && isGemini4OrNewerLive(model)
        ? stripProactiveAudio(sourceProactivity)
        : undefined;
    if (sanitizedProactivity !== undefined) {
      liveConnectConfig.proactivity = sanitizedProactivity;
    } else {
      delete liveConnectConfig.proactivity;
    }
    return;
  }

  if (!preserveWhenUnset || runConfig.enableAffectiveDialog != null) {
    liveConnectConfig.enableAffectiveDialog = runConfig.enableAffectiveDialog;
  }
  if (!preserveWhenUnset || runConfig.proactivity != null) {
    liveConnectConfig.proactivity = runConfig.proactivity;
  }
}

/**
 * Returns whether the turn must use `SetModelResponseTool` rather than native
 * `responseSchema` enforcement for structured output, resolving model overrides
 * through `LlmAgent.resolveLlm` while preserving concrete `BaseLlm`
 * capability flags.
 *
 * @internal
 */
export async function resolveShouldUseSetModelResponseTool({
  agent,
  invocationContext,
  llmRequest,
}: {
  agent: LlmAgent;
  invocationContext: InvocationContext;
  llmRequest: LlmRequest;
}): Promise<boolean> {
  if (!needsOutputSchemaToolCheck(agent, invocationContext, llmRequest)) {
    return false;
  }
  const configured = agent.configuredModel;
  const model = isBaseLlm(configured)
    ? configured
    : await agent.resolveLlm(invocationContext);
  return !canUseOutputSchemaWithTools(model);
}

/**
 * Populates the {@link LlmRequest} with model configuration derived from the
 * agent, including the model name, generation config, output schema, and live
 * connect settings.
 */
export class BasicLlmRequestProcessor extends BaseLlmRequestProcessor {
  /**
   * Populates model name, generation config, output schema, and live connect
   * settings on the request from the agent and run config.
   *
   * @param invocationContext - The current invocation context.
   * @param llmRequest - The request object to populate in place.
   */
  // eslint-disable-next-line require-yield
  override async *runAsync(
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
  ): AsyncGenerator<Event, void, void> {
    const agent = invocationContext.agent;
    if (!isLlmAgent(agent)) {
      return;
    }

    const llm = await agent.resolveLlm(invocationContext);
    if (invocationContext.abortSignal?.aborted) {
      return;
    }

    // set model string, not model instance.
    llmRequest.model = llm.model;

    llmRequest.config = copyRequestScopedFields(
      agent.generateContentConfig ?? {},
    );
    const configured = agent.configuredModel;
    const capabilityModel = isBaseLlm(configured) ? configured : llm;
    // Models that cannot take an output schema alongside tools get the
    // prompt-based `set_model_response` workaround instead, injected by
    // `LlmAgent.runOneStepAsync` and the instructions processor.
    // Task-mode agents complete via the `finish_task` tool, so the JSON response
    // mode must not be set (function calling is incompatible with a JSON
    // response mime type).
    if (
      agent.outputSchema &&
      isStructuredOutputTurn(agent, invocationContext) &&
      (!hasRequestTools(agent, llmRequest) ||
        canUseOutputSchemaWithTools(capabilityModel))
    ) {
      setOutputSchema(llmRequest, agent.outputSchema);
    }

    if (invocationContext.runConfig) {
      const {runConfig} = invocationContext;
      llmRequest.liveConnectConfig.responseModalities =
        runConfig.responseModalities;
      llmRequest.liveConnectConfig.speechConfig = runConfig.speechConfig;
      if (
        runConfig.outputAudioTranscription != null &&
        shouldIncludeOutputAudioTranscription(
          runConfig,
          llmRequest.liveConnectConfig.responseModalities,
        )
      ) {
        llmRequest.liveConnectConfig.outputAudioTranscription =
          runConfig.outputAudioTranscription;
      } else {
        delete llmRequest.liveConnectConfig.outputAudioTranscription;
      }
      if (runConfig.inputAudioTranscription != null) {
        llmRequest.liveConnectConfig.inputAudioTranscription =
          runConfig.inputAudioTranscription;
      } else {
        delete llmRequest.liveConnectConfig.inputAudioTranscription;
      }
      llmRequest.liveConnectConfig.realtimeInputConfig =
        runConfig.realtimeInputConfig;
      applyLiveAffectiveAndProactivityConfig({
        liveConnectConfig: llmRequest.liveConnectConfig,
        runConfig,
        model: llmRequest.model,
      });
      llmRequest.liveConnectConfig.sessionResumption =
        runConfig.sessionResumption
          ? {...runConfig.sessionResumption}
          : undefined;
      llmRequest.liveConnectConfig.contextWindowCompression =
        runConfig.contextWindowCompression;
    }
  }
}

export const BASIC_LLM_REQUEST_PROCESSOR = new BasicLlmRequestProcessor();
