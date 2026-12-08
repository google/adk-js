/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {BaseAgent} from '../agents/base_agent.js';
import {InvocationContext} from '../agents/invocation_context.js';
import {isParallelAgent} from '../agents/parallel_agent.js';
import {isCompactedEvent} from '../events/compacted_event.js';
import {createEvent} from '../events/event.js';
import {ContextCompactionTrigger} from '../plugins/base_plugin.js';
import {
  CONSOLIDATE_CONTEXT_TOOL_NAME,
  ConsolidateContextStateKeys,
  getConsolidateContextStateKeys,
} from '../tools/consolidate_context_tool.js';
import {BaseContextCompactor} from './base_context_compactor.js';
import {
  calculateRetainStartIndex,
  getActiveEvents,
} from './compaction_utils.js';
import {BaseSummarizer} from './summarizers/base_summarizer.js';

function deriveParallelBranchFromAncestors(
  agent: BaseAgent | undefined,
): string | undefined {
  if (!agent) {
    return undefined;
  }
  const segments: string[] = [];
  const visited = new Set<BaseAgent>();
  let child: BaseAgent = agent;
  while (child.parentAgent && !visited.has(child)) {
    visited.add(child);
    const parent = child.parentAgent;
    if (isParallelAgent(parent)) {
      segments.push(`${parent.name}.${child.name}`);
    }
    child = parent;
  }
  if (segments.length === 0) {
    return undefined;
  }
  return segments.reverse().join('.');
}

function isMatchingResumedEventBranch({
  eventBranch,
  agent,
  agentName,
  expectedParallelBranch,
}: {
  eventBranch: string | undefined;
  agent: BaseAgent | undefined;
  agentName: string | undefined;
  expectedParallelBranch: string | undefined;
}): boolean {
  if (!eventBranch || !agentName) {
    return false;
  }
  if (!agent?.parentAgent) {
    return eventBranch.endsWith(`.${agentName}`);
  }
  return (
    expectedParallelBranch !== undefined &&
    (eventBranch === expectedParallelBranch ||
      eventBranch.endsWith(`.${expectedParallelBranch}`))
  );
}

function hasAnyKey(
  state: Record<string, unknown>,
  keys: ConsolidateContextStateKeys,
): boolean {
  return (
    Object.hasOwn(state, keys.flag) ||
    Object.hasOwn(state, keys.detail) ||
    Object.hasOwn(state, keys.invocationId) ||
    Object.hasOwn(state, keys.functionCallId)
  );
}

/**
 * A context compactor that triggers compaction when the agent explicitly
 * requests it via the `ConsolidateContextTool`.
 *
 * When invoked on a branched agent under a `ParallelAgent`, compaction covers
 * at most the contiguous unbranched prefix before the earliest branched event
 * so branch-private history is not exposed to sibling branches and sibling
 * events are preserved.
 */
export class AgentControlledContextCompactor implements BaseContextCompactor {
  readonly trigger = ContextCompactionTrigger.AgentControlled;
  private readonly summarizer: BaseSummarizer;

  constructor(options: {summarizer: BaseSummarizer}) {
    this.summarizer = options.summarizer;
  }

  private resolveStateKeys(
    invocationContext: InvocationContext,
  ): ConsolidateContextStateKeys {
    const scopedKeys = getConsolidateContextStateKeys({
      branch: invocationContext.branch,
      agentName: invocationContext.agent?.name,
    });
    const state = invocationContext.session.state;
    if (hasAnyKey(state, scopedKeys)) {
      return scopedKeys;
    }
    if (!invocationContext.branch) {
      return getConsolidateContextStateKeys();
    }
    return scopedKeys;
  }

  shouldCompact(invocationContext: InvocationContext): boolean {
    if (invocationContext.invocationId.length === 0) {
      return false;
    }
    const {state} = invocationContext.session;
    const keys = this.resolveStateKeys(invocationContext);
    return (
      Object.hasOwn(state, keys.flag) &&
      state[keys.flag] === true &&
      Object.hasOwn(state, keys.invocationId) &&
      state[keys.invocationId] === invocationContext.invocationId
    );
  }

  async compact(invocationContext: InvocationContext): Promise<void> {
    if (!this.shouldCompact(invocationContext)) {
      this.clearFlags(invocationContext);
      return;
    }

    const keys = this.resolveStateKeys(invocationContext);
    const events = invocationContext.session.events;
    const activeEvents = getActiveEvents(
      events,
      invocationContext.isolationScope,
    );

    const {state} = invocationContext.session;
    const rawFunctionCallId = Object.hasOwn(state, keys.functionCallId)
      ? state[keys.functionCallId]
      : undefined;
    const functionCallId =
      typeof rawFunctionCallId === 'string' && rawFunctionCallId.length > 0
        ? rawFunctionCallId
        : undefined;

    // Match by the triggering functionCallId when recorded (so a call resumed
    // after confirmation in a later invocation still locates its original
    // functionCall event); otherwise fall back to the current invocation ID.
    const agent = invocationContext.agent;
    const agentName = agent?.name;
    const expectedParallelBranch = agent?.parentAgent
      ? deriveParallelBranchFromAncestors(agent)
      : undefined;
    const consolidateToolCallIndex = activeEvents.reduce((acc, e, idx) => {
      if (
        e.partial ||
        e.author === 'user' ||
        (agentName && e.author !== agentName)
      ) {
        return acc;
      }
      const matchesBranch = invocationContext.branch
        ? e.branch === invocationContext.branch
        : !e.branch ||
          (Boolean(functionCallId) &&
            Boolean(agentName) &&
            isMatchingResumedEventBranch({
              eventBranch: e.branch,
              agent,
              agentName,
              expectedParallelBranch,
            }));
      if (!matchesBranch) {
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

    // When compacting from a branch, only unbranched events are visible to
    // every branch: `isEventInContents` shows every `CompactedEvent` to every
    // branch, and `getActiveEvents` drops every raw event with
    // `timestamp <= endTime`. Stop before any branched event (by both index
    // and timestamp) so branch-private history never leaks into siblings and
    // sibling events are never dropped.
    const compactionBranch =
      invocationContext.branch ?? activeEvents[consolidateToolCallIndex].branch;
    const priorCompactedEvent = activeEvents
      .slice(0, consolidateToolCallIndex)
      .find(isCompactedEvent);

    const rawEvents = activeEvents.filter((e) => !isCompactedEvent(e));
    const consolidateEvent = activeEvents[consolidateToolCallIndex];
    const rawConsolidateIndex = rawEvents.indexOf(consolidateEvent);
    if (rawConsolidateIndex <= 0) {
      this.clearFlags(invocationContext);
      return;
    }

    let candidateSplitIndex = rawConsolidateIndex;
    if (compactionBranch) {
      let earliestBranchedTimestamp = Number.POSITIVE_INFINITY;
      for (const event of rawEvents) {
        if (event.branch) {
          earliestBranchedTimestamp = Math.min(
            earliestBranchedTimestamp,
            event.timestamp,
          );
        }
      }
      candidateSplitIndex = 0;
      for (let i = 0; i < rawConsolidateIndex; i++) {
        const event = rawEvents[i];
        if (event.branch || event.timestamp >= earliestBranchedTimestamp) {
          break;
        }
        candidateSplitIndex = i + 1;
      }
    }

    // Never split a retained functionResponse from its preceding functionCall.
    let retainStartIndex =
      candidateSplitIndex > 0
        ? calculateRetainStartIndex(
            rawEvents,
            rawEvents.length - candidateSplitIndex,
          )
        : 0;

    while (retainStartIndex > 0) {
      let minProtectedTimestamp = Number.POSITIVE_INFINITY;
      for (let i = retainStartIndex; i < rawEvents.length; i++) {
        minProtectedTimestamp = Math.min(
          minProtectedTimestamp,
          rawEvents[i].timestamp,
        );
      }
      if (rawEvents[retainStartIndex - 1].timestamp < minProtectedTimestamp) {
        break;
      }
      let nextSplit = retainStartIndex;
      while (
        nextSplit > 0 &&
        rawEvents[nextSplit - 1].timestamp >= minProtectedTimestamp
      ) {
        nextSplit--;
      }
      retainStartIndex =
        nextSplit > 0
          ? calculateRetainStartIndex(rawEvents, rawEvents.length - nextSplit)
          : 0;
    }

    const rawEventsToCompact = rawEvents.slice(0, retainStartIndex);
    if (rawEventsToCompact.length === 0) {
      this.clearFlags(invocationContext);
      return;
    }

    const eventsToCompact = priorCompactedEvent
      ? [priorCompactedEvent, ...rawEventsToCompact]
      : rawEventsToCompact;

    const rawDetail = Object.hasOwn(state, keys.detail)
      ? state[keys.detail]
      : undefined;
    const detail = typeof rawDetail === 'string' ? rawDetail : undefined;

    if (detail) {
      eventsToCompact.push(
        createEvent({
          author: 'system',
          timestamp: eventsToCompact[eventsToCompact.length - 1].timestamp,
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
    const keys = this.resolveStateKeys(invocationContext);
    delete invocationContext.session.state[keys.flag];
    delete invocationContext.session.state[keys.detail];
    delete invocationContext.session.state[keys.invocationId];
    delete invocationContext.session.state[keys.functionCallId];
    if (!invocationContext.branch) {
      const baseKeys = getConsolidateContextStateKeys();
      delete invocationContext.session.state[baseKeys.flag];
      delete invocationContext.session.state[baseKeys.detail];
      delete invocationContext.session.state[baseKeys.invocationId];
      delete invocationContext.session.state[baseKeys.functionCallId];
    }
  }
}
