/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Event} from '../../events/event.js';
import {LlmRequest, registerTool} from '../../models/llm_request.js';
import {BaseTool} from '../../tools/base_tool.js';
import {Context} from '../context.js';
import {InvocationContext} from '../invocation_context.js';
import {isLlmAgent} from '../llm_agent.js';
import {ReadonlyContext} from '../readonly_context.js';
import {BaseLlmRequestProcessor} from './base_llm_processor.js';

/**
 * Filters the set of tools on the {@link LlmRequest} by delegating to the
 * active plugin manager's `beforeToolSelection` hook. If no plugin restricts
 * the tool set, the request is left unchanged.
 */
export class ToolFilterRequestProcessor extends BaseLlmRequestProcessor {
  /**
   * Invokes plugin-based tool filtering and updates {@link LlmRequest.allowedTools}
   * with the reduced tool set if any plugin returns a filtered result.
   *
   * @param invocationContext - The current invocation context.
   * @param llmRequest - The request whose allowed tools may be restricted.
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

    // Get all tools resolved to BaseTool
    const toolsList = await agent.canonicalTools(
      new ReadonlyContext(invocationContext),
    );

    if (toolsList.length === 0) {
      return;
    }

    const toolsDict: Record<string, BaseTool> = Object.create(null);
    for (const tool of toolsList) {
      registerTool(toolsDict, tool);
    }

    const callbackContext = new Context({invocationContext});

    // Call plugins to filter tools
    const filteredTools =
      await invocationContext.pluginManager.runBeforeToolSelection({
        callbackContext,
        tools: toolsDict,
      });

    // If plugins returned a filtered set, update allowedTools
    if (filteredTools !== undefined) {
      llmRequest.allowedTools = Object.keys(filteredTools);
    }
  }
}

export const TOOL_FILTER_REQUEST_PROCESSOR = new ToolFilterRequestProcessor();
