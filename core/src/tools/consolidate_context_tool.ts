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

/** Scope identifiers used to namespace consolidation state keys. */
export interface ConsolidateContextStateScope {
  /** Branch path isolating parallel or sub-agent execution, if any. */
  branch?: string;
  /** Agent name owning the consolidation request, if any. */
  agentName?: string;
}

/** Resolved temporary internal state keys for a consolidation scope. */
export interface ConsolidateContextStateKeys {
  /** Key signalling that context consolidation was requested. */
  flag: string;
  /** Key holding optional summarization guidance. */
  detail: string;
  /** Key binding the consolidation request to its invocation ID. */
  invocationId: string;
  /** Key binding the consolidation request to its function call ID. */
  functionCallId: string;
}

/**
 * Returns the temporary internal state keys for the given branch/agent scope,
 * falling back to the unscoped base keys when both identifiers are absent.
 */
export function getConsolidateContextStateKeys(
  scope: ConsolidateContextStateScope = {},
): ConsolidateContextStateKeys {
  const scopeParts: string[] = [];
  if (typeof scope.branch === 'string' && scope.branch.length > 0) {
    scopeParts.push(`b:${encodeURIComponent(scope.branch)}`);
  }
  if (typeof scope.agentName === 'string' && scope.agentName.length > 0) {
    scopeParts.push(`a:${encodeURIComponent(scope.agentName)}`);
  }
  if (scopeParts.length === 0) {
    return {
      flag: CONSOLIDATE_CONTEXT_STATE_KEY,
      detail: CONSOLIDATE_CONTEXT_DETAIL_STATE_KEY,
      invocationId: CONSOLIDATE_CONTEXT_INVOCATION_ID_STATE_KEY,
      functionCallId: CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_STATE_KEY,
    };
  }
  const scopeSuffix = scopeParts.join(':');
  return {
    flag: tempInternalStateKey(`consolidate_context:${scopeSuffix}`),
    detail: tempInternalStateKey(`consolidate_context_detail:${scopeSuffix}`),
    invocationId: tempInternalStateKey(
      `consolidate_context_invocation_id:${scopeSuffix}`,
    ),
    functionCallId: tempInternalStateKey(
      `consolidate_context_function_call_id:${scopeSuffix}`,
    ),
  };
}

/**
 * Tool for requesting context consolidation (compaction).
 *
 * When called by an LLM agent, this tool sets the temporary internal state
 * keys returned by `getConsolidateContextStateKeys` for the current
 * branch and agent (or the unscoped base keys
 * `temp:__adk_internal_consolidate_context`,
 * `temp:__adk_internal_consolidate_context_invocation_id`,
 * `temp:__adk_internal_consolidate_context_function_call_id`, and
 * `temp:__adk_internal_consolidate_context_detail` when unscoped), signalling
 * the context compactor to trigger compaction for the current invocation.
 *
 * When invoked on a branched agent under a `ParallelAgent`, the compactor
 * compacts at most the contiguous pre-fork prefix before the earliest
 * sibling-branch event so sibling history is preserved.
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
    const keys = getConsolidateContextStateKeys({
      branch: toolContext.invocationContext?.branch,
      agentName: toolContext.invocationContext?.agent?.name,
    });
    toolContext.state.set(keys.flag, true);
    toolContext.state.set(keys.invocationId, toolContext.invocationId);
    toolContext.state.set(
      keys.functionCallId,
      typeof toolContext.functionCallId === 'string' &&
        toolContext.functionCallId.length > 0
        ? toolContext.functionCallId
        : undefined,
    );
    toolContext.state.set(
      keys.detail,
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
