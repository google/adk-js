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

const DEFAULT_PLUGIN_NAME = 'context_filter_plugin';
const DEFAULT_REMOVE_AMOUNT = 1;

/**
 * Configuration options for {@link ContextFilterPlugin}.
 */
export interface ContextFilterPluginOptions {
  /**
   * Number of most recent user-started invocations to retain.
   *
   * An invocation begins with one or more consecutive user messages and may
   * span multiple model and tool turns until the next user message. Pass `0`
   * or omit to disable invocation-count trimming.
   */
  numInvocationsToKeep?: number;

  /**
   * Optional custom filter applied to the request contents after
   * invocation-count trimming.
   */
  customFilter?: (contents: Content[]) => Content[];

  /**
   * Name of this plugin instance. Defaults to `'context_filter_plugin'`.
   */
  name?: string;

  /**
   * Minimum number of excess invocations required before trimming occurs.
   * Defaults to `1`. Must be an integer greater than or equal to `1`.
   */
  removeAmount?: number;
}

/**
 * Moves `splitIndex` left until every retained `functionResponse` has its
 * matching preceding `functionCall` in the retained slice.
 */
function adjustSplitIndexToAvoidOrphanedFunctionResponses(
  contents: readonly Content[],
  splitIndex: number,
): number {
  const neededCallIds = new Set<string>();
  for (let i = contents.length - 1; i >= 0; i--) {
    const parts = contents[i].parts;
    if (parts) {
      for (let j = parts.length - 1; j >= 0; j--) {
        const part = parts[j];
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
  return Boolean(content.parts?.some((part) => Boolean(part.functionResponse)));
}

function isHumanUserContent(content: Content): boolean {
  return content.role === 'user' && !isFunctionResponseContent(content);
}

/**
 * Returns indices in `contents` at or after `startIndex` that start a human
 * user invocation, skipping tool responses and framework-injected transient
 * user contents.
 */
function getInvocationStartIndices({
  contents,
  llmRequest,
  startIndex = 0,
}: {
  contents: readonly Content[];
  llmRequest: LlmRequest;
  startIndex?: number;
}): number[] {
  const invocationStartIndices: number[] = [];
  let previousWasHumanUser = false;
  for (let i = startIndex; i < contents.length; i++) {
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

function getLeadingStaticPrefixEnd(
  contents: readonly Content[],
  llmRequest: LlmRequest,
): number {
  const prefixState = getStaticInstructionPrefixState(llmRequest);
  if (
    !prefixState?.hasStaticPrefix ||
    prefixState.staticPrefixEndIndex === undefined
  ) {
    return 0;
  }
  return Math.max(
    0,
    Math.min(prefixState.staticPrefixEndIndex, contents.length),
  );
}

/**
 * A plugin that filters LLM request contents before each model call to reduce
 * context size while preserving tool call/response pairs and framework-injected
 * instruction or artifact contents.
 */
export class ContextFilterPlugin extends BasePlugin {
  private readonly numInvocationsToKeep?: number;
  private readonly customFilter?: (contents: Content[]) => Content[];
  private readonly removeAmount: number;

  /**
   * Initializes the context filter plugin.
   *
   * @param options Configuration for invocation retention and custom filtering.
   * @throws {RangeError} When `removeAmount` is not an integer `>= 1` or
   *     `numInvocationsToKeep` is defined and not an integer `>= 0`.
   */
  constructor(options: ContextFilterPluginOptions = {}) {
    const removeAmount = options.removeAmount ?? DEFAULT_REMOVE_AMOUNT;
    if (!Number.isInteger(removeAmount) || removeAmount < 1) {
      throw new RangeError(
        'ContextFilterPlugin.removeAmount must be an integer greater than or equal to 1.',
      );
    }
    if (
      options.numInvocationsToKeep !== undefined &&
      (!Number.isInteger(options.numInvocationsToKeep) ||
        options.numInvocationsToKeep < 0)
    ) {
      throw new RangeError(
        'ContextFilterPlugin.numInvocationsToKeep must be an integer greater than or equal to 0.',
      );
    }

    super(options.name ?? DEFAULT_PLUGIN_NAME);
    this.numInvocationsToKeep = options.numInvocationsToKeep;
    this.customFilter = options.customFilter;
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
      let contents = llmRequest.contents;

      if (
        this.numInvocationsToKeep !== undefined &&
        this.numInvocationsToKeep > 0
      ) {
        const staticPrefixEnd = getLeadingStaticPrefixEnd(contents, llmRequest);
        const invocationStartIndices = getInvocationStartIndices({
          contents,
          llmRequest,
          startIndex: staticPrefixEnd,
        });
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
            splitIndex > staticPrefixEnd &&
            isTransientUserContent(llmRequest, contents[splitIndex - 1])
          ) {
            splitIndex -= 1;
          }

          if (staticPrefixEnd > 0 && splitIndex > staticPrefixEnd) {
            contents = [
              ...contents.slice(0, staticPrefixEnd),
              ...contents.slice(splitIndex),
            ];
          } else if (staticPrefixEnd === 0) {
            contents = contents.slice(splitIndex);
          }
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
