/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Event} from '../../events/event.js';
import {RESTORED_EVENT_KEY} from '../../events/internal_metadata.js';
import {isBaseLlm} from '../../models/base_llm.js';
import {isGemini} from '../../models/google_llm.js';
import {canContinueInteraction} from '../../models/interaction_outcome.js';
import {LlmRequest} from '../../models/llm_request.js';
import {InvocationContext} from '../invocation_context.js';
import {isLlmAgent} from '../llm_agent.js';
import {BaseLlmRequestProcessor} from './base_llm_processor.js';

function findPreviousInteractionId({
  events,
  agentName,
  branch,
}: {
  events: readonly Event[];
  agentName: string;
  branch: string | undefined;
}): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.branch !== branch || event.author !== agentName) {
      continue;
    }
    if (event.customMetadata?.[RESTORED_EVENT_KEY] === true) {
      return undefined;
    }
    if (event.interactionId) {
      return canContinueInteraction(event) ? event.interactionId : undefined;
    }
  }
  return undefined;
}

/**
 * Request processor for Gemini Interactions API.
 * Resolves the previous interaction ID from the session history.
 */
export class InteractionsRequestProcessor implements BaseLlmRequestProcessor {
  // eslint-disable-next-line require-yield
  async *runAsync(
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
  ): AsyncGenerator<Event, void, void> {
    const agent = invocationContext.agent;
    if (!agent || !isLlmAgent(agent)) {
      return;
    }

    const configured = agent.configuredModel;
    const model = isBaseLlm(configured)
      ? configured
      : await agent.resolveLlm(invocationContext);
    if (invocationContext.abortSignal?.aborted) {
      return;
    }
    if (isGemini(model) && model.useInteractionsApi) {
      const previousInteractionId = findPreviousInteractionId({
        events: invocationContext.session.events,
        agentName: agent.name,
        branch: invocationContext.branch,
      });
      if (previousInteractionId !== undefined) {
        llmRequest.previousInteractionId = previousInteractionId;
      }
    }
  }
}

export const INTERACTIONS_REQUEST_PROCESSOR =
  new InteractionsRequestProcessor();
