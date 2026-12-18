/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {getTrackingHeaders} from '../utils/client_labels.js';

import {BaseLlmConnection} from './base_llm_connection.js';
import {lastNonTransientContent, type LlmRequest} from './llm_request.js';
import {LlmResponse} from './llm_response.js';

/**
 * A unique symbol to identify BaseLlm classes.
 * Defined once and shared by all BaseLlm instances.
 */
const BASE_MODEL_SYMBOL = Symbol.for('google.adk.baseModel');

/**
 * Type guard to check if an object is an instance of BaseLlm.
 * @param obj The object to check.
 * @returns True if the object is an instance of BaseLlm, false otherwise.
 */
export function isBaseLlm(obj: unknown): obj is BaseLlm {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BASE_MODEL_SYMBOL in obj &&
    obj[BASE_MODEL_SYMBOL] === true
  );
}

/**
 * The BaseLLM class.
 */
export abstract class BaseLlm {
  /**
   * A unique symbol to identify BaseLlm classes.
   */
  readonly [BASE_MODEL_SYMBOL] = true;

  readonly model: string;

  /**
   * Creates an instance of BaseLLM.
   * @param params The parameters for creating a BaseLlm instance.
   * @param params.model The name of the LLM, e.g. gemini-2.5-flash or
   *     gemini-2.5-pro.
   */
  constructor({model}: {model: string}) {
    this.model = model;
  }

  /**
   * List of supported models in regex for LlmRegistry.
   */
  static readonly supportedModels: Array<string | RegExp> = [];

  /**
   * Generates content for a single model turn.
   *
   * This method handles Server-Sent Events (SSE) streaming for unidirectional
   * content generation. For bidirectional streaming (such as the Gemini Live
   * API), use `connect()` instead.
   *
   * **Non-streaming mode (`stream = false`):**
   * Yields one {@link LlmResponse} containing the complete model output (text,
   * function calls, inline data, and so on) with `partial: false` or unset.
   *
   * **Streaming mode (`stream = true`):**
   * Yields incremental {@link LlmResponse} chunks with `partial: true` as
   * tokens arrive (text, function calls, binary `inlineData`, or thoughts when
   * `thinkingConfig` is enabled), followed by a final aggregated
   * {@link LlmResponse} with `partial: false` matching the non-streaming output.
   * Consecutive text parts of the same kind (thought or non-thought) should
   * merge without a separator, though callers must not rely on consolidation.
   *
   * Examples:
   * 1. Simple text streaming:
   *    - `{partial: true, content: {parts: [{text: 'The weather'}]}}`
   *    - `{partial: true, content: {parts: [{text: ' in Tokyo is'}]}}`
   *    - `{partial: true, content: {parts: [{text: ' sunny.'}]}}`
   *    - `{partial: false, content: {parts: [{text: 'The weather in Tokyo is sunny.'}]}}`
   * 2. Text and function call:
   *    - `{partial: true, content: {parts: [{text: 'Let me check...'}]}}`
   *    - `{partial: true, content: {parts: [{functionCall: {name: 'getWeather', ...}}]}}`
   *    - `{partial: false, content: {parts: [{text: 'Let me check...'}, {functionCall: {name: 'getWeather', ...}}]}}`
   * 3. Parallel function calls across chunks:
   *    - `{partial: true, content: {parts: [{text: 'Checking both cities...'}]}}`
   *    - `{partial: true, content: {parts: [{functionCall: {name: 'getWeather', args: {city: 'Tokyo'}}}]}}`
   *    - `{partial: true, content: {parts: [{functionCall: {name: 'getWeather', args: {city: 'NYC'}}}]}}`
   *    - `{partial: false, content: {parts: [{text: 'Checking both cities...'}, {functionCall: {name: 'getWeather', args: {city: 'Tokyo'}}}, {functionCall: {name: 'getWeather', args: {city: 'NYC'}}}]}}`
   * 4. Text interleaved with binary `inlineData` (text parts before and after
   *    binary data merge separately):
   *    - `{partial: true, content: {parts: [{text: 'Here is an image.'}]}}`
   *    - `{partial: true, content: {parts: [{text: '\n'}]}}`
   *    - `{partial: true, content: {parts: [{inlineData: {mimeType: 'image/png', data: '...'}}]}}`
   *    - `{partial: true, content: {parts: [{text: 'It shows a dog'}]}}`
   *    - `{partial: true, content: {parts: [{text: ' running.'}]}}`
   *    - `{partial: false, content: {parts: [{text: 'Here is an image.\n'}, {inlineData: {mimeType: 'image/png', data: '...'}}, {text: 'It shows a dog running.'}]}}`
   * 5. Text with thinking (`thinkingConfig` enabled; consecutive parts of the
   *    same kind merge into one thought part and one text part):
   *    - `{partial: true, content: {parts: [{text: 'Let me analyze...', thought: true}]}}`
   *    - `{partial: true, content: {parts: [{text: 'The user wants...', thought: true}]}}`
   *    - `{partial: true, content: {parts: [{text: 'Based on my analysis,'}]}}`
   *    - `{partial: true, content: {parts: [{text: ' the answer is 42.'}]}}`
   *    - `{partial: false, content: {parts: [{text: 'Let me analyze...The user wants...', thought: true}, {text: 'Based on my analysis, the answer is 42.'}]}}`
   *
   * @param llmRequest The request to send to the LLM.
   * @param stream Whether to enable SSE streaming mode. Defaults to `false`.
   * @param abortSignal Optional signal to cancel the model call.
   * @returns An `AsyncGenerator` yielding {@link LlmResponse} objects for one
   *     logical model turn.
   */
  abstract generateContentAsync(
    llmRequest: LlmRequest,
    stream?: boolean,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void>;

  /**
   * Creates a live connection to the LLM.
   *
   * @param llmRequest LlmRequest, the request to send to the LLM.
   * @return A live connection to the LLM.
   */
  abstract connect(llmRequest: LlmRequest): Promise<BaseLlmConnection>;

  protected get trackingHeaders(): Record<string, string> {
    return getTrackingHeaders();
  }

  /**
   * Appends a user content, so that model can continue to output.
   *
   * @param llmRequest LlmRequest, the request to send to the LLM.
   */
  maybeAppendUserContent(llmRequest: LlmRequest): void {
    const lastContent = lastNonTransientContent(llmRequest);
    if (!lastContent) {
      llmRequest.contents.push({
        role: 'user',
        parts: [
          {
            text: 'Handle the requests as specified in the System Instruction.',
          },
        ],
      });
      return;
    }

    if (
      lastContent.role !== 'user' ||
      llmRequest.contents[llmRequest.contents.length - 1]?.role !== 'user'
    ) {
      llmRequest.contents.push({
        role: 'user',
        parts: [
          {
            text: 'Continue processing previous requests as instructed. Exit or provide a summary if no more outputs are needed.',
          },
        ],
      });
    }
  }
}
