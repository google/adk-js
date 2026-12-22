/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CitationMetadata,
  FinishReason,
  FunctionCall,
  GenerateContentResponse,
  GenerateContentResponsePromptFeedback,
  GenerateContentResponseUsageMetadata,
  GroundingMetadata,
  LogprobsResult,
  Part,
  PartialArg,
} from '@google/genai';
import {generateClientFunctionCallId} from '../events/event.js';
import {FeatureName, isFeatureEnabled} from '../features/feature_registry.js';
import {createLlmResponse, LlmResponse} from '../models/llm_response.js';
import {
  getValueByJsonPath,
  parseJsonPath,
  setValueByJsonPath,
  UNSAFE_PROPERTY_KEYS,
} from './json_path_tracker.js';

interface StreamingStrategy {
  processResponse(
    llmResponse: LlmResponse,
  ): AsyncGenerator<LlmResponse, void, void>;
  close(finishReason?: FinishReason): Part[] | undefined;
}

/**
 * Progressive strategy for SSE streaming mode: flushes parts as they arrive.
 */
class ProgressiveStrategy implements StreamingStrategy {
  private partsSequence: Part[] = [];
  private currentTextBuffer = '';
  private currentTextIsThought?: boolean;
  private currentTextThoughtSignature?: string;

  // For streaming function call arguments
  private currentFcName?: string;
  private currentFcArgs: Record<string, unknown> = {};
  private currentFcId?: string;
  private currentThoughtSignature?: string | Uint8Array;

  private flushTextBufferToSequence(): void {
    if (!this.currentTextBuffer) {
      return;
    }

    this.partsSequence.push(
      buildMergedTextPart(this.currentTextBuffer, {
        thought: this.currentTextIsThought,
        thoughtSignature: this.currentTextThoughtSignature,
      }),
    );

    this.currentTextBuffer = '';
    this.currentTextIsThought = undefined;
    this.currentTextThoughtSignature = undefined;
  }

  private getValueFromPartialArg(
    partialArg: PartialArg,
    jsonPath: string,
  ): [unknown, boolean] {
    let value: unknown = null;
    let hasValue = false;

    const stringValue = partialArg.stringValue;
    const numberValue = partialArg.numberValue;
    const boolValue = partialArg.boolValue;
    const nullValue = partialArg.nullValue;

    if (stringValue !== undefined) {
      const stringChunk = stringValue;
      hasValue = true;

      const pathParts = parseJsonPath(jsonPath);
      const [existingValue, found] = getValueByJsonPath(
        this.currentFcArgs,
        pathParts,
      );

      if (found && typeof existingValue === 'string') {
        value = existingValue + stringChunk;
      } else {
        value = stringChunk;
      }
    } else if (numberValue !== undefined) {
      value = numberValue;
      hasValue = true;
    } else if (boolValue !== undefined) {
      value = boolValue;
      hasValue = true;
    } else if (nullValue !== undefined) {
      value = null;
      hasValue = true;
    }

    return [value, hasValue];
  }

  private setValueByJsonPath(jsonPath: string, value: unknown): void {
    const pathParts = parseJsonPath(jsonPath);

    // Reject model-controlled paths that target prototype-chain properties,
    // which would otherwise pollute `Object.prototype` (e.g.
    // `$.__proto__.polluted`).
    if (
      pathParts.some(
        (part) => typeof part === 'string' && UNSAFE_PROPERTY_KEYS.has(part),
      )
    ) {
      return;
    }

    setValueByJsonPath(this.currentFcArgs, pathParts, value);
  }

  private flushFunctionCallToSequence(): void {
    if (this.currentFcName) {
      const fcPart: Part = {
        functionCall: {
          name: this.currentFcName,
          args: JSON.parse(JSON.stringify(this.currentFcArgs)),
          id: this.currentFcId ?? generateClientFunctionCallId(),
        } as FunctionCall,
      };

      if (this.currentThoughtSignature) {
        fcPart.thoughtSignature = this.currentThoughtSignature.toString();
      }

      this.partsSequence.push(fcPart);

      this.currentFcName = undefined;
      this.currentFcArgs = {};
      this.currentFcId = undefined;
      this.currentThoughtSignature = undefined;
    }
  }

  private processStreamingFunctionCall(fc: FunctionCall): void {
    if (fc.name) {
      this.currentFcName = fc.name;
    }
    if (fc.id) {
      this.currentFcId = fc.id;
    }

    for (const partialArg of fc.partialArgs || []) {
      const jsonPath = partialArg.jsonPath;
      if (!jsonPath) {
        continue;
      }

      const [value, hasValue] = this.getValueFromPartialArg(
        partialArg,
        jsonPath,
      );

      if (hasValue) {
        this.setValueByJsonPath(jsonPath, value);
      }
    }

    if (!fc.willContinue) {
      this.flushTextBufferToSequence();
      this.flushFunctionCallToSequence();
    }
  }

  private processFunctionCallPart(part: Part): void {
    const fc = part.functionCall as FunctionCall;
    if (!fc) {
      return;
    }

    if (fc.partialArgs || fc.willContinue) {
      if (!fc.id && !this.currentFcId) {
        fc.id = generateClientFunctionCallId();
      }

      if (part.thoughtSignature && !this.currentThoughtSignature) {
        this.currentThoughtSignature = part.thoughtSignature;
      }
      this.processStreamingFunctionCall(fc);
    } else {
      if (fc.name) {
        if (!fc.id) {
          fc.id = generateClientFunctionCallId();
        }
        this.flushTextBufferToSequence();
        this.partsSequence.push(part);
      }
    }
  }

  async *processResponse(
    llmResponse: LlmResponse,
  ): AsyncGenerator<LlmResponse, void, void> {
    const parts = llmResponse.content?.parts ?? [];
    for (const part of parts) {
      if (part.text) {
        const isThought = part.thought ?? false;
        if (this.currentTextBuffer && isThought !== this.currentTextIsThought) {
          this.flushTextBufferToSequence();
        }

        if (!this.currentTextBuffer) {
          this.currentTextIsThought = isThought;
        }
        this.currentTextBuffer += part.text;
        if (part.thoughtSignature && !this.currentTextThoughtSignature) {
          this.currentTextThoughtSignature = part.thoughtSignature;
        }
      } else if (part.functionCall) {
        this.processFunctionCallPart(part);
      } else {
        // Keep non-text and empty-text signature parts as separate entries so
        // progressive mode preserves exact part boundaries.
        this.flushTextBufferToSequence();
        this.partsSequence.push(part);
      }
    }

    if (shouldSuppressChunk(llmResponse, (part) => !hasContentPayload(part))) {
      return;
    }

    llmResponse.partial = true;
    yield llmResponse;
  }

  close(): Part[] | undefined {
    this.flushTextBufferToSequence();
    this.flushFunctionCallToSequence();

    const finalParts = this.partsSequence;
    if (finalParts.length === 0) {
      return undefined;
    }
    return finalParts;
  }
}

/**
 * Non-progressive strategy for SSE streaming mode: accumulates parts and flushes at boundaries.
 */
class NonProgressiveStrategy implements StreamingStrategy {
  private text = '';
  private thoughtText = '';
  private textThoughtSignature?: string;
  private thoughtTextSignature?: string;
  private bufferedParts: Part[] = [];
  // Gemini streams parallel function calls one per chunk and signs only the
  // first. They are held and emitted as one event so the session history keeps
  // them in a single model content, which is what the signature contract
  // expects. Emitting them one by one leaves later calls as unsigned turns.
  private functionCallParts: Part[] = [];
  // Drop a trailing signature-only STOP buffer after tool/code yields so
  // LlmAgent does not treat it as a final answer and stop the tool loop.
  private yieldedLoopContinuingResponse = false;

  private flushTextToBuffer(): void {
    if (this.thoughtText) {
      this.bufferedParts.push(
        buildMergedTextPart(this.thoughtText, {
          thought: true,
          thoughtSignature: this.thoughtTextSignature,
        }),
      );
    }
    if (this.text) {
      this.bufferedParts.push(
        buildMergedTextPart(this.text, {
          thoughtSignature: this.textThoughtSignature,
        }),
      );
    }
    this.thoughtText = '';
    this.text = '';
    this.thoughtTextSignature = undefined;
    this.textThoughtSignature = undefined;
  }

  private *flushFunctionCalls(
    llmResponse: LlmResponse,
  ): Generator<LlmResponse> {
    const parts = this.functionCallParts.splice(0);
    if (parts.length > 0) {
      this.yieldedLoopContinuingResponse = true;
      yield {
        content: {role: 'model', parts},
        usageMetadata: llmResponse.usageMetadata,
        modelVersion: llmResponse.modelVersion,
        partial: false,
      };
    }
  }

  private *flushOtherParts(
    llmResponse: LlmResponse,
    otherParts: Part[],
    startsWithInlineData: boolean,
  ): Generator<LlmResponse> {
    const nonTextParts = otherParts.splice(0);
    if (nonTextParts.length === 0) {
      return;
    }

    yield* this.flushFunctionCalls(llmResponse);
    // Audio interleaved with text keeps the text buffered, so the text is
    // delivered once in the final aggregate instead of being split around
    // each audio chunk.
    let outputParts = nonTextParts;
    const keepTextBuffered =
      startsWithInlineData &&
      Boolean(nonTextParts[0]?.inlineData) &&
      (Boolean(this.thoughtText || this.text) ||
        this.bufferedParts.some((part) => !isSignatureOnlyPart(part)));
    if (!keepTextBuffered) {
      this.flushTextToBuffer();
      const parts = this.bufferedParts.splice(0);
      if (parts.length > 0 && parts.every(isSignatureOnlyPart)) {
        outputParts = [...parts, ...nonTextParts];
      } else if (parts.length > 0) {
        yield {
          content: {role: 'model', parts},
          usageMetadata: llmResponse.usageMetadata,
          modelVersion: llmResponse.modelVersion,
          partial: false,
        };
      }
    }
    this.yieldedLoopContinuingResponse =
      nonTextParts.some(isLoopContinuingPart);
    yield {
      ...llmResponse,
      content: {role: llmResponse.content!.role, parts: outputParts},
      partial: false,
    };
  }

  async *processResponse(
    llmResponse: LlmResponse,
  ): AsyncGenerator<LlmResponse, void, void> {
    const parts = llmResponse.content?.parts;
    if (!parts?.length) {
      yield llmResponse;
      return;
    }

    const startsWithInlineData = Boolean(parts[0]?.inlineData);
    const otherParts: Part[] = [];
    let pendingTextParts: Part[] = [];
    let sawFunctionCallInChunk = false;

    for (const part of parts) {
      if (isSignatureOnlyPart(part)) {
        if (otherParts.length > 0) {
          otherParts.push(part);
        } else if (
          sawFunctionCallInChunk &&
          this.functionCallParts.length > 0
        ) {
          this.functionCallParts.push(part);
        } else {
          this.flushTextToBuffer();
          this.bufferedParts.push(part);
          pendingTextParts.push(part);
        }
        continue;
      }

      if (typeof part.text === 'string') {
        // Text after the calls ends the run of parallel calls. Empty text
        // does not.
        if (part.text) {
          yield* this.flushFunctionCalls(llmResponse);
        }
        if (part.thought) {
          this.thoughtText += part.text;
          if (part.thoughtSignature && !this.thoughtTextSignature) {
            this.thoughtTextSignature = part.thoughtSignature;
          }
        } else {
          this.text += part.text;
          if (part.thoughtSignature && !this.textThoughtSignature) {
            this.textThoughtSignature = part.thoughtSignature;
          }
        }
        pendingTextParts.push(part);
        continue;
      }

      if (part.functionCall) {
        if (!part.functionCall.id) {
          part.functionCall.id = generateClientFunctionCallId();
        }
        // Flush any preceding non-text parts in this chunk first so they are
        // never emitted after the function call.
        yield* this.flushOtherParts(
          llmResponse,
          otherParts,
          startsWithInlineData,
        );
        this.flushTextToBuffer();
        const buffered = this.bufferedParts.splice(0);
        if (buffered.length > 0 && buffered.every(isSignatureOnlyPart)) {
          this.functionCallParts.push(...buffered);
        } else if (buffered.length > 0) {
          yield {
            content: {role: 'model', parts: buffered},
            usageMetadata: llmResponse.usageMetadata,
            modelVersion: llmResponse.modelVersion,
            partial: false,
          };
        }
        pendingTextParts = [];
        this.functionCallParts.push(part);
        sawFunctionCallInChunk = true;
        continue;
      }

      otherParts.push(part);
    }

    if (otherParts.length > 0) {
      yield* this.flushOtherParts(
        llmResponse,
        otherParts,
        startsWithInlineData,
      );
      return;
    }

    if (
      pendingTextParts.length === 0 ||
      (!isErrorFinishReason(llmResponse.finishReason) &&
        pendingTextParts.every((p) => !hasContentPayload(p)))
    ) {
      return;
    }

    if (pendingTextParts.length === parts.length) {
      llmResponse.partial = true;
      yield llmResponse;
    } else {
      // Function calls are never yielded as partial events, since the agent
      // would execute them.
      yield {
        ...llmResponse,
        content: {
          role: llmResponse.content!.role,
          parts: pendingTextParts,
        },
        partial: true,
      };
    }
  }

  close(finishReason?: FinishReason): Part[] | undefined {
    this.flushTextToBuffer();
    const calls = this.functionCallParts.splice(0);
    const trailing = this.bufferedParts.splice(0);
    const hasLoopContinuing =
      this.yieldedLoopContinuingResponse || calls.some(isLoopContinuingPart);
    const dropTrailingSignatures =
      hasLoopContinuing &&
      !isErrorFinishReason(finishReason) &&
      trailing.length > 0 &&
      trailing.every(isSignatureOnlyPart);
    const parts = dropTrailingSignatures ? calls : [...calls, ...trailing];
    return parts.length > 0 ? parts : undefined;
  }
}

function mergeLogprobsResult(
  existing: LogprobsResult | undefined,
  incoming: LogprobsResult,
): LogprobsResult {
  const merged: LogprobsResult = existing ? {...existing} : {};
  if (incoming.chosenCandidates !== undefined) {
    merged.chosenCandidates = existing?.chosenCandidates
      ? [...existing.chosenCandidates, ...incoming.chosenCandidates]
      : [...incoming.chosenCandidates];
  }
  if (incoming.topCandidates !== undefined) {
    merged.topCandidates = existing?.topCandidates
      ? [...existing.topCandidates, ...incoming.topCandidates]
      : [...incoming.topCandidates];
  }
  if (incoming.logProbabilitySum !== undefined) {
    merged.logProbabilitySum =
      (existing?.logProbabilitySum ?? 0) + incoming.logProbabilitySum;
  }
  return merged;
}

/** Options for {@link GeminiStreamingResponseAggregator}. */
export interface GeminiStreamingResponseAggregatorOptions {
  /**
   * Whether to flush parts as they arrive. Defaults to the
   * PROGRESSIVE_SSE_STREAMING feature flag.
   */
  isProgressiveMode?: boolean;
}

/**
 * Aggregates partial Gemini streaming responses.
 *
 * It aggregates content from partial responses, and generates LlmResponses for
 * individual (partial) model responses, as well as for aggregated content.
 */
export class GeminiStreamingResponseAggregator {
  private usageMetadata?: GenerateContentResponseUsageMetadata;
  private groundingMetadata?: GroundingMetadata;
  private citationMetadata?: CitationMetadata;
  private lastAvgLogprobs?: number;
  private avgLogprobsWeightedSum = 0;
  private avgLogprobsTokenCount = 0;
  private hasUnweightedAvgLogprobs = false;
  private logprobsResult?: LogprobsResult;
  private modelVersion?: string;
  private response?: GenerateContentResponse;
  private finishReason?: FinishReason;
  private promptFeedback?: GenerateContentResponsePromptFeedback;

  private readonly strategy: StreamingStrategy;

  constructor({
    isProgressiveMode = isFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING),
  }: GeminiStreamingResponseAggregatorOptions = {}) {
    this.strategy = isProgressiveMode
      ? new ProgressiveStrategy()
      : new NonProgressiveStrategy();
  }

  private recordLogprobs(llmResponse: LlmResponse): void {
    if (llmResponse.avgLogprobs !== undefined) {
      this.lastAvgLogprobs = llmResponse.avgLogprobs;
      const tokenCount =
        llmResponse.logprobsResult?.chosenCandidates?.length ?? 0;
      if (tokenCount > 0) {
        this.avgLogprobsWeightedSum += llmResponse.avgLogprobs * tokenCount;
        this.avgLogprobsTokenCount += tokenCount;
      } else {
        this.hasUnweightedAvgLogprobs = true;
      }
    }
    if (llmResponse.logprobsResult !== undefined) {
      this.logprobsResult = mergeLogprobsResult(
        this.logprobsResult,
        llmResponse.logprobsResult,
      );
    }
  }

  async *processResponse(
    response: GenerateContentResponse,
  ): AsyncGenerator<LlmResponse, void, void> {
    const llmResponse = createLlmResponse(response);

    // A prompt block only applies when the response has no candidates, matching
    // createLlmResponse().
    if (response.candidates?.length) {
      this.promptFeedback = undefined;
    } else if (response.promptFeedback?.blockReason) {
      this.promptFeedback = response.promptFeedback;
    }

    // Suppress empty chunks that carry no meaningful content (e.g. trailing empty
    // STOP chunks or intermediate empty chunks) to avoid yielding empty events
    // that cause empty bubbles in UI, and to prevent premature agent termination
    // after tool calls. We only do this if it's not an error finish reason.
    if (shouldSuppressChunk(llmResponse, isEmptyContentPart)) {
      if (llmResponse.usageMetadata) {
        this.usageMetadata = llmResponse.usageMetadata;
      }
      if (llmResponse.groundingMetadata) {
        this.groundingMetadata = llmResponse.groundingMetadata;
      }
      if (llmResponse.citationMetadata) {
        this.citationMetadata = llmResponse.citationMetadata;
      }
      if (llmResponse.modelVersion) {
        this.modelVersion = llmResponse.modelVersion;
      }
      this.recordLogprobs(llmResponse);
      if (llmResponse.finishReason) {
        this.finishReason = llmResponse.finishReason;
      }
      return;
    }

    this.response = response;
    if (llmResponse.usageMetadata) {
      this.usageMetadata = llmResponse.usageMetadata;
    }
    if (llmResponse.groundingMetadata) {
      this.groundingMetadata = llmResponse.groundingMetadata;
    }
    if (llmResponse.citationMetadata) {
      this.citationMetadata = llmResponse.citationMetadata;
    }
    if (llmResponse.modelVersion) {
      this.modelVersion = llmResponse.modelVersion;
    }
    this.recordLogprobs(llmResponse);

    if (llmResponse.finishReason) {
      this.finishReason = llmResponse.finishReason;
    }

    yield* this.strategy.processResponse(llmResponse);
  }

  close(): LlmResponse | undefined {
    // Use the candidate from the last response that carried one. Gemini may
    // send a trailing empty chunk (no candidates) to signal stream end; we
    // must not discard accumulated parts in that case.
    const candidate = this.response?.candidates?.[0];
    const finishReason = this.finishReason ?? candidate?.finishReason;
    const finalParts = this.strategy.close(finishReason);
    const hasMetadata =
      this.usageMetadata !== undefined ||
      this.groundingMetadata !== undefined ||
      this.citationMetadata !== undefined ||
      this.lastAvgLogprobs !== undefined ||
      this.logprobsResult !== undefined;

    const hasErrorFinishReason = isErrorFinishReason(finishReason);
    const promptBlockFeedback = hasErrorFinishReason
      ? undefined
      : this.promptFeedback;

    if (!finalParts && !hasMetadata && !promptBlockFeedback) {
      return undefined;
    }

    const avgLogprobs =
      !this.hasUnweightedAvgLogprobs && this.avgLogprobsTokenCount > 0
        ? this.avgLogprobsWeightedSum / this.avgLogprobsTokenCount
        : this.lastAvgLogprobs;

    const errorCode = hasErrorFinishReason
      ? finishReason
      : promptBlockFeedback?.blockReason;
    const errorMessage = hasErrorFinishReason
      ? candidate?.finishMessage
      : promptBlockFeedback?.blockReasonMessage;

    return {
      // Only attach a model `content` when there are actual parts to emit. When
      // the turn accumulated no parts (e.g. a function call that was already
      // flushed, followed by a trailing STOP chunk that carries only usage
      // metadata) we still surface that trailing metadata, but MUST NOT emit
      // `content: { parts: [] }`. An empty-parts model turn corrupts the session
      // history: on the next request the Vertex AI backend rejects the whole
      // call with HTTP 400 "Unable to submit request because it must include at
      // least one parts field", which breaks multi-turn tool-using sessions
      // right after the first tool call (google/adk-js#21, #22).
      content: finalParts ? {role: 'model', parts: finalParts} : undefined,
      groundingMetadata: this.groundingMetadata,
      citationMetadata: this.citationMetadata,
      avgLogprobs,
      logprobsResult: this.logprobsResult,
      errorCode,
      errorMessage,
      usageMetadata: this.usageMetadata,
      finishReason: finishReason,
      modelVersion: this.modelVersion,
      partial: false,
    };
  }
}

function buildMergedTextPart(
  text: string,
  {thought, thoughtSignature}: {thought?: boolean; thoughtSignature?: string},
): Part {
  const part: Part = thought ? {text, thought: true} : {text};
  if (thoughtSignature) {
    part.thoughtSignature = thoughtSignature;
  }
  return part;
}

function isLoopContinuingPart(part: Part): boolean {
  return Boolean(
    part.functionCall ||
    part.functionResponse ||
    part.executableCode ||
    part.codeExecutionResult,
  );
}

function isErrorFinishReason(finishReason: FinishReason | undefined): boolean {
  return finishReason !== undefined && finishReason !== FinishReason.STOP;
}

function hasContentPayload(part: Part): boolean {
  return Boolean(
    part.functionCall ||
    part.functionResponse ||
    part.fileData ||
    part.inlineData ||
    part.executableCode ||
    part.codeExecutionResult ||
    part.text,
  );
}

function isSignatureOnlyPart(part: Part): boolean {
  return !hasContentPayload(part) && Boolean(part.thoughtSignature);
}

function shouldSuppressChunk(
  llmResponse: LlmResponse,
  isEmptyPart: (part: Part) => boolean,
): boolean {
  if (isErrorFinishReason(llmResponse.finishReason)) {
    return false;
  }
  return (llmResponse.content?.parts ?? []).every(isEmptyPart);
}

/**
 * Checks if a response part has no meaningful content (empty text, no tool
 * calls, no thought signature, etc.).
 */
export function isEmptyContentPart(part: Part): boolean {
  return !hasContentPayload(part) && !part.thoughtSignature;
}
