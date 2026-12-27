/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Anthropic} from '@anthropic-ai/sdk';
import type {AnthropicVertex} from '@anthropic-ai/vertex-sdk';
import {
  BaseLlm,
  type BaseLlmConnection,
  type LlmRequest,
  type LlmResponse,
  logger,
} from '@google/adk';
import {
  isTransientUserContent,
  JsonPathTracker,
  resolveCacheConfig,
} from '@google/adk/internal';
import {
  FunctionCallingConfigMode,
  type Part,
  type PartialArg,
} from '@google/genai';

import {
  type AnthropicUsageLike,
  applyCacheBreakpoints,
  buildAnthropicThinkingParam,
  buildFinalAnthropicResponse,
  collectFunctionDeclarations,
  contentToMessageParam,
  createAnthropicClient,
  createDirectAnthropicClient,
  extractNumericUsageCounts,
  extractSystemInstructionText,
  functionDeclarationToToolParam,
  isTruncatingStopReason,
  messageToGenerateContentResponse,
  parseToolUseArgsJson,
  REFUSED_TOOL_USE_ERROR_MESSAGE,
  ToolUseIdSanitizer,
} from './anthropic_utils.js';

/**
 * Legacy default maximum number of output tokens requested from Claude.
 *
 * @deprecated Configure {@link ClaudeParams.maxTokens} or
 *     `llmRequest.config.maxOutputTokens` instead. `Claude` defaults to `8192`
 *     output tokens.
 */
export const MAX_TOKEN = 1024;

const DEFAULT_MAX_TOKENS = 8192;
const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5-5';
const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-4-6@default';

interface BuildAnthropicRequestParamsOptions {
  llmRequest: LlmRequest;
  defaultModel: string;
  defaultMaxTokens: number;
}

interface TextAccumulator {
  text: string;
  emitted: boolean;
}

interface ThinkingAccumulator {
  thinking: string;
  signature: string;
}

interface ToolUseAccumulator {
  id: string;
  name: string;
  argsJson: string;
  tracker?: JsonPathTracker;
}

type AnthropicStreamLike = AsyncIterable<Anthropic.RawMessageStreamEvent> & {
  controller?: {abort?: () => void};
};

interface GenerateContentStreamingOptions {
  client: Anthropic | AnthropicVertex;
  requestParams: Anthropic.MessageCreateParamsNonStreaming;
  requestOptions?: Anthropic.RequestOptions;
  abortSignal?: AbortSignal;
}

function buildAnthropicRequestParams({
  llmRequest,
  defaultModel,
  defaultMaxTokens,
}: BuildAnthropicRequestParamsOptions): Anthropic.MessageCreateParamsNonStreaming {
  const sanitizer = new ToolUseIdSanitizer();
  let messages: Anthropic.MessageParam[] = [];
  let firstTransientMessageIndex: number | undefined;
  for (const content of llmRequest.contents ?? []) {
    const message = contentToMessageParam(content, sanitizer);
    if (message.content.length === 0) {
      continue;
    }
    if (
      firstTransientMessageIndex === undefined &&
      isTransientUserContent(llmRequest, content)
    ) {
      firstTransientMessageIndex = messages.length;
    }
    messages.push(message);
  }
  const functionDeclarations = collectFunctionDeclarations(llmRequest);
  let tools: Anthropic.Tool[] | undefined =
    functionDeclarations.length > 0
      ? functionDeclarations.map(functionDeclarationToToolParam)
      : undefined;
  const extractedSystem = extractSystemInstructionText(llmRequest);
  let system: string | Anthropic.TextBlockParam[] | undefined = extractedSystem
    ? extractedSystem
    : undefined;

  const cacheConfig = resolveCacheConfig(llmRequest);
  if (cacheConfig !== undefined) {
    const cacheEnd = firstTransientMessageIndex ?? messages.length;
    const uncachedTail = messages.slice(cacheEnd);
    ({system, messages, tools} = applyCacheBreakpoints({
      cacheConfig,
      system,
      messages: messages.slice(0, cacheEnd),
      tools,
    }));
    if (uncachedTail.length > 0) {
      messages = [...messages, ...uncachedTail];
    }
  }

  let toolChoice: Anthropic.ToolChoice | undefined;
  if (tools?.length) {
    const mode = llmRequest.config?.toolConfig?.functionCallingConfig?.mode;
    toolChoice =
      mode === FunctionCallingConfigMode.NONE ? {type: 'none'} : {type: 'auto'};
  }
  const thinking = buildAnthropicThinkingParam(llmRequest.config);

  return {
    model: llmRequest.model ?? defaultModel,
    system,
    messages,
    tools,
    tool_choice: toolChoice,
    ...(thinking ? {thinking} : {}),
    max_tokens: llmRequest.config?.maxOutputTokens ?? defaultMaxTokens,
  };
}

async function* generateContentStreaming({
  client,
  requestParams,
  requestOptions,
  abortSignal,
}: GenerateContentStreamingOptions): AsyncGenerator<LlmResponse, void> {
  const streamingParams: Anthropic.MessageCreateParamsStreaming = {
    ...requestParams,
    stream: true,
  };
  const rawStream: AnthropicStreamLike = await client.messages.create(
    streamingParams,
    requestOptions,
  );

  const textBlocks = new Map<number, TextAccumulator>();
  const thinkingBlocks = new Map<number, ThinkingAccumulator>();
  const redactedThinkingBlocks = new Map<number, string>();
  const toolUseBlocks = new Map<number, ToolUseAccumulator>();

  let uncachedInputTokens: number | undefined;
  let outputTokens = 0;
  let thinkingTokens: number | undefined;
  let cachedInputTokens: number | undefined;
  let cacheCreationTokens: number | undefined;
  let stopReason: Anthropic.StopReason | string | null | undefined;
  let modelVersion: string | undefined;
  let maxSeenBlockIndex = -1;
  let sawMessageStop = false;
  let streamDone = false;

  try {
    for await (const event of rawStream) {
      if (abortSignal?.aborted) {
        return;
      }

      switch (event.type) {
        case 'message_start': {
          const counts = extractNumericUsageCounts(event.message.usage);
          uncachedInputTokens = counts.uncachedInputTokens;
          outputTokens = counts.outputTokens;
          const startThinkingTokens =
            event.message.usage?.output_tokens_details?.thinking_tokens;
          thinkingTokens =
            typeof startThinkingTokens === 'number'
              ? startThinkingTokens
              : undefined;
          cachedInputTokens = counts.cachedInputTokens;
          cacheCreationTokens = counts.cacheCreationTokens;
          if (event.message.model) {
            modelVersion = event.message.model;
          }
          break;
        }
        case 'content_block_start': {
          maxSeenBlockIndex = Math.max(maxSeenBlockIndex, event.index);
          const block = event.content_block;
          switch (block.type) {
            case 'thinking': {
              thinkingBlocks.set(event.index, {
                thinking: block.thinking,
                signature: block.signature,
              });
              if (block.thinking) {
                yield {
                  partial: true,
                  content: {
                    role: 'model',
                    parts: [{text: block.thinking, thought: true}],
                  },
                  ...(modelVersion ? {modelVersion} : {}),
                };
              }
              break;
            }
            case 'redacted_thinking': {
              redactedThinkingBlocks.set(event.index, block.data);
              break;
            }
            case 'text': {
              const hasVisibleText = block.text.trim().length > 0;
              textBlocks.set(event.index, {
                text: block.text,
                emitted: hasVisibleText,
              });
              if (hasVisibleText) {
                yield {
                  partial: true,
                  content: {
                    role: 'model',
                    parts: [{text: block.text}],
                  },
                  ...(modelVersion ? {modelVersion} : {}),
                };
              }
              break;
            }
            case 'tool_use': {
              toolUseBlocks.set(event.index, {
                id: block.id,
                name: block.name,
                argsJson: '',
              });
              yield {
                partial: true,
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        id: block.id,
                        name: block.name,
                        willContinue: true,
                      },
                    },
                  ],
                },
                modelVersion: modelVersion ?? requestParams.model,
              };
              break;
            }
            default:
              // Server-side tool blocks are not surfaced as client tool calls.
              break;
          }
          break;
        }
        case 'content_block_delta': {
          maxSeenBlockIndex = Math.max(maxSeenBlockIndex, event.index);
          const delta = event.delta;
          switch (delta.type) {
            case 'thinking_delta': {
              const acc = thinkingBlocks.get(event.index);
              if (acc) {
                acc.thinking += delta.thinking;
              } else {
                thinkingBlocks.set(event.index, {
                  thinking: delta.thinking,
                  signature: '',
                });
              }
              if (delta.thinking) {
                yield {
                  partial: true,
                  content: {
                    role: 'model',
                    parts: [{text: delta.thinking, thought: true}],
                  },
                  ...(modelVersion ? {modelVersion} : {}),
                };
              }
              break;
            }
            case 'signature_delta': {
              const acc = thinkingBlocks.get(event.index);
              if (acc) {
                acc.signature += delta.signature;
              } else {
                thinkingBlocks.set(event.index, {
                  thinking: '',
                  signature: delta.signature,
                });
              }
              break;
            }
            case 'text_delta': {
              let acc = textBlocks.get(event.index);
              if (!acc) {
                acc = {text: '', emitted: false};
                textBlocks.set(event.index, acc);
              }
              acc.text += delta.text;
              if (acc.emitted) {
                if (delta.text) {
                  yield {
                    partial: true,
                    content: {
                      role: 'model',
                      parts: [{text: delta.text}],
                    },
                    ...(modelVersion ? {modelVersion} : {}),
                  };
                }
              } else if (acc.text.trim().length > 0) {
                acc.emitted = true;
                yield {
                  partial: true,
                  content: {
                    role: 'model',
                    parts: [{text: acc.text}],
                  },
                  ...(modelVersion ? {modelVersion} : {}),
                };
              }
              break;
            }
            case 'input_json_delta': {
              const acc = toolUseBlocks.get(event.index);
              if (acc) {
                acc.argsJson += delta.partial_json;
                let partialArgs: PartialArg[] | undefined;
                if (delta.partial_json) {
                  acc.tracker ??= new JsonPathTracker();
                  const diffs = acc.tracker.handleChunk(delta.partial_json);
                  if (diffs.length > 0) {
                    partialArgs = diffs;
                  }
                }
                yield {
                  partial: true,
                  content: {
                    role: 'model',
                    parts: [
                      {
                        functionCall: {
                          id: acc.id,
                          name: acc.name,
                          ...(partialArgs ? {partialArgs} : {}),
                          willContinue: true,
                        },
                      },
                    ],
                  },
                  modelVersion: modelVersion ?? requestParams.model,
                };
              }
              break;
            }
            default:
              break;
          }
          break;
        }
        case 'content_block_stop': {
          maxSeenBlockIndex = Math.max(maxSeenBlockIndex, event.index);
          break;
        }
        case 'message_delta': {
          if (event.usage) {
            const counts = extractNumericUsageCounts(event.usage);
            if (typeof event.usage.output_tokens === 'number') {
              outputTokens = counts.outputTokens;
            }
            const deltaThinkingTokens =
              event.usage.output_tokens_details?.thinking_tokens;
            if (typeof deltaThinkingTokens === 'number') {
              thinkingTokens = deltaThinkingTokens;
            }
            if (counts.uncachedInputTokens !== undefined) {
              uncachedInputTokens = counts.uncachedInputTokens;
            }
            if (counts.cachedInputTokens !== undefined) {
              cachedInputTokens = counts.cachedInputTokens;
            }
            if (counts.cacheCreationTokens !== undefined) {
              cacheCreationTokens = counts.cacheCreationTokens;
            }
          }
          if (event.delta?.stop_reason) {
            stopReason = event.delta.stop_reason;
          }
          break;
        }
        case 'message_stop': {
          sawMessageStop = true;
          break;
        }
        default:
          break;
      }
    }
    if (!abortSignal?.aborted) {
      streamDone = true;
    }
  } finally {
    if (!streamDone) {
      rawStream.controller?.abort?.();
    }
  }

  // @anthropic-ai/sdk catches AbortError inside fromSSEResponse and returns
  // cleanly rather than throwing, so exit before parsing incomplete tool JSON.
  if (abortSignal?.aborted) {
    return;
  }

  const allIndices = Array.from(
    new Set<number>([
      ...thinkingBlocks.keys(),
      ...redactedThinkingBlocks.keys(),
      ...textBlocks.keys(),
      ...toolUseBlocks.keys(),
    ]),
  ).sort((a, b) => a - b);

  const isTruncated = isTruncatingStopReason(stopReason);
  const lastBlockIsToolUse =
    maxSeenBlockIndex >= 0 && toolUseBlocks.has(maxSeenBlockIndex);
  const hadTruncatedToolUse = isTruncated && lastBlockIsToolUse;
  const isUnexpectedEof = !sawMessageStop && !stopReason;
  const isRefusal = stopReason === 'refusal';
  const omitToolUse = hadTruncatedToolUse || isUnexpectedEof || isRefusal;

  let streamErrorMessage: string | undefined;
  if (isUnexpectedEof) {
    streamErrorMessage =
      toolUseBlocks.size > 0
        ? 'The stream ended unexpectedly before completion, so tool calls were not returned.'
        : 'The stream ended unexpectedly before completion.';
  } else if (isRefusal && toolUseBlocks.size > 0) {
    streamErrorMessage = REFUSED_TOOL_USE_ERROR_MESSAGE;
  }

  const allParts: Part[] = [];
  for (const idx of allIndices) {
    const thinkingAcc = thinkingBlocks.get(idx);
    if (thinkingAcc) {
      allParts.push({
        text: thinkingAcc.thinking,
        thought: true,
        ...(thinkingAcc.signature
          ? {thoughtSignature: thinkingAcc.signature}
          : {}),
      });
    }

    const redactedData = redactedThinkingBlocks.get(idx);
    if (redactedData !== undefined) {
      allParts.push({
        thought: true,
        thoughtSignature: redactedData,
      });
    }

    const textAcc = textBlocks.get(idx);
    if (textAcc !== undefined && textAcc.text.trim().length > 0) {
      allParts.push({text: textAcc.text});
    }

    const toolAcc = toolUseBlocks.get(idx);
    if (toolAcc && !omitToolUse) {
      allParts.push({
        functionCall: {
          id: toolAcc.id,
          name: toolAcc.name,
          args: parseToolUseArgsJson(toolAcc.name, toolAcc.argsJson),
        },
      });
    }
  }

  const aggregatedUsage: AnthropicUsageLike = {
    input_tokens: uncachedInputTokens ?? null,
    output_tokens: outputTokens,
    cache_read_input_tokens: cachedInputTokens ?? null,
    cache_creation_input_tokens: cacheCreationTokens ?? null,
    output_tokens_details:
      thinkingTokens !== undefined ? {thinking_tokens: thinkingTokens} : null,
  };

  yield buildFinalAnthropicResponse({
    parts: allParts,
    stopReason,
    usage: aggregatedUsage,
    modelVersion,
    hadTruncatedToolUse,
    streamErrorMessage,
    partial: false,
  });
}

/**
 * Configuration parameters for creating an {@link AnthropicLlm} model instance.
 */
export interface AnthropicLlmParams {
  /**
   * The name of the Claude model on the Anthropic API. Defaults to
   * `'claude-sonnet-5-5'`.
   */
  model?: string;
  /**
   * The default maximum number of tokens to generate per request when
   * `llmRequest.config?.maxOutputTokens` is not set. Defaults to `8192`.
   */
  maxTokens?: number;
}

const ANTHROPIC_LLM_SYMBOL = Symbol.for('google.adk.anthropicLlm');

/**
 * Type guard that checks whether an object is an {@link AnthropicLlm} instance.
 */
export function isAnthropicLlm(obj: unknown): obj is AnthropicLlm {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    ANTHROPIC_LLM_SYMBOL in obj &&
    obj[ANTHROPIC_LLM_SYMBOL] === true
  );
}

/**
 * Configuration parameters for creating a {@link Claude} model instance.
 */
export interface ClaudeParams {
  /**
   * The name of the Claude model on Vertex AI. Defaults to
   * `'claude-sonnet-4-6@default'`.
   */
  model?: string;
  /**
   * The default maximum number of tokens to generate per request when
   * `llmRequest.config?.maxOutputTokens` is not set. Defaults to `8192`.
   */
  maxTokens?: number;
}

const CLAUDE_MODEL_SYMBOL = Symbol.for('google.adk.claudeModel');

/**
 * Type guard that checks whether an object is a {@link Claude} instance.
 */
export function isClaude(obj: unknown): obj is Claude {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    CLAUDE_MODEL_SYMBOL in obj &&
    obj[CLAUDE_MODEL_SYMBOL] === true
  );
}

/**
 * Integration with Anthropic Claude models via the direct Anthropic API.
 */
export class AnthropicLlm extends BaseLlm {
  readonly [ANTHROPIC_LLM_SYMBOL] = true;

  /**
   * Model name patterns matched by `LLMRegistry` when registered.
   */
  static override readonly supportedModels: Array<string | RegExp> = [
    /claude-.*/,
  ];

  readonly maxTokens: number;
  private anthropicClientPromise?: Promise<Anthropic | AnthropicVertex>;

  /**
   * Creates an {@link AnthropicLlm} model instance for the direct Anthropic API
   * (`ANTHROPIC_API_KEY`).
   */
  constructor(params: AnthropicLlmParams = {}) {
    super({model: params.model ?? DEFAULT_ANTHROPIC_MODEL});
    this.maxTokens = params.maxTokens ?? DEFAULT_MAX_TOKENS;
  }

  /**
   * Generates responses from Claude for the given request, yielding partial
   * responses followed by a final aggregated response when `stream` is `true`.
   */
  override async *generateContentAsync(
    llmRequest: LlmRequest,
    stream = false,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void> {
    if (abortSignal?.aborted) {
      return;
    }

    const requestParams = buildAnthropicRequestParams({
      llmRequest,
      defaultModel: this.model,
      defaultMaxTokens: this.maxTokens,
    });

    this.anthropicClientPromise ??= this.createClient().catch(
      (err: unknown) => {
        this.anthropicClientPromise = undefined;
        throw err;
      },
    );
    const client = await this.anthropicClientPromise;
    if (abortSignal?.aborted) {
      return;
    }

    const requestOptions = abortSignal ? {signal: abortSignal} : undefined;
    if (stream) {
      yield* generateContentStreaming({
        client,
        requestParams,
        requestOptions,
        abortSignal,
      });
      return;
    }

    const message = await client.messages.create(requestParams, requestOptions);
    if (abortSignal?.aborted) {
      return;
    }
    logger.debug('Claude response:', JSON.stringify(message, null, 2));
    yield messageToGenerateContentResponse(message);
  }

  /**
   * Rejects live connections, which are not supported for Claude models.
   */
  override async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error(`Live connection is not supported for ${this.model}.`);
  }

  /**
   * Creates the underlying Anthropic SDK client for this model instance.
   */
  protected createClient(): Promise<Anthropic | AnthropicVertex> {
    return createDirectAnthropicClient();
  }
}

/**
 * Integration with Anthropic Claude models served on Vertex AI.
 */
export class Claude extends AnthropicLlm {
  readonly [CLAUDE_MODEL_SYMBOL] = true;

  /**
   * Creates a {@link Claude} model instance served on Vertex AI
   * (`GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION`).
   */
  constructor(params: ClaudeParams = {}) {
    super({
      model: params.model ?? DEFAULT_CLAUDE_MODEL,
      maxTokens: params.maxTokens,
    });
  }

  /**
   * Creates the Vertex AI `AnthropicVertex` client for this model instance.
   */
  protected override createClient(): Promise<AnthropicVertex> {
    return createAnthropicClient();
  }
}
