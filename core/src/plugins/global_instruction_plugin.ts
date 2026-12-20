/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Context} from '../agents/context.js';
import {injectSessionState} from '../agents/instructions.js';
import {
  type InstructionProvider,
  type InstructionProviderObject,
  normalizeInstructionInput,
} from '../agents/llm_agent.js';
import {ReadonlyContext} from '../agents/readonly_context.js';
import {isContentObject, LlmRequest} from '../models/llm_request.js';
import {LlmResponse} from '../models/llm_response.js';
import {BasePlugin} from './base_plugin.js';

/**
 * Plugin that provides global instructions functionality at the App level.
 *
 * This plugin replaces the deprecated globalInstruction field on LlmAgent.
 * Global instructions are applied to all agents in the application, providing
 * a consistent way to set application-wide instructions, identity, or
 * personality.
 *
 * The plugin operates through the beforeModelCallback, allowing it to modify
 * LLM requests before they are sent to the model.
 */
export class GlobalInstructionPlugin extends BasePlugin {
  private readonly globalInstruction: string | InstructionProvider;

  /**
   * Initializes the GlobalInstructionPlugin.
   *
   * Object providers (such as `McpInstructionProvider`) are wrapped in a closure
   * on construction, so callers must retain their own reference to call
   * `close()`.
   *
   * @param globalInstruction The instruction to apply globally. Can be a string,
   *     an InstructionProvider function that takes ReadonlyContext and
   *     returns a string (sync or async), or an InstructionProviderObject.
   * @param name The name of the plugin (defaults to 'global_instruction').
   */
  constructor(
    globalInstruction?:
      string | InstructionProvider | InstructionProviderObject,
    name = 'global_instruction',
  ) {
    super(name);
    this.globalInstruction = normalizeInstructionInput(globalInstruction);
  }

  override async beforeModelCallback(params: {
    callbackContext: Context;
    llmRequest: LlmRequest;
  }): Promise<LlmResponse | undefined> {
    if (!this.globalInstruction) {
      return;
    }

    const readonlyContext = new ReadonlyContext(
      params.callbackContext.invocationContext,
    );
    const finalGlobalInstruction =
      await this.resolveGlobalInstruction(readonlyContext);

    if (!finalGlobalInstruction) {
      return;
    }

    if (!params.llmRequest.config) {
      params.llmRequest.config = {};
    }

    const existingInstruction = params.llmRequest.config.systemInstruction;

    if (
      !existingInstruction ||
      (Array.isArray(existingInstruction) && existingInstruction.length === 0)
    ) {
      params.llmRequest.config.systemInstruction = finalGlobalInstruction;
      return;
    }

    if (typeof existingInstruction === 'string') {
      params.llmRequest.config.systemInstruction = `${finalGlobalInstruction}\n\n${existingInstruction}`;
    } else if (Array.isArray(existingInstruction)) {
      params.llmRequest.config.systemInstruction = [
        finalGlobalInstruction,
        ...existingInstruction,
      ];
    } else if (isContentObject(existingInstruction)) {
      params.llmRequest.config.systemInstruction = {
        ...existingInstruction,
        parts: [
          {text: finalGlobalInstruction},
          ...(existingInstruction.parts ?? []),
        ],
      };
    } else {
      params.llmRequest.config.systemInstruction = [
        finalGlobalInstruction,
        existingInstruction,
      ];
    }

    return;
  }

  private async resolveGlobalInstruction(
    readonlyContext: ReadonlyContext,
  ): Promise<string> {
    if (typeof this.globalInstruction === 'string') {
      return await injectSessionState(this.globalInstruction, readonlyContext);
    }
    return await this.globalInstruction(readonlyContext);
  }
}
