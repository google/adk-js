/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InvocationContext} from '../agents/invocation_context.js';
import {isCompactedEvent} from '../events/compacted_event.js';
import {createEvent} from '../events/event.js';
import {ContextCompactionTrigger} from '../plugins/base_plugin.js';
import {
  CONSOLIDATE_CONTEXT_DETAIL_STATE_KEY,
  CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_STATE_KEY,
  CONSOLIDATE_CONTEXT_INVOCATION_ID_STATE_KEY,
  CONSOLIDATE_CONTEXT_STATE_KEY,
  CONSOLIDATE_CONTEXT_TOOL_NAME,
} from '../tools/consolidate_context_tool.js';
import {BaseContextCompactor} from './base_context_compactor.js';
import {getActiveEvents} from './compaction_utils.js';
import {BaseSummarizer} from './summarizers/base_summarizer.js';

/**
 * A context compactor that triggers compaction when the agent explicitly
 * requests it via the `ConsolidateContextTool`.
 */
export class AgentControlledContextCompactor implements BaseContextCompactor {
  readonly trigger = ContextCompactionTrigger.AgentControlled;
  private readonly summarizer: BaseSummarizer;

  constructor(options: {summarizer: BaseSummarizer}) {
    this.summarizer = options.summarizer;
  }

  shouldCompact(invocationContext: InvocationContext): boolean {
    if (invocationContext.invocationId.length === 0) {
      return false;
    }
    const {state} = invocationContext.session;
    return (
      Object.hasOwn(state, CONSOLIDATE_CONTEXT_STATE_KEY) &&
      state[CONSOLIDATE_CONTEXT_STATE_KEY] === true &&
      Object.hasOwn(state, CONSOLIDATE_CONTEXT_INVOCATION_ID_STATE_KEY) &&
      state[CONSOLIDATE_CONTEXT_INVOCATION_ID_STATE_KEY] ===
        invocationContext.invocationId
    );
  }

  async compact(invocationContext: InvocationContext): Promise<void> {
    if (!this.shouldCompact(invocationContext)) {
      this.clearFlags(invocationContext);
      return;
    }

    const events = invocationContext.session.events;
    const activeEvents = getActiveEvents(
      events,
      invocationContext.isolationScope,
    );

    const {state} = invocationContext.session;
    const rawFunctionCallId = Object.hasOwn(
      state,
      CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_STATE_KEY,
    )
      ? state[CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_STATE_KEY]
      : undefined;
    const functionCallId =
      typeof rawFunctionCallId === 'string' && rawFunctionCallId.length > 0
        ? rawFunctionCallId
        : undefined;

    // Match by the triggering functionCallId when recorded (so a call resumed
    // after confirmation in a later invocation still locates its original
    // functionCall event); otherwise fall back to the current invocation ID.
    const consolidateToolCallIndex = activeEvents.reduce((acc, e, idx) => {
      if (e.author === 'user') {
        return acc;
      }
      const matchesCall = functionCallId
        ? e.content?.parts?.some(
            (p) =>
              p.functionCall?.name === CONSOLIDATE_CONTEXT_TOOL_NAME &&
              p.functionCall?.id === functionCallId,
          )
        : e.invocationId === invocationContext.invocationId &&
          e.content?.parts?.some(
            (p) => p.functionCall?.name === CONSOLIDATE_CONTEXT_TOOL_NAME,
          );
      return matchesCall ? idx : acc;
    }, -1);

    if (consolidateToolCallIndex <= 0) {
      // If not found (index -1) or tool call is the first event (index 0),
      // there is nothing to compact before it. Clear flags and return.
      this.clearFlags(invocationContext);
      return;
    }

    // We compact everything BEFORE the consolidate_context tool call.
    const eventsToCompact = activeEvents.slice(0, consolidateToolCallIndex);
    const lastCompactedEvent = eventsToCompact[eventsToCompact.length - 1];
    const endEventId = isCompactedEvent(lastCompactedEvent)
      ? lastCompactedEvent.endEventId
      : lastCompactedEvent.id || undefined;

    const rawDetail = Object.hasOwn(state, CONSOLIDATE_CONTEXT_DETAIL_STATE_KEY)
      ? state[CONSOLIDATE_CONTEXT_DETAIL_STATE_KEY]
      : undefined;
    const detail = typeof rawDetail === 'string' ? rawDetail : undefined;

    if (detail) {
      eventsToCompact.push(
        createEvent({
          author: 'system',
          timestamp: lastCompactedEvent.timestamp,
          content: {
            role: 'user',
            parts: [
              {
                text: `CRITICAL INSTRUCTION FOR SUMMARY: Please summarize the history. Focus especially on: ${detail}`,
              },
            ],
          },
        }),
      );
    }

    try {
      const compactedEvent = await this.summarizer.summarize(eventsToCompact);
      if (endEventId) {
        compactedEvent.endEventId = endEventId;
      } else {
        delete compactedEvent.endEventId;
      }
      compactedEvent.isolationScope ??= invocationContext.isolationScope;
      invocationContext.session.events.push(compactedEvent);
    } catch (error) {
      // If the summarizer fails, log the error, clear the flags, and proceed without compaction.
      // (do not block the agent run)
      console.error('Compaction failed:', error);
    } finally {
      this.clearFlags(invocationContext);
    }
  }

  private clearFlags(invocationContext: InvocationContext) {
    delete invocationContext.session.state[CONSOLIDATE_CONTEXT_STATE_KEY];
    delete invocationContext.session.state[
      CONSOLIDATE_CONTEXT_DETAIL_STATE_KEY
    ];
    delete invocationContext.session.state[
      CONSOLIDATE_CONTEXT_INVOCATION_ID_STATE_KEY
    ];
    delete invocationContext.session.state[
      CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_STATE_KEY
    ];
  }
}
