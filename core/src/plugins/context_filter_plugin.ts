/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Content} from '@google/genai';

import type {Context} from '../agents/context.js';
import {
  getStaticInstructionPrefixState,
  isTransientUserContent,
  type LlmRequest,
} from '../models/llm_request.js';
import type {LlmResponse} from '../models/llm_response.js';
import {getErrorMessage} from '../utils/error_utils.js';
import {logger} from '../utils/logger.js';
import {BasePlugin} from './base_plugin.js';

/**
 * Configuration options for {@link ContextFilterPlugin}.
 */
export interface ContextFilterPluginOptions {
  /**
   * Number of most recent user-started invocations to retain in the context.
   * An invocation begins with one or more consecutive non-tool-response user
   * messages and includes subsequent model and tool turns until the next user
   * message begins a new invocation.
   */
  numInvocationsToKeep?: number;

  /**
   * Custom filter function applied to `llmRequest.contents` after any
   * invocation-count trimming.
   */
  customFilter?: (contents: Content[]) => Content[];

  /**
   * The name of the plugin instance. Defaults to `'context_filter_plugin'`.
   */
  name?: string;

  /**
   * Number of oldest invocations to remove at once when the invocation count
   * reaches `numInvocationsToKeep + removeAmount`. Keeping a batch margin helps
   * preserve prompt cache prefixes across consecutive turns. Defaults to `1`.
   */
  removeAmount?: number;
}

/**
 * Moves `splitIndex` left until every `functionResponse` in the retained suffix
 * has its matching preceding `functionCall` included in the slice.
 */
function adjustSplitIndexToAvoidOrphanedFunctionResponses(
  contents: readonly Content[],
  splitIndex: number,
): number {
  const neededCallIds = new Set<string>();
  for (let i = contents.length - 1; i >= 0; i--) {
    const parts = contents[i].parts;
    if (parts) {
      for (let p = parts.length - 1; p >= 0; p--) {
        const part = parts[p];
        if (part.functionResponse?.id) {
          neededCallIds.add(part.functionResponse.id);
        }
        if (part.functionCall?.id) {
          neededCallIds.delete(part.functionCall.id);
        }
      }
    }

    if (i <= splitIndex && neededCallIds.size === 0) {
      return i;
    }
  }

  return 0;
}

function isFunctionResponseContent(content: Content): boolean {
  return Boolean(
    content.parts?.some((part) => part.functionResponse !== undefined),
  );
}

function isHumanUserContent(content: Content): boolean {
  return content.role === 'user' && !isFunctionResponseContent(content);
}

function getInvocationStartIndices(
  contents: readonly Content[],
  llmRequest: LlmRequest,
): number[] {
  const invocationStartIndices: number[] = [];
  let previousWasHumanUser = false;

  for (let i = 0; i < contents.length; i++) {
    const content = contents[i];
    if (isTransientUserContent(llmRequest, content)) {
      continue;
    }
    const isHumanUser = isHumanUserContent(content);
    if (isHumanUser && !previousWasHumanUser) {
      invocationStartIndices.push(i);
    }
    previousWasHumanUser = isHumanUser;
  }

  return invocationStartIndices;
}

/**
 * A plugin that filters the LLM request's conversation history before sending
 * it to the model.
 */
export class ContextFilterPlugin extends BasePlugin {
  private readonly numInvocationsToKeep?: number;
  private readonly customFilter?: (contents: Content[]) => Content[];
  private readonly removeAmount: number;

  constructor(options: ContextFilterPluginOptions = {}) {
    const {
      name = 'context_filter_plugin',
      numInvocationsToKeep,
      customFilter,
      removeAmount = 1,
    } = options;
    if (!Number.isInteger(removeAmount) || removeAmount < 1) {
      throw new RangeError(
        'removeAmount must be an integer greater than or equal to 1.',
      );
    }
    if (
      numInvocationsToKeep !== undefined &&
      (!Number.isInteger(numInvocationsToKeep) || numInvocationsToKeep < 0)
    ) {
      throw new RangeError(
        'numInvocationsToKeep must be an integer greater than or equal to 0.',
      );
    }
    super(name);
    this.numInvocationsToKeep = numInvocationsToKeep;
    this.customFilter = customFilter;
    this.removeAmount = removeAmount;
  }

  /**
   * Filters `llmRequest.contents` before the request is sent to the model.
   */
  override async beforeModelCallback({
    llmRequest,
  }: {
    callbackContext: Context;
    llmRequest: LlmRequest;
  }): Promise<LlmResponse | undefined> {
    try {
      let contents: Content[] = llmRequest.contents;

      if (
        this.numInvocationsToKeep !== undefined &&
        this.numInvocationsToKeep > 0
      ) {
        const invocationStartIndices = getInvocationStartIndices(
          contents,
          llmRequest,
        );
        if (
          invocationStartIndices.length >=
          this.numInvocationsToKeep + this.removeAmount
        ) {
          let splitIndex =
            invocationStartIndices[
              invocationStartIndices.length - this.numInvocationsToKeep
            ];

          splitIndex = adjustSplitIndexToAvoidOrphanedFunctionResponses(
            contents,
            splitIndex,
          );
          while (
            splitIndex > 0 &&
            isTransientUserContent(llmRequest, contents[splitIndex - 1])
          ) {
            splitIndex--;
          }

          const prefixState = getStaticInstructionPrefixState(llmRequest);
          const leadingStaticPrefix: Content[] = [];
          if (
            prefixState?.hasStaticPrefix &&
            prefixState.staticPrefixEndIndex !== undefined
          ) {
            const prefixLimit = Math.min(
              prefixState.staticPrefixEndIndex,
              splitIndex,
            );
            for (let i = 0; i < prefixLimit; i++) {
              if (!isTransientUserContent(llmRequest, contents[i])) {
                break;
              }
              leadingStaticPrefix.push(contents[i]);
            }
          }

          contents =
            leadingStaticPrefix.length > 0
              ? [...leadingStaticPrefix, ...contents.slice(splitIndex)]
              : contents.slice(splitIndex);
        }
      }

      if (this.customFilter) {
        contents = this.customFilter(contents);
      }

      llmRequest.contents = contents;
    } catch (error: unknown) {
      logger.error(
        `Failed to reduce context for request: ${getErrorMessage(error)}`,
      );
    }

    return undefined;
  }
}
