/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Content,
  type GenerateContentResponseUsageMetadata,
  GroundingMetadata,
  LiveServerMessage,
  Part,
  type UsageMetadata,
} from '@google/genai';
import {LlmResponse} from '../models/llm_response.js';
import {isGemini3xLive} from './model_name.js';

type LiveUsageMetadata = UsageMetadata &
  Pick<
    GenerateContentResponseUsageMetadata,
    'candidatesTokenCount' | 'candidatesTokensDetails'
  >;

/**
 * Converts Live API `UsageMetadata` into `GenerateContentResponseUsageMetadata`,
 * mapping `responseTokenCount` and `responseTokensDetails` to
 * `candidatesTokenCount` and `candidatesTokensDetails` while preserving
 * pre-populated candidate token fields when response token fields are absent.
 */
function toGenerateContentUsageMetadata(
  usageMetadata: LiveUsageMetadata,
): GenerateContentResponseUsageMetadata {
  const {responseTokenCount, responseTokensDetails, ...rest} = usageMetadata;
  const candidatesTokenCount = responseTokenCount ?? rest.candidatesTokenCount;
  const candidatesTokensDetails =
    responseTokensDetails ?? rest.candidatesTokensDetails;
  return {
    ...rest,
    ...(candidatesTokenCount !== undefined ? {candidatesTokenCount} : {}),
    ...(candidatesTokensDetails !== undefined ? {candidatesTokensDetails} : {}),
  };
}

/**
 * Aggregator and mapper for Gemini Live WebSocket server messages.
 *
 * Translates incoming raw WebSocket server messages (push stream) into unified
 * agent-consumable LlmResponse objects (pull stream), managing transcription buffers,
 * grounding metadata, text segments, and tool calls.
 */
export class LiveResponseAggregator {
  private text = '';
  private isThought = false;
  private toolCallParts: Part[] = [];
  private pendingGroundingMetadata: GroundingMetadata | undefined = undefined;
  private inputTranscriptionText = '';
  private outputTranscriptionText = '';

  constructor(private readonly modelVersion?: string) {}

  *processMessage(
    message: LiveServerMessage,
  ): Generator<LlmResponse, void, void> {
    if (message.usageMetadata) {
      yield {
        usageMetadata: toGenerateContentUsageMetadata(message.usageMetadata),
        ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
      };
    }

    if (message.serverContent) {
      const serverContent = message.serverContent;
      const content = serverContent.modelTurn;

      if (serverContent.groundingMetadata) {
        this.pendingGroundingMetadata = serverContent.groundingMetadata;
      }

      // Standalone groundingMetadata event (when content is empty)
      if (
        !(content && content.parts) &&
        serverContent.groundingMetadata &&
        !serverContent.turnComplete
      ) {
        yield {
          groundingMetadata: serverContent.groundingMetadata,
          ...(serverContent.interrupted !== undefined
            ? {interrupted: serverContent.interrupted}
            : {}),
          ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
        };
      }

      if (content && content.parts) {
        const hasText = content.parts.some((p) => Boolean(p.text));
        const hasInlineData = content.parts.some((p) => Boolean(p.inlineData));
        const functionCallParts = content.parts.filter((p) =>
          Boolean(p.functionCall),
        );
        const partialGroundingMetadata = !serverContent.turnComplete
          ? serverContent.groundingMetadata
          : undefined;

        if (hasText && functionCallParts.length > 0) {
          const primaryParts = content.parts.filter((p) => !p.functionCall);
          yield* this.accumulateTextParts(primaryParts);
          yield this.buildModelTurnResponse({
            content: {...content, parts: primaryParts},
            interrupted: serverContent.interrupted,
            groundingMetadata: partialGroundingMetadata,
            partial: true,
          });
          yield* this.flushPendingText();
          yield this.buildModelTurnResponse({
            content: {...content, parts: functionCallParts},
            interrupted: serverContent.interrupted,
          });
        } else {
          yield* this.accumulateTextParts(content.parts);
          // Don't yield the merged text event when receiving audio data.
          if (this.text && !hasText && !hasInlineData) {
            yield* this.flushPendingText();
          }
          yield this.buildModelTurnResponse({
            content,
            interrupted: serverContent.interrupted,
            groundingMetadata: partialGroundingMetadata,
            partial: hasText ? true : undefined,
          });
        }
      }

      if (serverContent.inputTranscription) {
        // Gemini 3.x Live sends one final input transcription instead of a
        // stream of partials, so emit it directly rather than buffering.
        const isGemini3x = isGemini3xLive(this.modelVersion);
        const {text, finished} = serverContent.inputTranscription;
        if (text) {
          if (!isGemini3x) {
            this.inputTranscriptionText += text;
          }
          yield {
            inputTranscription: {text, finished: isGemini3x},
            partial: !isGemini3x,
            ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
          };
        }
        if (finished && !isGemini3x) {
          yield {
            inputTranscription: {
              text: this.inputTranscriptionText,
              finished: true,
            },
            partial: false,
            ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
          };
          this.inputTranscriptionText = '';
        }
      }

      if (serverContent.outputTranscription) {
        if (serverContent.outputTranscription.text) {
          this.outputTranscriptionText +=
            serverContent.outputTranscription.text;
          yield {
            outputTranscription: {
              text: serverContent.outputTranscription.text,
              finished: false,
            },
            partial: true,
            ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
          };
        }
        if (serverContent.outputTranscription.finished) {
          yield {
            outputTranscription: {
              text: this.outputTranscriptionText,
              finished: true,
            },
            partial: false,
            ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
          };
          this.outputTranscriptionText = '';
        }
      }

      if (
        serverContent.interrupted ||
        serverContent.turnComplete ||
        serverContent.generationComplete
      ) {
        if (this.inputTranscriptionText) {
          yield {
            inputTranscription: {
              text: this.inputTranscriptionText,
              finished: true,
            },
            partial: false,
            ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
          };
          this.inputTranscriptionText = '';
        }
        if (this.outputTranscriptionText) {
          yield {
            outputTranscription: {
              text: this.outputTranscriptionText,
              finished: true,
            },
            partial: false,
            ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
          };
          this.outputTranscriptionText = '';
        }
      }

      if (serverContent.turnComplete) {
        yield* this.flushPendingText();
        if (this.toolCallParts.length > 0) {
          yield {
            content: {role: 'model', parts: this.toolCallParts},
            ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
          };
          this.toolCallParts = [];
        }
        const finalResponse: LlmResponse = {
          turnComplete: true,
          ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
        };
        if (serverContent.interrupted !== undefined) {
          finalResponse.interrupted = serverContent.interrupted;
        }
        const finalGrounding =
          serverContent.groundingMetadata || this.pendingGroundingMetadata;
        if (finalGrounding !== undefined && finalGrounding !== null) {
          finalResponse.groundingMetadata = finalGrounding;
        }
        this.pendingGroundingMetadata = undefined;
        yield finalResponse;
      }

      if (serverContent.interrupted) {
        yield* this.flushPendingText();
        yield {
          interrupted: serverContent.interrupted,
          ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
        };
      }
    }

    if (message.toolCall) {
      yield* this.flushPendingText();
      if (message.toolCall.functionCalls) {
        this.toolCallParts.push(
          ...message.toolCall.functionCalls.map((fc) => ({
            functionCall: fc,
          })),
        );
      }

      const isGemini3x = isGemini3xLive(this.modelVersion);
      if (isGemini3x && this.toolCallParts.length > 0) {
        yield {
          content: {role: 'model', parts: this.toolCallParts},
          ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
        };
        this.toolCallParts = [];
      }
    }

    if (message.sessionResumptionUpdate) {
      yield {
        liveSessionResumptionUpdate: message.sessionResumptionUpdate,
        ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
      };
    }

    if (message.goAway) {
      yield {
        goAway: message.goAway,
        ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
      };
    }
  }

  /**
   * Flushes any remaining aggregated components when the connection is closed.
   */
  *close(): Generator<LlmResponse, void, void> {
    if (this.toolCallParts.length > 0) {
      yield {
        content: {role: 'model', parts: this.toolCallParts},
        ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
      };
      this.toolCallParts = [];
    }
  }

  private *accumulateTextParts(
    parts: Part[],
  ): Generator<LlmResponse, void, void> {
    for (const part of parts) {
      if (part.text) {
        const currentIsThought = !!part.thought;
        if (this.text && currentIsThought !== this.isThought) {
          yield this.buildFullTextResponse(this.text, this.isThought);
          this.text = '';
          this.isThought = false;
        }
        this.text += part.text;
        this.isThought = currentIsThought;
      }
    }
  }

  private *flushPendingText(): Generator<LlmResponse, void, void> {
    if (!this.text) {
      return;
    }
    yield this.buildFullTextResponse(
      this.text,
      this.isThought,
      this.pendingGroundingMetadata,
    );
    this.text = '';
    this.isThought = false;
    this.pendingGroundingMetadata = undefined;
  }

  private buildModelTurnResponse({
    content,
    interrupted,
    groundingMetadata,
    partial,
  }: {
    content: Content;
    interrupted?: boolean;
    groundingMetadata?: GroundingMetadata;
    partial?: boolean;
  }): LlmResponse {
    return {
      content,
      ...(partial !== undefined ? {partial} : {}),
      ...(interrupted !== undefined ? {interrupted} : {}),
      ...(groundingMetadata !== undefined && groundingMetadata !== null
        ? {groundingMetadata}
        : {}),
      ...(this.modelVersion ? {modelVersion: this.modelVersion} : {}),
    };
  }

  private buildFullTextResponse(
    text: string,
    isThought: boolean,
    groundingMetadata?: GroundingMetadata,
  ): LlmResponse {
    const part: Part = {text};
    if (isThought) {
      part.thought = true;
    }
    const response: LlmResponse = {
      content: {
        role: 'model',
        parts: [part],
      },
      partial: false,
    };
    if (groundingMetadata !== undefined && groundingMetadata !== null) {
      response.groundingMetadata = groundingMetadata;
    }
    if (this.modelVersion) {
      response.modelVersion = this.modelVersion;
    }
    return response;
  }
}
