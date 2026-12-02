/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Event} from '../../events/event.js';
import {
  appendInstructions,
  LlmRequest,
  systemInstructionIncludes,
} from '../../models/llm_request.js';
import {canUseOutputSchemaWithTools} from '../../utils/output_schema_utils.js';
import {injectSessionState} from '../instructions.js';
import {InvocationContext} from '../invocation_context.js';
import {isLlmAgent} from '../llm_agent.js';
import {ReadonlyContext} from '../readonly_context.js';
import {BaseLlmRequestProcessor} from './base_llm_processor.js';
import {hasFunctionTools} from './basic_llm_request_processor.js';

/**
 * System instruction prompting the model to call `set_model_response` for its
 * final structured output when tools are also present.
 */
export const SET_MODEL_RESPONSE_INSTRUCTION =
  'To output the final result, you must call the "set_model_response" function with the appropriate values. Do not output anything else.';

export class InstructionsLlmRequestProcessor extends BaseLlmRequestProcessor {
  /**
   * Handles instructions and global instructions for LLM flow.
   */
  // eslint-disable-next-line require-yield
  async *runAsync(
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
  ): AsyncGenerator<Event, void, void> {
    const agent = invocationContext.agent;
    if (!isLlmAgent(agent)) {
      return;
    }
    const rootAgent = agent.rootAgent;
    // DEPRECATED: use GlobalInstructionPlugin instead.
    // TODO: Remove this code block when globalInstruction field is removed.
    // Step 1: Appends global instructions if set by RootAgent.
    if (isLlmAgent(rootAgent) && rootAgent.globalInstruction) {
      const {instruction, requireStateInjection} =
        await rootAgent.canonicalGlobalInstruction(
          new ReadonlyContext(invocationContext),
        );
      let instructionWithState = instruction;
      if (requireStateInjection) {
        instructionWithState = await injectSessionState(
          instruction,
          new ReadonlyContext(invocationContext),
        );
      }
      appendInstructions(llmRequest, [instructionWithState]);
    }

    // Step 2: Appends agent local instructions if set.
    // TODO - b/425992518: requireStateInjection means user passed a
    // instruction processor. We need to make it more explicit.
    if (agent.instruction) {
      const {instruction, requireStateInjection} =
        await agent.canonicalInstruction(
          new ReadonlyContext(invocationContext),
        );
      let instructionWithState = instruction;
      if (requireStateInjection) {
        instructionWithState = await injectSessionState(
          instruction,
          new ReadonlyContext(invocationContext),
        );
      }
      appendInstructions(llmRequest, [instructionWithState]);
    }

    if (
      agent.outputSchema &&
      agent.mode !== 'task' &&
      !invocationContext.liveRequestQueue &&
      !invocationContext.runConfig?.supportCfc &&
      (hasFunctionTools(agent) ||
        Object.keys(llmRequest.toolsDict).length > 0) &&
      !canUseOutputSchemaWithTools(agent.canonicalModel) &&
      !systemInstructionIncludes(
        llmRequest.config?.systemInstruction,
        SET_MODEL_RESPONSE_INSTRUCTION,
      )
    ) {
      appendInstructions(llmRequest, [SET_MODEL_RESPONSE_INSTRUCTION]);
    }
  }
}

export const INSTRUCTIONS_LLM_REQUEST_PROCESSOR =
  new InstructionsLlmRequestProcessor();
