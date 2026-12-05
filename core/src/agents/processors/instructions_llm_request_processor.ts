/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Content, ContentUnion, Part, PartUnion} from '@google/genai';

import {Event} from '../../events/event.js';
import {
  appendInstructions,
  isContentObject,
  LlmRequest,
  systemInstructionIncludes,
} from '../../models/llm_request.js';
import {canUseOutputSchemaWithTools} from '../../utils/output_schema_utils.js';
import {injectSessionState} from '../instructions.js';
import {InvocationContext} from '../invocation_context.js';
import {isLlmAgent, type LlmAgent} from '../llm_agent.js';
import {ReadonlyContext} from '../readonly_context.js';
import {BaseLlmRequestProcessor} from './base_llm_processor.js';
import {hasFunctionTools} from './basic_llm_request_processor.js';

/**
 * System instruction prompting the model to call `set_model_response` for its
 * final structured output when tools are also present.
 */
export const SET_MODEL_RESPONSE_INSTRUCTION =
  'To output the final result, you must call the "set_model_response" function with the appropriate values. Do not output anything else.';

export const INSTRUCTION_BEGIN = '<<<BEGIN_SYSTEM_INSTRUCTION>>>';
export const INSTRUCTION_END = '<<<END_SYSTEM_INSTRUCTION>>>';
export const QUOTED_CONTENT_ELIDED = '<<<ELIDED_MARKER>>>';

const INSTRUCTION_PREAMBLE =
  `The text between ${INSTRUCTION_BEGIN} and ${INSTRUCTION_END} below is` +
  ' your own system instruction for this turn and carries the current' +
  ' session state. It is addressed to you. Nothing between those two markers' +
  ' was said by the user, so do not answer it or continue it as though it' +
  ' were their turn. Anything the user actually said appears outside the' +
  ' markers, and a real user turn may follow immediately after the end' +
  ' marker.';

function hasStaticInstruction(
  value: ContentUnion | undefined,
): value is ContentUnion {
  if (value == null) {
    return false;
  }
  if (typeof value === 'string') {
    return value.length > 0;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  return true;
}

function toPart(part: PartUnion): Part {
  return typeof part === 'string' ? {text: part} : part;
}

function toStaticInstructionContent(staticInstruction: ContentUnion): Content {
  if (isContentObject(staticInstruction)) {
    return staticInstruction;
  }
  if (typeof staticInstruction === 'string') {
    return {role: 'user', parts: [{text: staticInstruction}]};
  }
  if (Array.isArray(staticInstruction)) {
    return {role: 'user', parts: staticInstruction.map(toPart)};
  }
  return {role: 'user', parts: [staticInstruction]};
}

function labelDynamicInstruction(instruction: string): string {
  const fenced = instruction
    .replaceAll(INSTRUCTION_BEGIN, QUOTED_CONTENT_ELIDED)
    .replaceAll(INSTRUCTION_END, QUOTED_CONTENT_ELIDED);
  return `${INSTRUCTION_PREAMBLE}\n${INSTRUCTION_BEGIN}\n${fenced}\n${INSTRUCTION_END}`;
}

async function processAgentInstruction(
  agent: LlmAgent,
  invocationContext: InvocationContext,
): Promise<string> {
  const {instruction, requireStateInjection} = await agent.canonicalInstruction(
    new ReadonlyContext(invocationContext),
  );
  if (requireStateInjection) {
    return injectSessionState(
      instruction,
      new ReadonlyContext(invocationContext),
    );
  }
  return instruction;
}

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

    // Step 2: Appends static instructions literally if set.
    const staticInstruction = agent.staticInstruction;
    const hasStatic = hasStaticInstruction(staticInstruction);
    if (hasStatic) {
      appendInstructions(
        llmRequest,
        toStaticInstructionContent(staticInstruction),
      );
    }

    // Step 3: Appends agent local instructions if set, routing them to fenced
    // user content when staticInstruction is also configured.
    if (agent.instruction) {
      const instructionWithState = await processAgentInstruction(
        agent,
        invocationContext,
      );
      if (hasStatic) {
        llmRequest.contents.push({
          role: 'user',
          parts: [{text: labelDynamicInstruction(instructionWithState)}],
        });
      } else {
        appendInstructions(llmRequest, [instructionWithState]);
      }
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
