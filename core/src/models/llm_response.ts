/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CitationMetadata,
  Content,
  FinishReason,
  GenerateContentResponse,
  GenerateContentResponseUsageMetadata,
  GroundingMetadata,
  LiveServerGoAway,
  LiveServerSessionResumptionUpdate,
  LogprobsResult,
  Transcription,
} from '@google/genai';

import type {CacheMetadata} from './cache_metadata.js';

// BEGIN_GENERATED_CODE: LlmResponse
// Do not edit, code generation overwrites it.
/**
 * LLM response class that provides the first candidate response from the
 * model if available. Otherwise, returns error code and message.
 */
export interface LlmResponse {
  /**
   * The content of the response.
   */
  content?: Content;

  /**
   * The grounding metadata of the response.
   */
  groundingMetadata?: GroundingMetadata;

  /**
   * The citation metadata of the response.
   */
  citationMetadata?: CitationMetadata;

  /**
   * Indicates whether the text content is part of a unfinished text stream.
   * Only used for streaming mode and when the content is plain text.
   */
  partial?: boolean;

  /**
   * Indicates whether the response from the model is complete.
   * Only used for streaming mode.
   */
  turnComplete?: boolean;

  /**
   * Error code if the response is an error. Code varies by model.
   */
  errorCode?: string;

  /**
   * Error message if the response is an error.
   */
  errorMessage?: string;

  /**
   * Flag indicating that LLM was interrupted when generating the content.
   * Usually it's due to user interruption during a bidi streaming.
   */
  interrupted?: boolean;

  /**
   * The custom metadata of the LlmResponse.
   * An optional key-value pair to label an LlmResponse.
   * NOTE: the entire object must be JSON serializable.
   */
  customMetadata?: {[key: string]: unknown};

  /**
   * The usage metadata of the LlmResponse.
   */
  usageMetadata?: GenerateContentResponseUsageMetadata;

  /**
   * The finish reason of the response.
   */
  finishReason?: FinishReason;

  /**
   * The session resumption update of the LlmResponse
   */
  liveSessionResumptionUpdate?: LiveServerSessionResumptionUpdate;

  /**
   * Server-side signal that the live connection will be closed soon. The
   * caller should reconnect using the latest session resumption handle.
   */
  goAway?: LiveServerGoAway;

  /**
   * Audio transcription of user input.
   */
  inputTranscription?: Transcription;

  /**
   * Audio transcription of model output.
   */
  outputTranscription?: Transcription;
  // END_GENERATED_CODE: LlmResponse

  /**
   * The interaction ID returned by the model, if any.
   */
  interactionId?: string;

  /** The model version used to generate the response. */
  modelVersion?: string;

  /** The session ID of the Live session. */
  liveSessionId?: string;

  /** Number of prompt tokens written to the prompt cache for this response. */
  cacheCreationTokenCount?: number;

  /**
   * Average log probability of the generated tokens.
   */
  avgLogprobs?: number;

  /**
   * Detailed log probabilities for chosen and top candidate tokens.
   */
  logprobsResult?: LogprobsResult;

  /** Context cache metadata if caching was used for this response. */
  cacheMetadata?: CacheMetadata;
}

/**
 * Returns `usage` with initialPromptTokenCount as an own enumerable field when
 * it differs from promptTokenCount.
 *
 * @google/genai defines it as a non-enumerable getter, which spreading an
 * event or serializing it to JSON drops, and the summed promptTokenCount of a
 * resumed generation overstates the request size. The getter falls back to
 * promptTokenCount for every other response, where copying it would only add
 * a redundant field to serialized events.
 */
function withOwnInitialPromptTokenCount(
  usage: GenerateContentResponseUsageMetadata | undefined,
): GenerateContentResponseUsageMetadata | undefined {
  const initialPromptTokenCount = usage?.initialPromptTokenCount;
  if (
    !usage ||
    initialPromptTokenCount === undefined ||
    initialPromptTokenCount === usage.promptTokenCount ||
    Object.prototype.propertyIsEnumerable.call(usage, 'initialPromptTokenCount')
  ) {
    return usage;
  }
  return {...usage, initialPromptTokenCount};
}

/**
 * Creates an LlmResponse from a GenerateContentResponse.
 *
 * @param response The GenerateContentResponse to create the
 *   LlmResponse from.
 * @returns The LlmResponse.
 */
export function createLlmResponse(
  response: GenerateContentResponse,
): LlmResponse {
  const usageMetadata = withOwnInitialPromptTokenCount(response.usageMetadata);
  const modelVersion = response.modelVersion;

  if (response.candidates && response.candidates.length > 0) {
    const candidate = response.candidates[0];
    if (
      (candidate.content?.parts && candidate.content.parts.length > 0) ||
      candidate.finishReason === FinishReason.STOP
    ) {
      return {
        content: candidate.content,
        groundingMetadata: candidate.groundingMetadata,
        citationMetadata: candidate.citationMetadata,
        usageMetadata: usageMetadata,
        finishReason: candidate.finishReason,
        avgLogprobs: candidate.avgLogprobs,
        logprobsResult: candidate.logprobsResult,
        modelVersion,
      };
    }

    return {
      errorCode: candidate.finishReason,
      errorMessage: candidate.finishMessage,
      usageMetadata: usageMetadata,
      citationMetadata: candidate.citationMetadata,
      finishReason: candidate.finishReason,
      avgLogprobs: candidate.avgLogprobs,
      logprobsResult: candidate.logprobsResult,
      modelVersion,
    };
  }

  if (response.promptFeedback) {
    return {
      errorCode: response.promptFeedback.blockReason,
      errorMessage: response.promptFeedback.blockReasonMessage,
      usageMetadata: usageMetadata,
      modelVersion,
    };
  }

  // The ultimate fallback for an unknown error state
  return {
    errorCode: 'UNKNOWN_ERROR',
    errorMessage: 'Unknown error.',
    usageMetadata: usageMetadata,
    modelVersion,
  };
}
