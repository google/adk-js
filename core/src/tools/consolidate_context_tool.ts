/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {FunctionDeclaration, Type} from '@google/genai';

import {tempInternalStateKey} from '../sessions/internal_state.js';
import {BaseTool, RunAsyncToolRequest} from './base_tool.js';

/** Tool name for requesting context consolidation. */
export const CONSOLIDATE_CONTEXT_TOOL_NAME = 'consolidate_context';

/** Internal temporary state key signalling that context consolidation was requested. */
export const CONSOLIDATE_CONTEXT_STATE_KEY = tempInternalStateKey(
  'consolidate_context',
);

/** Internal temporary state key holding optional summarization guidance. */
export const CONSOLIDATE_CONTEXT_DETAIL_STATE_KEY = tempInternalStateKey(
  'consolidate_context_detail',
);

/** Internal temporary state key binding a consolidation request to its invocation ID. */
export const CONSOLIDATE_CONTEXT_INVOCATION_ID_STATE_KEY = tempInternalStateKey(
  'consolidate_context_invocation_id',
);

/** Internal temporary state key binding a consolidation request to its function call ID. */
export const CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_STATE_KEY =
  tempInternalStateKey('consolidate_context_function_call_id');

/**
 * Tool for requesting context consolidation (compaction).
 *
 * When called by an LLM agent, this tool sets the internal temporary state keys
 * `temp:__adk_internal_consolidate_context`,
 * `temp:__adk_internal_consolidate_context_invocation_id`,
 * `temp:__adk_internal_consolidate_context_function_call_id`, and
 * `temp:__adk_internal_consolidate_context_detail`, signalling the context
 * compactor to trigger compaction for the current invocation.
 */
export class ConsolidateContextTool extends BaseTool {
  constructor() {
    super({
      name: CONSOLIDATE_CONTEXT_TOOL_NAME,
      description:
        'Requests context consolidation (compaction) to manage history size. ' +
        'Use this when a subtask is complete and you want to summarize progress ' +
        'and clear detailed history.',
    });
  }

  override _getDeclaration(): FunctionDeclaration {
    return {
      name: this.name,
      description: this.description,
      parameters: {
        type: Type.OBJECT,
        properties: {
          detail: {
            type: Type.STRING,
            description:
              'Optional description of what has been accomplished so far. ' +
              'This detail will be used to guide the summarization of the history.',
          },
        },
      },
    };
  }

  override async runAsync({
    args,
    toolContext,
  }: RunAsyncToolRequest): Promise<unknown> {
    toolContext.state.set(CONSOLIDATE_CONTEXT_STATE_KEY, true);
    toolContext.state.set(
      CONSOLIDATE_CONTEXT_INVOCATION_ID_STATE_KEY,
      toolContext.invocationId,
    );
    toolContext.state.set(
      CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_STATE_KEY,
      typeof toolContext.functionCallId === 'string' &&
        toolContext.functionCallId.length > 0
        ? toolContext.functionCallId
        : undefined,
    );
    toolContext.state.set(
      CONSOLIDATE_CONTEXT_DETAIL_STATE_KEY,
      typeof args === 'object' &&
        args !== null &&
        Object.hasOwn(args, 'detail') &&
        typeof args['detail'] === 'string'
        ? args['detail']
        : undefined,
    );
    return {
      status: 'success',
      message: 'Context consolidation requested.',
    };
  }
}
