/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Content} from '@google/genai';
import {applyCompactionRanges} from '../../context/compaction_utils.js';
import {Event} from '../../events/event.js';
import {BaseLlm, isBaseLlm} from '../../models/base_llm.js';
import {isGemini} from '../../models/google_llm.js';
import {
  getStaticInstructionPrefixState,
  LlmRequest,
  markTransientUserContents,
} from '../../models/llm_request.js';
import {BaseAgent} from '../base_agent.js';
import {InvocationContext} from '../invocation_context.js';
import {isLlmAgent, LlmAgent} from '../llm_agent.js';
import {BaseLlmRequestProcessor} from './base_llm_processor.js';
import {
  filterRewoundEvents,
  getContents,
  getCurrentTurnContents,
} from './content_processor_utils.js';

const ANTHROPIC_LLM_SYMBOL = Symbol.for('google.adk.anthropicLlm');
const CLAUDE_MODEL_SYMBOL = Symbol.for('google.adk.claudeModel');
const CLAUDE_MODEL_NAME_PATTERN = /(?:^|\/)claude-/i;

function isClaudeModelName(model: string): boolean {
  return CLAUDE_MODEL_NAME_PATTERN.test(model);
}

function hasAnthropicModelSymbol(model: BaseLlm): boolean {
  return (
    (CLAUDE_MODEL_SYMBOL in model && model[CLAUDE_MODEL_SYMBOL] === true) ||
    (ANTHROPIC_LLM_SYMBOL in model && model[ANTHROPIC_LLM_SYMBOL] === true)
  );
}

function resolveConfiguredModel(agent: LlmAgent): BaseLlm | string | undefined {
  let current: BaseAgent | undefined = agent;
  while (current) {
    if (isLlmAgent(current)) {
      if (isBaseLlm(current.model)) {
        return current.model;
      }
      if (typeof current.model === 'string' && current.model.length > 0) {
        return current.model;
      }
    }
    current = current.parentAgent;
  }
  return undefined;
}

function shouldPreserveFunctionCallIds(
  agent: LlmAgent,
  llmRequest: LlmRequest,
): boolean {
  const configuredModel = resolveConfiguredModel(agent);
  if (isBaseLlm(configuredModel)) {
    if (isGemini(configuredModel) && configuredModel.useInteractionsApi) {
      return true;
    }
    if (hasAnthropicModelSymbol(configuredModel)) {
      return true;
    }
  }

  const effectiveModelName =
    llmRequest.model ||
    (isBaseLlm(configuredModel) ? configuredModel.model : configuredModel);
  return Boolean(effectiveModelName && isClaudeModelName(effectiveModelName));
}

/**
 * Inserts instruction-related contents into `llmRequest.contents`.
 *
 * Non-text static instruction contents are pinned at index `0` on the first
 * insertion to keep the request prefix stable for context caching. Dynamic or
 * subsequent instruction contents are placed before the trailing continuous
 * batch of ordinary user contents, after any non-user content or
 * `functionResponse` content, and never ahead of an already-placed static
 * prefix.
 */
export function addInstructionsToUserContent(
  llmRequest: LlmRequest,
  instructionContents: readonly Content[],
): void {
  if (instructionContents.length === 0) {
    return;
  }

  const prefixState = getStaticInstructionPrefixState(llmRequest);
  if (
    prefixState?.hasStaticPrefix &&
    prefixState.staticPrefixEndIndex === undefined
  ) {
    llmRequest.contents.splice(0, 0, ...instructionContents);
    prefixState.staticPrefixEndIndex = instructionContents.length;
    return;
  }

  let insertIndex = llmRequest.contents.length;
  for (let i = llmRequest.contents.length - 1; i >= 0; i--) {
    const content = llmRequest.contents[i];
    if (content.role !== 'user') {
      insertIndex = i + 1;
      break;
    }
    if (content.parts?.some((part) => Boolean(part.functionResponse))) {
      insertIndex = i + 1;
      break;
    }
    insertIndex = i;
  }

  if (
    prefixState?.hasStaticPrefix &&
    prefixState.staticPrefixEndIndex !== undefined
  ) {
    insertIndex = Math.max(insertIndex, prefixState.staticPrefixEndIndex);
  }

  llmRequest.contents.splice(insertIndex, 0, ...instructionContents);
  markTransientUserContents(llmRequest, instructionContents);
}

/**
 * Populates {@link LlmRequest.contents} from the session event history.
 *
 * Rewound invocations (`actions.rewindBeforeInvocationId`) are filtered out
 * before compaction ranges and content assembly. When one or more
 * {@link CompactedEvent}s exist in the session, non-subsumed compacted
 * summaries are included in chronological order: range-based summaries elide raw
 * events within `[startTime, endTime]`, cumulative summaries elide all covered
 * history through `endTime`, and any compacted `functionCall` referenced by a
 * surviving `functionResponse` is recovered. The extent of context included
 * depends on the agent's `includeContents` setting: `'default'` sends the full
 * visible history while any other value sends only the current-turn context.
 */
export class ContentRequestProcessor implements BaseLlmRequestProcessor {
  /**
   * Fills {@link LlmRequest.contents} based on the session event history and
   * agent configuration.
   *
   * @param invocationContext - The current invocation context.
   * @param llmRequest - The request whose contents field will be populated.
   */
  // eslint-disable-next-line require-yield
  async *runAsync(
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
  ): AsyncGenerator<Event, void, void> {
    const agent = invocationContext.agent;
    if (!agent || !isLlmAgent(agent)) {
      return;
    }

    const instructionRelatedContents = llmRequest.contents;

    const events = applyCompactionRanges(
      filterRewoundEvents(invocationContext.session.events),
      invocationContext.isolationScope,
    );
    const preserveFunctionCallIds = shouldPreserveFunctionCallIds(
      agent,
      llmRequest,
    );

    if (agent.includeContents === 'default') {
      // Include full conversation history
      llmRequest.contents = getContents(
        events,
        agent.name,
        invocationContext.branch,
        invocationContext.isolationScope,
        preserveFunctionCallIds,
      );
    } else {
      // Include current turn context only (no conversation history).
      llmRequest.contents = getCurrentTurnContents(
        events,
        agent.name,
        invocationContext.branch,
        invocationContext.isolationScope,
        preserveFunctionCallIds,
      );
    }

    addInstructionsToUserContent(llmRequest, instructionRelatedContents);

    return;
  }
}

export const CONTENT_REQUEST_PROCESSOR = new ContentRequestProcessor();
