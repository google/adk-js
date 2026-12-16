/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Event} from '../../events/event.js';
import {isBaseLlm} from '../../models/base_llm.js';
import {LlmRequest, setOutputSchema} from '../../models/llm_request.js';
import {canUseOutputSchemaWithTools} from '../../utils/output_schema_utils.js';
import {InvocationContext} from '../invocation_context.js';
import {isLlmAgent, LlmAgent} from '../llm_agent.js';
import {shouldIncludeOutputAudioTranscription} from '../run_config.js';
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

    llmRequest.config = {...(agent.generateContentConfig ?? {})};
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
      llmRequest.liveConnectConfig.enableAffectiveDialog =
        runConfig.enableAffectiveDialog;
      llmRequest.liveConnectConfig.proactivity = runConfig.proactivity;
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
