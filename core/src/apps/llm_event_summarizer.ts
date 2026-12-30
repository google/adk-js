/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Content, Part} from '@google/genai';

import {REQUEST_CREDENTIAL_FUNCTION_CALL_NAME} from '../agents/framework_function_calls.js';
import {
  getCompactionEndTimestamp,
  getCompactionStartTimestamp,
  isCompleteSummaryFinishReason,
  isEventCompaction,
} from '../context/compaction_utils.js';
import {
  type CompactedEvent,
  createCompactedEvent,
  isCompactedEvent,
} from '../events/compacted_event.js';
import {createNewEventId, type Event} from '../events/event.js';
import {createEventActions} from '../events/event_actions.js';
import {type BaseLlm, isBaseLlm} from '../models/base_llm.js';
import type {LlmRequest} from '../models/llm_request.js';
import type {LlmResponse} from '../models/llm_response.js';
import {Aclosing} from '../utils/context_utils.js';
import {logger} from '../utils/logger.js';
import {BaseEventsSummarizer} from './base_events_summarizer.js';

const DEFAULT_PROMPT_TEMPLATE =
  'The following is a conversation history between a user and an AI agent.' +
  ' It may or may not start from a compacted history. Please identify and' +
  ' reiterate the user request, summarize the context so far, focusing on' +
  ' key decisions made and information obtained, as well as any unresolved' +
  ' questions or tasks. ' +
  'CRITICAL INSTRUCTIONS: ' +
  '1. Explicitly identify and state the primary language used by the user ' +
  'at the top of your summary (e.g., "Conversation Language: English"). ' +
  '2. If the agent called any tools, accurately list the exact tool names ' +
  'used to maintain tool grounding. ' +
  'The rest of the summary should be concise and capture the' +
  ' essence of the interaction.\n\n{conversation_history}';

/**
 * Maximum characters rendered for each serialized tool call argument object or
 * tool response payload so summarization prompts stay bounded.
 */
const MAX_TOOL_CONTENT_CHARS = 2000;

const CONVERSATION_HISTORY_PLACEHOLDER = '{conversation_history}';

const LLM_EVENT_SUMMARIZER_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.llmEventSummarizer',
);

/**
 * Type guard to check if an object is an {@link LlmEventSummarizer}.
 *
 * @param obj The value to inspect.
 * @returns True if `obj` is an {@link LlmEventSummarizer}, false otherwise.
 */
export function isLlmEventSummarizer(obj: unknown): obj is LlmEventSummarizer {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    LLM_EVENT_SUMMARIZER_SIGNATURE_SYMBOL in obj &&
    obj[LLM_EVENT_SUMMARIZER_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Options for constructing an {@link LlmEventSummarizer}.
 */
export interface LlmEventSummarizerOptions {
  /** The LLM used to generate event summaries. */
  readonly llm: BaseLlm;

  /**
   * Optional prompt template containing `{conversation_history}`. When omitted
   * or empty, a default summarization prompt is used.
   */
  readonly promptTemplate?: string;
}

function truncateToolContent(text: string): string {
  if (text.length <= MAX_TOOL_CONTENT_CHARS) {
    return text;
  }
  return `${text.slice(0, MAX_TOOL_CONTENT_CHARS)}... [truncated ${text.length - MAX_TOOL_CONTENT_CHARS} chars]`;
}

function serializeToolPayload(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value === undefined) {
    return '{}';
  }
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') {
      return json;
    }
  } catch {
    // Fall through when JSON serialization fails (for example, circular data or BigInt).
  }
  return '<unserializable>';
}

function isCredentialRequestEvent(event: Event): boolean {
  const parts = event.content?.parts;
  if (!parts?.length) {
    return false;
  }
  for (const part of parts) {
    if (
      part.functionCall?.name === REQUEST_CREDENTIAL_FUNCTION_CALL_NAME ||
      part.functionResponse?.name === REQUEST_CREDENTIAL_FUNCTION_CALL_NAME
    ) {
      return true;
    }
  }
  return false;
}

function appendFormattedParts(
  formattedHistory: string[],
  parts: readonly Part[],
  author: string,
  isCompaction: boolean,
): void {
  for (const part of parts) {
    if (part.thought && part.text) {
      if (!isCompaction) {
        formattedHistory.push(`${author} (thought): ${part.text}`);
      }
    } else if (part.text) {
      formattedHistory.push(`${author}: ${part.text}`);
    }

    if (part.functionCall) {
      const args = truncateToolContent(
        serializeToolPayload(part.functionCall.args),
      );
      formattedHistory.push(
        `${author} called tool: ${part.functionCall.name ?? ''}(${args})`,
      );
    }

    if (part.functionResponse) {
      const response = truncateToolContent(
        serializeToolPayload(part.functionResponse.response),
      );
      formattedHistory.push(
        `Tool response from ${part.functionResponse.name ?? ''}: ${response}`,
      );
    }
  }
}

/**
 * Formats a window of session events into prompt text for summarization.
 *
 * Includes text, non-compaction thoughts, and truncated tool calls and
 * responses while skipping credential-request events and thoughts on prior
 * compacted summaries. Reads `actions.compaction.compactedContent` directly for
 * {@link EventCompaction} summaries and falls back to legacy
 * `CompactedEvent.compactedContent` when `event.content` yields no visible
 * parts.
 *
 * @param events Chronological list of events to format.
 * @returns Newline-delimited formatted conversation history.
 */
export function formatEventsForPrompt(events: readonly Event[]): string {
  const formattedHistory: string[] = [];

  for (const event of events) {
    if (isCredentialRequestEvent(event)) {
      continue;
    }
    const author = event.author ?? 'model';
    const compaction = event.actions?.compaction;
    if (isEventCompaction(compaction)) {
      if (compaction.compactedContent.parts?.length) {
        appendFormattedParts(
          formattedHistory,
          compaction.compactedContent.parts,
          author,
          true,
        );
      }
      continue;
    }

    const isCompaction = isCompactedEvent(event);
    const parts = event.content?.parts;
    const beforeCount = formattedHistory.length;

    if (parts?.length) {
      appendFormattedParts(formattedHistory, parts, author, isCompaction);
    }

    if (
      formattedHistory.length === beforeCount &&
      isCompaction &&
      event.compactedContent
    ) {
      formattedHistory.push(`${author}: ${event.compactedContent}`);
    }
  }

  return formattedHistory.join('\n');
}

/**
 * An LLM-backed {@link BaseEventsSummarizer} for sliding-window event
 * compaction.
 */
export class LlmEventSummarizer extends BaseEventsSummarizer {
  readonly [LLM_EVENT_SUMMARIZER_SIGNATURE_SYMBOL] = true;

  private readonly llm: BaseLlm;
  private readonly promptTemplate: string;

  /**
   * Creates an {@link LlmEventSummarizer}.
   *
   * @param options Configuration providing the model and optional prompt
   *   template.
   */
  constructor(options: LlmEventSummarizerOptions) {
    super();
    if (
      typeof options !== 'object' ||
      options === null ||
      !isBaseLlm(options.llm)
    ) {
      throw new TypeError(
        'LlmEventSummarizer requires a BaseLlm instance in options.llm.',
      );
    }
    if (
      options.promptTemplate !== undefined &&
      typeof options.promptTemplate !== 'string'
    ) {
      throw new TypeError(
        'LlmEventSummarizer.promptTemplate must be a string when provided.',
      );
    }

    this.llm = options.llm;
    this.promptTemplate =
      options.promptTemplate && options.promptTemplate.length > 0
        ? options.promptTemplate
        : DEFAULT_PROMPT_TEMPLATE;
  }

  /**
   * Summarizes `events` with the configured LLM and returns a
   * {@link CompactedEvent} spanning from the first event's `startTime` (or
   * `timestamp` for raw events) to the last event's `endTime` (or `timestamp`
   * for raw events).
   *
   * @param events Events to summarize.
   * @param abortSignal Optional signal to cancel the model call.
   * @returns The compacted summary event, or `undefined` when `events` is
   *   empty, aborted, or the model returns an incomplete summary (for example
   *   one cut off at `MAX_TOKENS`) or no summary text.
   */
  override async maybeSummarizeEvents(
    events: readonly Event[],
    abortSignal?: AbortSignal,
  ): Promise<CompactedEvent | undefined> {
    if (events.length === 0 || abortSignal?.aborted) {
      return undefined;
    }

    const conversationHistory = formatEventsForPrompt(events);
    const prompt = this.promptTemplate.replaceAll(
      CONVERSATION_HISTORY_PLACEHOLDER,
      () => conversationHistory,
    );

    const llmRequest: LlmRequest = {
      model: this.llm.model,
      contents: [{role: 'user', parts: [{text: prompt}]}],
      toolsDict: Object.create(null),
      liveConnectConfig: {},
    };

    let summaryContent: Content | undefined;
    let usageMetadata: LlmResponse['usageMetadata'];
    let finishReason: LlmResponse['finishReason'];
    for await (const llmResponse of new Aclosing(
      this.llm.generateContentAsync(llmRequest, false, abortSignal),
    )) {
      if (abortSignal?.aborted) {
        return undefined;
      }
      if (llmResponse.content) {
        summaryContent = llmResponse.content;
        usageMetadata = llmResponse.usageMetadata;
        finishReason = llmResponse.finishReason;
        break;
      }
    }

    if (summaryContent === undefined || abortSignal?.aborted) {
      return undefined;
    }

    if (!isCompleteSummaryFinishReason(finishReason)) {
      logger.warn(
        `Discarding a summary that ended with finish reason ${finishReason}; keeping the uncompacted history.`,
      );
      return undefined;
    }

    const summaryParts = Array.isArray(summaryContent.parts)
      ? summaryContent.parts
      : [];
    const compactedContent = summaryParts
      .filter((part) => !part.thought && Boolean(part.text))
      .map((part) => part.text ?? '')
      .join('');
    if (compactedContent.trim().length === 0) {
      logger.warn(
        'Discarding a summary without text; keeping the uncompacted history.',
      );
      return undefined;
    }

    const firstEvent = events[0];
    const lastEvent = events[events.length - 1];
    const startTime =
      getCompactionStartTimestamp(firstEvent) ?? firstEvent.timestamp;
    const endTime = getCompactionEndTimestamp(lastEvent) ?? lastEvent.timestamp;

    return createCompactedEvent({
      author: 'user',
      invocationId: createNewEventId(),
      actions: createEventActions({
        compaction: {
          startTimestamp: startTime,
          endTimestamp: endTime,
          compactedContent: {
            ...summaryContent,
            role: 'model',
          },
        },
      }),
      startTime,
      endTime,
      compactedContent,
      ...(usageMetadata !== undefined ? {usageMetadata} : {}),
    });
  }
}
