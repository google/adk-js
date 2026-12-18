/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Anthropic} from '@anthropic-ai/sdk';
import type {AnthropicVertex} from '@anthropic-ai/vertex-sdk';
import {
  type ContextCacheConfig,
  genaiSchemaToJsonSchema,
  type LlmRequest,
  type LlmResponse,
  logger,
} from '@google/adk';
import {useOneHourTtl} from '@google/adk/internal';
import {
  type Content,
  FinishReason,
  type FunctionDeclaration,
  type GenerateContentConfig,
  type GenerateContentResponseUsageMetadata,
  type Part,
} from '@google/genai';

import {cloneSchemaRecord} from '../utils/schema_clone.js';

/**
 * Conversational role accepted in Anthropic message parameters.
 */
export enum ClaudeRole {
  USER = 'user',
  ASSISTANT = 'assistant',
}

/**
 * Union of Anthropic content block parameter types produced from ADK parts.
 */
export type ClaudeMessageBlockParam =
  | Anthropic.TextBlockParam
  | Anthropic.ThinkingBlockParam
  | Anthropic.RedactedThinkingBlockParam
  | Anthropic.ToolUseBlockParam
  | Anthropic.ToolResultBlockParam
  | Anthropic.ImageBlockParam;

const PART_CONTENT_PAYLOAD_FIELDS = [
  'audioTranscription',
  'codeExecutionResult',
  'executableCode',
  'fileData',
  'functionCall',
  'functionResponse',
  'inlineData',
  'toolCall',
  'toolResponse',
] as const satisfies ReadonlyArray<keyof Part>;

function hasPartContentPayload(part: Part): boolean {
  return PART_CONTENT_PAYLOAD_FIELDS.some((field) => Boolean(part[field]));
}

function isEmptyTextPart(part: Part): boolean {
  if (part.text !== '' || part.thoughtSignature) {
    return false;
  }
  return !hasPartContentPayload(part);
}

function isContentFreeSignature(part: Part): boolean {
  if (!part.thoughtSignature || part.thought || part.text) {
    return false;
  }
  return !hasPartContentPayload(part);
}

type ImageMediaType = Anthropic.Base64ImageSource['media_type'];

const SUPPORTED_IMAGE_MEDIA_TYPES: ReadonlySet<string> =
  new Set<ImageMediaType>([
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/webp',
  ]);

function isImagePart(part: Part): boolean {
  return Boolean(
    part.inlineData?.mimeType?.trimStart().toLowerCase().startsWith('image/'),
  );
}

function isSupportedImageMediaType(
  mediaType: string,
): mediaType is ImageMediaType {
  return SUPPORTED_IMAGE_MEDIA_TYPES.has(mediaType);
}

function normalizeImageMediaType(mimeType: string): ImageMediaType {
  const mediaType = mimeType.split(';', 1)[0].trim().toLowerCase();
  if (!isSupportedImageMediaType(mediaType)) {
    throw new Error(`Unsupported Anthropic image MIME type: ${mimeType}`);
  }
  return mediaType;
}

function isEmptyOrWhitespaceTextBlock(block: Anthropic.ContentBlock): boolean {
  return block.type === 'text' && block.text.trim().length === 0;
}

const UNCACHEABLE_BLOCK_TYPES: ReadonlySet<string> = new Set([
  'thinking',
  'redacted_thinking',
]);

type CacheableContentBlockParam = Extract<
  Anthropic.ContentBlockParam,
  {cache_control?: Anthropic.CacheControlEphemeral | null}
>;

function isCacheableContentBlock(
  block: Anthropic.ContentBlockParam,
): block is CacheableContentBlockParam {
  return !UNCACHEABLE_BLOCK_TYPES.has(block.type);
}

/**
 * Options for attaching Anthropic prompt caching breakpoints to a request.
 */
export interface ApplyCacheBreakpointsParams {
  /** Cache configuration controlling the ephemeral breakpoint lifetime. */
  cacheConfig: ContextCacheConfig;
  /** Optional system instruction string to convert into a cached text block. */
  system?: string;
  /** Conversation messages whose final cacheable block receives a breakpoint. */
  messages: readonly Anthropic.MessageParam[];
  /** Optional tool definitions whose final entry receives a breakpoint. */
  tools?: readonly Anthropic.Tool[];
}

/**
 * Request fields returned by {@link applyCacheBreakpoints} with breakpoints attached.
 */
export interface ApplyCacheBreakpointsResult {
  /** System instruction converted into a single cached text block when non-empty. */
  system?: Anthropic.TextBlockParam[];
  /** Copy of conversation messages with the last cacheable block marked. */
  messages: Anthropic.MessageParam[];
  /** Copy of tool definitions with the last tool marked when non-empty. */
  tools?: Anthropic.Tool[];
}

/**
 * Maps a {@link ContextCacheConfig} lifetime onto an Anthropic ephemeral cache-control directive.
 */
export function toCacheControl(
  cacheConfig: ContextCacheConfig,
): Anthropic.CacheControlEphemeral {
  if (useOneHourTtl(cacheConfig)) {
    return {type: 'ephemeral', ttl: '1h'};
  }
  return {type: 'ephemeral'};
}

function markLastCacheableContent(
  blocks: readonly Anthropic.ContentBlockParam[],
  cacheControl: Anthropic.CacheControlEphemeral,
): Anthropic.ContentBlockParam[] | undefined {
  for (let j = blocks.length - 1; j >= 0; j--) {
    const block = blocks[j];
    if (!isCacheableContentBlock(block)) {
      continue;
    }
    const updatedContent = [...blocks];
    updatedContent[j] = {
      ...block,
      cache_control: cacheControl,
    };
    return updatedContent;
  }
  return undefined;
}

function markLastCacheableMessageBlock(
  messages: readonly Anthropic.MessageParam[],
  cacheControl: Anthropic.CacheControlEphemeral,
): Anthropic.MessageParam[] {
  const updatedMessages = [...messages];
  for (let i = updatedMessages.length - 1; i >= 0; i--) {
    const message = updatedMessages[i];
    if (!Array.isArray(message.content)) {
      continue;
    }
    if (message.role === 'system') {
      // Narrow SystemMessageParam (whose array content is TextBlockParam[] rather
      // than ContentBlockParam[]) for direct callers of applyCacheBreakpoints.
      if (message.content.length === 0) {
        continue;
      }
      const lastIndex = message.content.length - 1;
      const updatedContent = [...message.content];
      updatedContent[lastIndex] = {
        ...updatedContent[lastIndex],
        cache_control: cacheControl,
      };
      updatedMessages[i] = {
        ...message,
        content: updatedContent,
      };
      return updatedMessages;
    }
    const updatedContent = markLastCacheableContent(
      message.content,
      cacheControl,
    );
    if (updatedContent !== undefined) {
      updatedMessages[i] = {
        ...message,
        content: updatedContent,
      };
      return updatedMessages;
    }
  }
  return updatedMessages;
}

/**
 * Attaches up to three Anthropic prompt caching breakpoints (tools, system
 * instruction, and last cacheable message block) without mutating inputs.
 */
export function applyCacheBreakpoints({
  cacheConfig,
  system,
  messages,
  tools,
}: ApplyCacheBreakpointsParams): ApplyCacheBreakpointsResult {
  const cacheControl = toCacheControl(cacheConfig);

  const updatedTools: Anthropic.Tool[] | undefined =
    tools !== undefined && tools.length > 0
      ? [
          ...tools.slice(0, -1),
          {...tools[tools.length - 1], cache_control: cacheControl},
        ]
      : tools !== undefined
        ? [...tools]
        : undefined;

  const updatedSystem: Anthropic.TextBlockParam[] | undefined =
    typeof system === 'string' && system.length > 0
      ? [{type: 'text', text: system, cache_control: cacheControl}]
      : undefined;

  const updatedMessages = markLastCacheableMessageBlock(messages, cacheControl);

  return {
    system: updatedSystem,
    messages: updatedMessages,
    tools: updatedTools,
  };
}

/**
 * Maps `config.thinkingConfig` to an Anthropic `thinking` request parameter.
 */
export function buildAnthropicThinkingParam(
  config?: GenerateContentConfig,
):
  | Anthropic.ThinkingConfigEnabled
  | Anthropic.ThinkingConfigDisabled
  | Anthropic.ThinkingConfigAdaptive
  | undefined {
  if (!config?.thinkingConfig) {
    return undefined;
  }

  const thinkingBudget = config.thinkingConfig.thinkingBudget;
  if (thinkingBudget === undefined || thinkingBudget === null) {
    throw new Error(
      'thinkingBudget must be set explicitly when thinkingConfig is provided for Claude models. ' +
        'Use 0 to disable thinking, a negative number (such as -1) for adaptive thinking, ' +
        'or a positive integer (>= 1024) for a manual token budget.',
    );
  }

  if (thinkingBudget === 0) {
    return {type: 'disabled'};
  }

  if (thinkingBudget < 0) {
    return {
      type: 'adaptive',
      display: 'summarized',
    };
  }

  return {
    type: 'enabled',
    budget_tokens: thinkingBudget,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeUnsupportedPartKind(part: Part): string {
  if (part.thought) {
    return 'thought';
  }
  if (part.inlineData) {
    return 'inlineData';
  }
  if (part.fileData) {
    return 'fileData';
  }
  if (part.videoMetadata) {
    return 'videoMetadata';
  }
  if (part.audioTranscription) {
    return 'audioTranscription';
  }
  if (part.toolCall) {
    return 'toolCall';
  }
  if (part.toolResponse) {
    return 'toolResponse';
  }
  const keys = Object.keys(part);
  return keys.length > 0 ? keys.join(', ') : 'empty part';
}

function formatContentArrayItem(item: unknown): string {
  if (
    isPlainRecord(item) &&
    item['type'] === 'text' &&
    typeof item['text'] === 'string'
  ) {
    return item['text'];
  }
  if (typeof item === 'string') {
    return item;
  }
  return JSON.stringify(item) ?? '';
}

function formatFunctionResponseContent(
  response: Record<string, unknown> | undefined,
): string {
  if (!response) {
    return '';
  }
  if (Object.hasOwn(response, 'content')) {
    const content = response['content'];
    if (Array.isArray(content) && content.length > 0) {
      return content.map(formatContentArrayItem).join('\n');
    }
    if (typeof content === 'string' && content.length > 0) {
      return content;
    }
  }
  const keys = Object.keys(response);
  if (keys.length === 1 && Object.hasOwn(response, 'result')) {
    const result = response['result'];
    if (result === null || result === undefined) {
      return '';
    }
    if (typeof result === 'string') {
      return result;
    }
    return JSON.stringify(result);
  }
  if (keys.length > 0) {
    return JSON.stringify(response);
  }
  return '';
}

function isErrorFunctionResponse(
  response: Record<string, unknown> | undefined,
): boolean {
  if (!response || typeof response !== 'object') {
    return false;
  }
  return Boolean(
    response['is_error'] || response['isError'] || response['error'],
  );
}

function extractTextFromPartUnion(part: unknown): string | undefined {
  if (typeof part === 'string') {
    return part.length > 0 ? part : undefined;
  }
  if (
    typeof part === 'object' &&
    part !== null &&
    'text' in part &&
    typeof part.text === 'string' &&
    part.text.length > 0
  ) {
    return part.text;
  }
  return undefined;
}

/**
 * Extracts the system instruction text from an {@link LlmRequest}.
 */
export function extractSystemInstructionText(
  llmRequest: LlmRequest,
): string | undefined {
  const systemInstruction = llmRequest.config?.systemInstruction;
  if (!systemInstruction) {
    return undefined;
  }
  if (typeof systemInstruction === 'string') {
    return systemInstruction;
  }
  if (Array.isArray(systemInstruction)) {
    const texts: string[] = [];
    for (const part of systemInstruction) {
      const text = extractTextFromPartUnion(part);
      if (text !== undefined) {
        texts.push(text);
      }
    }
    return texts.length > 0 ? texts.join('\n') : undefined;
  }
  if (typeof systemInstruction === 'object') {
    if (
      'parts' in systemInstruction &&
      Array.isArray(systemInstruction.parts)
    ) {
      const texts: string[] = [];
      for (const part of systemInstruction.parts) {
        const text = extractTextFromPartUnion(part);
        if (text !== undefined) {
          texts.push(text);
        }
      }
      return texts.length > 0 ? texts.join('\n') : undefined;
    }
    if ('text' in systemInstruction) {
      return extractTextFromPartUnion(systemInstruction);
    }
  }
  return undefined;
}

/**
 * Collects all `FunctionDeclaration` entries across `llmRequest.config.tools`.
 */
export function collectFunctionDeclarations(
  llmRequest: LlmRequest,
): FunctionDeclaration[] {
  const functionDeclarations: FunctionDeclaration[] = [];
  for (const toolEntry of llmRequest.config?.tools ?? []) {
    if (
      typeof toolEntry === 'object' &&
      toolEntry !== null &&
      'functionDeclarations' in toolEntry &&
      Array.isArray(toolEntry.functionDeclarations)
    ) {
      functionDeclarations.push(...toolEntry.functionDeclarations);
    }
  }
  return functionDeclarations;
}

/**
 * Maps an ADK content role to an Anthropic message role.
 */
export function toClaudeRole(role?: string): ClaudeRole {
  if (role === 'model' || role === 'assistant') {
    return ClaudeRole.ASSISTANT;
  }
  return ClaudeRole.USER;
}

const STOP_REASON_TO_FINISH_REASON = {
  end_turn: FinishReason.STOP,
  stop_sequence: FinishReason.STOP,
  tool_use: FinishReason.STOP,
  pause_turn: FinishReason.STOP,
  max_tokens: FinishReason.MAX_TOKENS,
  model_context_window_exceeded: FinishReason.MAX_TOKENS,
  refusal: FinishReason.SAFETY,
} satisfies Record<Anthropic.StopReason, FinishReason>;

function isAnthropicStopReason(value: string): value is Anthropic.StopReason {
  return Object.prototype.hasOwnProperty.call(
    STOP_REASON_TO_FINISH_REASON,
    value,
  );
}

/**
 * Maps an Anthropic stop reason to a `FinishReason` value.
 */
export function toGoogleGenaiFinishReason(
  anthropicStopReason?: Anthropic.StopReason | string | null,
): FinishReason {
  if (anthropicStopReason && isAnthropicStopReason(anthropicStopReason)) {
    return STOP_REASON_TO_FINISH_REASON[anthropicStopReason];
  }
  return FinishReason.FINISH_REASON_UNSPECIFIED;
}

const VALID_TOOL_USE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

/**
 * Ensures `tool_use` and `tool_result` IDs match Anthropic's pattern
 * (`^[a-zA-Z0-9_-]{1,128}$`), consistently mapping invalid, missing, or
 * fallback-colliding IDs within a request.
 */
export class ToolUseIdSanitizer {
  private nextFallback = 0;
  private readonly usedIds = new Set<string>();
  private readonly generatedFallbacks = new Set<string>();
  private readonly mapping = new Map<string, string>();
  private readonly unpairedCallsByName = new Map<string, string[]>();
  private readonly unpairedCallsList: string[] = [];

  private getNextFallback(): string {
    let candidate = `toolu_fallback_${this.nextFallback++}`;
    while (this.usedIds.has(candidate)) {
      candidate = `toolu_fallback_${this.nextFallback++}`;
    }
    this.usedIds.add(candidate);
    this.generatedFallbacks.add(candidate);
    return candidate;
  }

  sanitize(
    toolId: string | null | undefined,
    toolName: string | null | undefined,
    isCall: boolean,
  ): string {
    if (
      toolId &&
      VALID_TOOL_USE_ID_PATTERN.test(toolId) &&
      !this.generatedFallbacks.has(toolId)
    ) {
      this.usedIds.add(toolId);
      return toolId;
    }

    if (toolId) {
      const existing = this.mapping.get(toolId);
      if (existing !== undefined) {
        return existing;
      }
    }

    if (isCall || toolId) {
      const assignedId = this.getNextFallback();
      if (toolId) {
        this.mapping.set(toolId, assignedId);
      } else {
        if (toolName) {
          let queue = this.unpairedCallsByName.get(toolName);
          if (!queue) {
            queue = [];
            this.unpairedCallsByName.set(toolName, queue);
          }
          queue.push(assignedId);
        }
        this.unpairedCallsList.push(assignedId);
      }
      return assignedId;
    }

    if (toolName) {
      const queue = this.unpairedCallsByName.get(toolName);
      const assignedId = queue?.shift();
      if (assignedId !== undefined) {
        const listIndex = this.unpairedCallsList.indexOf(assignedId);
        if (listIndex !== -1) {
          this.unpairedCallsList.splice(listIndex, 1);
        }
        return assignedId;
      }
    }

    const assignedId = this.unpairedCallsList.shift();
    if (assignedId !== undefined) {
      for (const queue of this.unpairedCallsByName.values()) {
        const queueIndex = queue.indexOf(assignedId);
        if (queueIndex !== -1) {
          queue.splice(queueIndex, 1);
          break;
        }
      }
      return assignedId;
    }

    return this.getNextFallback();
  }
}

function formatExecutableCodeLanguage(language?: string): string {
  const normalized = language?.trim().toLowerCase();
  if (!normalized || normalized === 'language_unspecified') {
    return 'python';
  }
  return normalized;
}

/**
 * Converts an ADK `Part` into an Anthropic content block parameter.
 *
 * Parts with `thought: true` become `thinking` or `redacted_thinking` blocks.
 * A `thoughtSignature` on a non-thought text, function call or function
 * response part is dropped, because other models (such as Gemini) attach
 * signatures to those parts and Claude cannot verify them.
 *
 * An `inlineData` part with a JPEG, PNG, GIF or WebP MIME type becomes a
 * base64 `image` block. `executableCode` and `codeExecutionResult` parts become
 * fenced `text` blocks. Other `inlineData` and `fileData` parts throw.
 */
export function partToMessageBlock(
  part: Part,
  sanitizer: ToolUseIdSanitizer = new ToolUseIdSanitizer(),
): ClaudeMessageBlockParam {
  if (
    part.thought &&
    typeof part.text === 'string' &&
    (Boolean(part.text) || Boolean(part.thoughtSignature))
  ) {
    return {
      type: 'thinking',
      thinking: part.text,
      signature: part.thoughtSignature ?? '',
    };
  }
  if (part.thought && part.thoughtSignature) {
    return {
      type: 'redacted_thinking',
      data: part.thoughtSignature,
    };
  }
  if (part.thought) {
    throw new Error('Part kind "thought" is not supported by Claude.');
  }
  if (part.text) {
    return {
      type: 'text',
      text: part.text,
    };
  }
  if (part.functionCall) {
    if (!part.functionCall.name) {
      throw new Error('FunctionCall must have a name.');
    }
    return {
      type: 'tool_use',
      id: sanitizer.sanitize(
        part.functionCall.id,
        part.functionCall.name,
        true,
      ),
      name: part.functionCall.name,
      input: part.functionCall.args ?? {},
    };
  }
  if (part.functionResponse) {
    return {
      type: 'tool_result',
      tool_use_id: sanitizer.sanitize(
        part.functionResponse.id,
        part.functionResponse.name,
        false,
      ),
      content: formatFunctionResponseContent(part.functionResponse.response),
      is_error: isErrorFunctionResponse(part.functionResponse.response),
    };
  }
  if (isImagePart(part)) {
    if (!part.inlineData?.mimeType || !part.inlineData.data) {
      throw new Error('Anthropic image parts require MIME type and data');
    }
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: normalizeImageMediaType(part.inlineData.mimeType),
        data: part.inlineData.data,
      },
    };
  }
  if (part.executableCode) {
    const language = formatExecutableCodeLanguage(part.executableCode.language);
    return {
      type: 'text',
      text: `Code:\`\`\`${language}\n${part.executableCode.code ?? ''}\n\`\`\``,
    };
  }
  if (part.codeExecutionResult) {
    return {
      type: 'text',
      text:
        'Execution Result:```code_output\n' +
        (part.codeExecutionResult.output ?? '') +
        '\n```',
    };
  }
  if (isEmptyTextPart(part)) {
    return {
      type: 'text',
      text: '',
    };
  }
  if (isContentFreeSignature(part)) {
    logger.warn('Dropping a thought signature from another model.');
    return {
      type: 'text',
      text: '',
    };
  }
  throw new Error(
    `Part kind "${describeUnsupportedPartKind(part)}" is not supported by Claude.`,
  );
}

/**
 * Converts an ADK `Content` object into an Anthropic `MessageParam`.
 *
 * Claude accepts an image on a user turn only, so an image part on an
 * assistant turn (`role` `'model'` or `'assistant'`) is dropped with a warning.
 */
export function contentToMessageParam(
  content: Content,
  sanitizer: ToolUseIdSanitizer = new ToolUseIdSanitizer(),
): Anthropic.MessageParam {
  const role = toClaudeRole(content.role);
  const messageBlocks: ClaudeMessageBlockParam[] = [];
  let hadEmptyText = false;

  for (const part of content.parts ?? []) {
    if (role !== ClaudeRole.USER && isImagePart(part)) {
      logger.warn('Image data is not supported in Claude for assistant turns.');
      continue;
    }

    if (isContentFreeSignature(part)) {
      logger.warn('Dropping a thought signature from another model.');
      continue;
    }

    if (isEmptyTextPart(part)) {
      logger.debug('Skipping empty text part for Claude request.');
      hadEmptyText = true;
      continue;
    }

    messageBlocks.push(partToMessageBlock(part, sanitizer));
  }

  if (messageBlocks.length === 0 && hadEmptyText && role === ClaudeRole.USER) {
    messageBlocks.push({type: 'text', text: '.'});
  }

  return {
    role,
    content: messageBlocks,
  };
}

/**
 * Converts an Anthropic response `ContentBlock` into an ADK `Part`.
 */
export function contentBlockToPart(contentBlock: Anthropic.ContentBlock): Part {
  if (contentBlock.type === 'thinking') {
    const part: Part = {
      text: contentBlock.thinking,
      thought: true,
    };
    if (contentBlock.signature) {
      part.thoughtSignature = contentBlock.signature;
    }
    return part;
  }
  if (contentBlock.type === 'redacted_thinking') {
    return {
      thought: true,
      thoughtSignature: contentBlock.data,
    };
  }
  if (contentBlock.type === 'text') {
    return {text: contentBlock.text};
  }
  if (contentBlock.type === 'tool_use') {
    if (!isPlainRecord(contentBlock.input)) {
      throw new Error(
        `ToolUseBlock input for "${contentBlock.name}" must be a JSON object.`,
      );
    }
    return {
      functionCall: {
        id: contentBlock.id,
        name: contentBlock.name,
        args: contentBlock.input,
      },
    };
  }
  throw new Error(
    `Content block type "${contentBlock.type}" is not supported by Claude.`,
  );
}

/**
 * Minimal structural shape covering both `Anthropic.Usage` and
 * `Anthropic.MessageDeltaUsage`, including nullable or optional fields.
 */
export interface AnthropicUsageLike {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  output_tokens_details?: {thinking_tokens?: number | null} | null;
}

/**
 * Normalized numeric token counts extracted from an Anthropic usage payload.
 */
export interface AnthropicUsageCounts {
  uncachedInputTokens?: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
  thinkingTokens?: number;
}

/**
 * Converted GenAI usage metadata and top-level cache-creation token count.
 */
export interface AnthropicUsageResult {
  usageMetadata: GenerateContentResponseUsageMetadata;
  cacheCreationTokenCount?: number;
}

/**
 * Options for constructing a final {@link LlmResponse} from converted parts and
 * Anthropic response metadata.
 */
export interface BuildFinalAnthropicResponseParams {
  parts: Part[];
  stopReason?: Anthropic.StopReason | string | null;
  usage?: AnthropicUsageLike | null;
  modelVersion?: string | null;
  hadTruncatedToolUse?: boolean;
  streamErrorMessage?: string;
  partial?: boolean;
}

/**
 * Extracts thinking tokens from an Anthropic usage payload, clamped by
 * `output_tokens` when both are numeric so candidate counts stay non-negative.
 */
export function extractThinkingTokenCount(
  usage?: AnthropicUsageLike | null,
): number | undefined {
  const thinkingTokens = usage?.output_tokens_details?.thinking_tokens;
  if (typeof thinkingTokens !== 'number') {
    return undefined;
  }
  const outputTokens = usage?.output_tokens;
  if (typeof outputTokens !== 'number') {
    return thinkingTokens;
  }
  return Math.min(thinkingTokens, outputTokens);
}

/**
 * Extracts numeric token counts from an Anthropic usage payload, preserving `0`
 * and returning `undefined` for `null` or missing optional counts.
 */
export function extractNumericUsageCounts(
  usage?: AnthropicUsageLike | null,
): AnthropicUsageCounts {
  return {
    uncachedInputTokens:
      typeof usage?.input_tokens === 'number' ? usage.input_tokens : undefined,
    outputTokens:
      typeof usage?.output_tokens === 'number' ? usage.output_tokens : 0,
    cachedInputTokens:
      typeof usage?.cache_read_input_tokens === 'number'
        ? usage.cache_read_input_tokens
        : undefined,
    cacheCreationTokens:
      typeof usage?.cache_creation_input_tokens === 'number'
        ? usage.cache_creation_input_tokens
        : undefined,
    thinkingTokens: extractThinkingTokenCount(usage),
  };
}

/**
 * Converts an Anthropic usage payload into GenAI `usageMetadata` and optional
 * `cacheCreationTokenCount`.
 */
export function buildAnthropicUsageMetadata(
  usage?: AnthropicUsageLike | null,
): AnthropicUsageResult {
  const {
    uncachedInputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    thinkingTokens,
  } = extractNumericUsageCounts(usage);

  const promptTokenCount =
    (uncachedInputTokens ?? 0) +
    (cachedInputTokens ?? 0) +
    (cacheCreationTokens ?? 0);

  const usageMetadata: GenerateContentResponseUsageMetadata = {
    promptTokenCount,
    candidatesTokenCount: Math.max(0, outputTokens - (thinkingTokens ?? 0)),
    totalTokenCount: promptTokenCount + outputTokens,
    ...(cachedInputTokens !== undefined
      ? {cachedContentTokenCount: cachedInputTokens}
      : {}),
    ...(thinkingTokens !== undefined
      ? {thoughtsTokenCount: thinkingTokens}
      : {}),
  };

  return {
    usageMetadata,
    ...(cacheCreationTokens !== undefined
      ? {cacheCreationTokenCount: cacheCreationTokens}
      : {}),
  };
}

const TRUNCATING_STOP_REASONS = new Set<string>([
  'max_tokens',
  'model_context_window_exceeded',
]);

/**
 * Error message attached when an Anthropic response stops due to token or
 * context limits while producing a `tool_use` block.
 */
export const TRUNCATED_TOOL_USE_ERROR_MESSAGE =
  'The response was cut off by the max_tokens or context window limit before a tool call was complete, so it was not returned. Increase maxOutputTokens or shorten the context and retry.';

/**
 * Error message attached when an Anthropic response stops due to a safety
 * refusal while producing one or more `tool_use` blocks.
 */
export const REFUSED_TOOL_USE_ERROR_MESSAGE =
  'Claude stopped with SAFETY (refusal), so tool calls were not returned.';

/**
 * Returns whether an Anthropic `stop_reason` indicates the response was
 * truncated before completion.
 */
export function isTruncatingStopReason(
  stopReason?: Anthropic.StopReason | string | null,
): boolean {
  return (
    typeof stopReason === 'string' && TRUNCATING_STOP_REASONS.has(stopReason)
  );
}

/**
 * Parses accumulated JSON tool arguments for a streamed `tool_use` block.
 */
export function parseToolUseArgsJson(
  name: string,
  argsJson: string,
): Record<string, unknown> {
  if (argsJson.trim() === '') {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(argsJson);
  } catch (cause: unknown) {
    throw new Error(`Invalid JSON arguments for tool "${name}".`, {cause});
  }
  if (!isPlainRecord(parsed)) {
    throw new Error(`ToolUseBlock input for "${name}" must be a JSON object.`);
  }
  return parsed;
}

function buildEmptyResponseError(
  stopReason: Anthropic.StopReason | string | null | undefined,
  finishReason: FinishReason,
  parts: readonly Part[],
): {errorCode?: FinishReason; errorMessage?: string} {
  const hasVisibleContent = parts.some(
    (part) =>
      !part.thought && (Boolean(part.text) || Boolean(part.functionCall)),
  );
  if (hasVisibleContent || finishReason === FinishReason.STOP) {
    return {};
  }
  return {
    errorCode: finishReason,
    errorMessage: `Claude stopped with ${finishReason} (${String(stopReason)}) and no content.`,
  };
}

/**
 * Builds a final {@link LlmResponse} from converted Anthropic parts, stop
 * reason, usage counts, and model version, omitting `content` when no parts
 * remain so empty error or usage-only turns are preserved by `LlmAgent`.
 */
export function buildFinalAnthropicResponse({
  parts,
  stopReason,
  usage,
  modelVersion,
  hadTruncatedToolUse = false,
  streamErrorMessage,
  partial,
}: BuildFinalAnthropicResponseParams): LlmResponse {
  const {usageMetadata, cacheCreationTokenCount} =
    buildAnthropicUsageMetadata(usage);
  const finishReason = toGoogleGenaiFinishReason(stopReason);

  let errorCode: FinishReason | undefined;
  let errorMessage: string | undefined;
  if (isTruncatingStopReason(stopReason) && hadTruncatedToolUse) {
    errorCode = FinishReason.MAX_TOKENS;
    errorMessage = TRUNCATED_TOOL_USE_ERROR_MESSAGE;
  } else if (streamErrorMessage !== undefined) {
    errorCode = finishReason;
    errorMessage = streamErrorMessage;
  } else {
    ({errorCode, errorMessage} = buildEmptyResponseError(
      stopReason,
      finishReason,
      parts,
    ));
  }

  return {
    ...(parts.length > 0 ? {content: {role: 'model', parts}} : {}),
    finishReason,
    ...(errorCode !== undefined ? {errorCode, errorMessage} : {}),
    usageMetadata,
    ...(cacheCreationTokenCount !== undefined ? {cacheCreationTokenCount} : {}),
    ...(modelVersion ? {modelVersion} : {}),
    ...(partial !== undefined ? {partial} : {}),
  };
}

/**
 * Converts an Anthropic `Message` into an {@link LlmResponse}.
 */
export function messageToGenerateContentResponse(
  message: Anthropic.Message,
): LlmResponse {
  const isTruncated = isTruncatingStopReason(message.stop_reason);
  const hadTruncatedToolUse =
    isTruncated && message.content.at(-1)?.type === 'tool_use';
  const isRefusal = message.stop_reason === 'refusal';
  const hadRefusedToolUse =
    isRefusal && message.content.some((block) => block.type === 'tool_use');
  const omitToolUse = hadTruncatedToolUse || isRefusal;
  const parts = message.content
    .filter(
      (block) =>
        !isEmptyOrWhitespaceTextBlock(block) &&
        !(omitToolUse && block.type === 'tool_use'),
    )
    .map(contentBlockToPart);

  return buildFinalAnthropicResponse({
    parts,
    stopReason: message.stop_reason,
    usage: message.usage,
    modelVersion: message.model,
    hadTruncatedToolUse,
    streamErrorMessage: hadRefusedToolUse
      ? REFUSED_TOOL_USE_ERROR_MESSAGE
      : undefined,
  });
}

const SCHEMA_MAP_KEYWORDS = [
  '$defs',
  'definitions',
  'dependencies',
  'dependentSchemas',
  'patternProperties',
  'properties',
] as const;

const SCHEMA_SINGLE_KEYWORDS = [
  'additionalItems',
  'additionalProperties',
  'contains',
  'else',
  'if',
  'items',
  'not',
  'propertyNames',
  'then',
  'unevaluatedItems',
  'unevaluatedProperties',
] as const;

const SCHEMA_LIST_KEYWORDS = [
  'allOf',
  'anyOf',
  'oneOf',
  'prefixItems',
] as const;

function lowercaseSchemaTypes(
  value: unknown,
  visited: WeakSet<object> = new WeakSet<object>(),
): void {
  if (Array.isArray(value)) {
    if (visited.has(value)) {
      return;
    }
    visited.add(value);
    for (const item of value) {
      lowercaseSchemaTypes(item, visited);
    }
    return;
  }

  if (!isPlainRecord(value) || visited.has(value)) {
    return;
  }
  visited.add(value);

  if (Object.hasOwn(value, 'type')) {
    const schemaType = value['type'];
    if (typeof schemaType === 'string') {
      value['type'] = schemaType.toLowerCase();
    } else if (Array.isArray(schemaType)) {
      value['type'] = schemaType.map((item) =>
        typeof item === 'string' ? item.toLowerCase() : item,
      );
    }
  }

  for (const mapKey of SCHEMA_MAP_KEYWORDS) {
    if (!Object.hasOwn(value, mapKey)) {
      continue;
    }
    const childMap = value[mapKey];
    if (isPlainRecord(childMap)) {
      for (const childValue of Object.values(childMap)) {
        lowercaseSchemaTypes(childValue, visited);
      }
    }
  }

  for (const singleKey of SCHEMA_SINGLE_KEYWORDS) {
    if (!Object.hasOwn(value, singleKey)) {
      continue;
    }
    const childValue = value[singleKey];
    if (isPlainRecord(childValue) || Array.isArray(childValue)) {
      lowercaseSchemaTypes(childValue, visited);
    }
  }

  for (const listKey of SCHEMA_LIST_KEYWORDS) {
    if (!Object.hasOwn(value, listKey)) {
      continue;
    }
    const childList = value[listKey];
    if (Array.isArray(childList)) {
      lowercaseSchemaTypes(childList, visited);
    }
  }
}

/**
 * Converts a `FunctionDeclaration` into an Anthropic `Tool` definition.
 */
export function functionDeclarationToToolParam(
  functionDeclaration: FunctionDeclaration,
): Anthropic.Tool {
  if (!functionDeclaration.name) {
    throw new Error('FunctionDeclaration must have a name.');
  }

  let inputSchema: Anthropic.Tool.InputSchema;
  if (isPlainRecord(functionDeclaration.parametersJsonSchema)) {
    const rawSchema = cloneSchemaRecord(
      functionDeclaration.parametersJsonSchema,
    );
    lowercaseSchemaTypes(rawSchema);
    inputSchema = {
      properties: {},
      ...rawSchema,
      type: 'object',
    };
  } else if (functionDeclaration.parameters) {
    const converted = cloneSchemaRecord(
      genaiSchemaToJsonSchema(functionDeclaration.parameters),
    );
    lowercaseSchemaTypes(converted);
    if (
      Object.hasOwn(converted, 'required') &&
      Array.isArray(converted['required']) &&
      converted['required'].length === 0
    ) {
      delete converted['required'];
    }
    inputSchema = {
      properties: {},
      ...converted,
      type: 'object',
    };
  } else {
    inputSchema = {
      type: 'object',
      properties: {},
    };
  }

  return {
    name: functionDeclaration.name,
    description: functionDeclaration.description ?? '',
    input_schema: inputSchema,
  };
}

const MISSING_ANTHROPIC_CREDENTIAL_ERROR_MESSAGE =
  'No Anthropic credential was found for AnthropicLlm. ' +
  'Set ANTHROPIC_API_KEY (for example, `export ANTHROPIC_API_KEY=<your-key>`), ' +
  'or use Claude to call Claude models on Vertex AI.';

interface AnthropicClientWithAuthState {
  _authState?: {
    resolution?: Promise<unknown> | null;
    error?: unknown;
  };
}

/**
 * Dynamically imports `@anthropic-ai/sdk` and constructs an `Anthropic` client
 * configured from `ANTHROPIC_API_KEY` or other credentials resolved by the SDK.
 */
export async function createDirectAnthropicClient(): Promise<Anthropic> {
  let AnthropicClass: typeof Anthropic;
  try {
    const anthropicSdk = await import('@anthropic-ai/sdk');
    if (typeof anthropicSdk.Anthropic !== 'function') {
      throw new Error("Missing 'Anthropic' export.");
    }
    AnthropicClass = anthropicSdk.Anthropic;
  } catch (cause: unknown) {
    throw new Error(
      "AnthropicLlm requires the optional '@anthropic-ai/sdk' package. " +
        'Install it with: npm install @anthropic-ai/sdk',
      {cause},
    );
  }

  const client = new AnthropicClass();

  // Anthropic.authHeaders() is `protected`, and `@anthropic-ai/sdk` v1.x stores
  // async `defaultChain` credential resolution on `_authState.resolution` /
  // `_authState.error` (never rejecting `resolution`). If a future SDK renames
  // `_authState`, optional chaining safely falls through to the
  // `apiKey`/`authToken`/`credentials` check below.
  const authState = (client as unknown as AnthropicClientWithAuthState)
    ._authState;
  if (authState?.resolution) {
    await authState.resolution;
  }
  if (authState?.error) {
    throw authState.error;
  }

  if (!client.apiKey && !client.authToken && !client.credentials) {
    throw new Error(MISSING_ANTHROPIC_CREDENTIAL_ERROR_MESSAGE);
  }

  return client;
}

/**
 * Dynamically imports `@anthropic-ai/vertex-sdk` and constructs an
 * `AnthropicVertex` client configured from `GOOGLE_CLOUD_PROJECT` and
 * `GOOGLE_CLOUD_LOCATION`.
 */
export async function createAnthropicClient(): Promise<AnthropicVertex> {
  let AnthropicVertexClass: typeof AnthropicVertex;
  try {
    const vertexSdk = await import('@anthropic-ai/vertex-sdk');
    if (typeof vertexSdk.AnthropicVertex !== 'function') {
      throw new Error("Missing 'AnthropicVertex' export.");
    }
    AnthropicVertexClass = vertexSdk.AnthropicVertex;
  } catch (cause: unknown) {
    throw new Error(
      "Claude requires the optional '@anthropic-ai/vertex-sdk' package. " +
        'Install it with: npm install @anthropic-ai/sdk @anthropic-ai/vertex-sdk',
      {cause},
    );
  }

  const projectId = process.env['GOOGLE_CLOUD_PROJECT'];
  const region = process.env['GOOGLE_CLOUD_LOCATION'];
  if (!projectId || !region) {
    throw new Error(
      'GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION must be set for using Anthropic on Vertex. ' +
        'To call the Anthropic API directly with an ANTHROPIC_API_KEY instead, use AnthropicLlm.',
    );
  }

  return new AnthropicVertexClass({
    projectId,
    region,
  });
}
