/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {SendMessageRequest} from '@a2a-js/sdk';
import {
  CitationMetadata,
  createModelContent,
  Part as GenAIPart,
  GenerateContentResponseUsageMetadata,
  GroundingMetadata,
} from '@google/genai';
import {InvocationContext, requireAgent} from '../agents/invocation_context.js';
import {Event as AdkEvent, createEvent} from '../events/event.js';
import {createEventActions} from '../events/event_actions.js';
import {defineStateProperty} from '../sessions/internal_state.js';
import {
  A2AEvent,
  a2aEventToJson,
  getEventMetadata,
  isFinalTaskStatusUpdateEvent,
  isTask,
  isTaskArtifactUpdateEvent,
} from './a2a_event.js';
import {
  A2A_METADATA_KEY_PREFIX,
  A2AMetadataKeys,
} from './metadata_converter_utils.js';

/**
 * Aggregated state for a specific artifact.
 */
interface ArtifactAggregation {
  aggregatedText: string;
  aggregatedThoughts: string;
  parts: GenAIPart[];
  citations?: CitationMetadata;
  grounding?: GroundingMetadata;
  customMeta?: Record<string, unknown>;
  usage?: GenerateContentResponseUsageMetadata;
  escalate?: boolean;
}

/**
 * Processes streams of A2A events and aggregates partials for emissions.
 */
export class A2ARemoteAgentRunProcessor {
  private aggregations = new Map<string, ArtifactAggregation>();
  private aggregationOrder: string[] = [];

  constructor(private readonly request?: SendMessageRequest) {}

  /**
   * aggregatePartial stores contents of partial events to emit them with the terminal event.
   * It can return multiple events to emit instead of just the provided one.
   */
  aggregatePartial(
    context: InvocationContext,
    a2aEvent: A2AEvent,
    adkEvent: AdkEvent,
  ): AdkEvent[] {
    const metadata = getEventMetadata(a2aEvent);
    if (metadata[A2AMetadataKeys.PARTIAL]) {
      return [adkEvent];
    }

    if (isFinalTaskStatusUpdateEvent(a2aEvent)) {
      const events: AdkEvent[] = [];
      for (const aid of this.aggregationOrder) {
        const agg = this.aggregations.get(aid);
        if (agg) {
          events.push(this.buildNonPartialAggregation(context, agg));
        }
      }
      this.aggregations.clear();
      this.aggregationOrder = [];
      return [...events, adkEvent];
    }

    if (isTask(a2aEvent)) {
      this.aggregations.clear();
      this.aggregationOrder = [];
      return [adkEvent];
    }

    if (!isTaskArtifactUpdateEvent(a2aEvent)) {
      return [adkEvent];
    }

    const artifactId = a2aEvent.artifact?.artifactId ?? '';

    // An update without parts or citations never starts an aggregation and is
    // never emitted as a partial event, so a peer chunk whose parts are all
    // empty or filtered out adds no empty event to the session.
    if (!adkEvent.content?.parts?.length && !adkEvent.citationMetadata) {
      if (!a2aEvent.append) {
        this.removeAggregation(artifactId);
      }
      if (!a2aEvent.lastChunk) {
        return [];
      }
      const buffered = this.aggregations.get(artifactId);
      if (buffered) {
        this.updateAggregation(buffered, adkEvent);
        this.removeAggregation(artifactId);
        return [this.buildNonPartialAggregation(context, buffered)];
      }
      // No aggregate can carry the closing chunk. Its remaining metadata
      // describes content that is absent, but `escalate` drives the caller's
      // control flow and must still reach it.
      if (adkEvent.actions?.escalate) {
        adkEvent.partial = false;
        return [adkEvent];
      }
      return [];
    }

    if (!a2aEvent.append) {
      this.removeAggregation(artifactId);
      if (a2aEvent.lastChunk) {
        adkEvent.partial = false;
        return [adkEvent];
      }
    }

    let aggregation = this.aggregations.get(artifactId);
    if (!aggregation) {
      aggregation = {
        aggregatedText: '',
        aggregatedThoughts: '',
        parts: [],
      };
      this.aggregations.set(artifactId, aggregation);
      this.aggregationOrder.push(artifactId);
    } else {
      // Move to end of order as it was updated
      this.aggregationOrder = this.aggregationOrder.filter(
        (id) => id !== artifactId,
      );
      this.aggregationOrder.push(artifactId);
    }

    this.updateAggregation(aggregation, adkEvent);

    if (!a2aEvent.lastChunk) {
      return [adkEvent];
    }

    this.removeAggregation(artifactId);
    return [adkEvent, this.buildNonPartialAggregation(context, aggregation)];
  }

  /**
   * Removes any buffered partial aggregation for `artifactId`.
   */
  removeAggregation(artifactId: string): void {
    this.aggregations.delete(artifactId);
    this.aggregationOrder = this.aggregationOrder.filter(
      (id) => id !== artifactId,
    );
  }

  private updateAggregation(agg: ArtifactAggregation, event: AdkEvent) {
    const parts = event.content?.parts || [];
    for (const part of parts) {
      if (part.text && part.text !== '') {
        if (part.thought) {
          agg.aggregatedThoughts += part.text;
        } else {
          agg.aggregatedText += part.text;
        }
      } else {
        this.promoteTextBlocksToParts(agg);
        agg.parts.push(part);
      }
    }

    if (event.citationMetadata) {
      if (!agg.citations) {
        agg.citations = {citations: []};
      }
      if (!agg.citations.citations) {
        agg.citations.citations = [];
      }
      agg.citations.citations.push(...(event.citationMetadata.citations || []));
    }

    if (event.customMetadata) {
      const customMeta: Record<string, unknown> = agg.customMeta ?? {};
      agg.customMeta = customMeta;
      for (const [key, value] of Object.entries(event.customMetadata)) {
        defineStateProperty(customMeta, key, value);
      }
    }

    if (event.groundingMetadata) {
      agg.grounding = event.groundingMetadata;
    }

    if (event.usageMetadata) {
      agg.usage = event.usageMetadata;
    }

    if (event.actions?.escalate) {
      agg.escalate = true;
    }
  }

  private buildNonPartialAggregation(
    context: InvocationContext,
    agg: ArtifactAggregation,
  ): AdkEvent {
    this.promoteTextBlocksToParts(agg);

    const result = createEvent({
      author: requireAgent(context).name,
      invocationId: context.invocationId,
      content:
        agg.parts.length > 0 ? createModelContent([...agg.parts]) : undefined,
      actions: agg.escalate ? createEventActions({escalate: true}) : undefined,
      customMetadata: agg.customMeta,
      groundingMetadata: agg.grounding,
      citationMetadata: agg.citations,
      usageMetadata: agg.usage,
      turnComplete: false,
      partial: false,
    });
    return result;
  }

  private promoteTextBlocksToParts(agg: ArtifactAggregation) {
    if (agg.aggregatedThoughts !== '') {
      agg.parts.push({thought: true, text: agg.aggregatedThoughts});
      agg.aggregatedThoughts = '';
    }
    if (agg.aggregatedText !== '') {
      agg.parts.push({text: agg.aggregatedText});
      agg.aggregatedText = '';
    }
  }

  /**
   * Adds request and response metadata to the event.
   */
  updateCustomMetadata(event: AdkEvent, response?: A2AEvent) {
    const toAdd: Record<string, unknown> = {};
    if (this.request && event.turnComplete) {
      toAdd['request'] = SendMessageRequest.toJSON(this.request);
    }
    if (response) {
      toAdd['response'] = a2aEventToJson(response);

      if (isTask(response)) {
        if (response.id) toAdd['task_id'] = response.id;
      } else if (response.taskId) {
        toAdd['task_id'] = response.taskId;
      }
      if (response.contextId) {
        toAdd['context_id'] = response.contextId;
      }
    }
    if (Object.keys(toAdd).length === 0) {
      return;
    }
    if (!event.customMetadata) {
      event.customMetadata = {};
    }
    for (const [k, v] of Object.entries(toAdd)) {
      if (v === undefined || v === null) continue;
      // Use prefixed keys to avoid collisions
      defineStateProperty(
        event.customMetadata,
        `${A2A_METADATA_KEY_PREFIX}${k}`,
        v,
      );
    }
  }
}
