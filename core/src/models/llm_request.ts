/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Content,
  ContentUnion,
  FunctionDeclaration,
  GenerateContentConfig,
  LiveConnectConfig,
  PartUnion,
  SchemaUnion,
  Tool,
} from '@google/genai';

import type {ContextCacheConfig} from '../agents/context_cache_config.js';
import type {BaseTool} from '../tools/base_tool.js';
import {isInModelTool} from '../tools/in_model_tool.js';
import {describeValueType} from '../utils/error_utils.js';
import {logger} from '../utils/logger.js';
import type {CacheMetadata} from './cache_metadata.js';

/**
 * LLM request class that allows passing in tools, output schema and system
 * instructions to the model.
 */
export interface LlmRequest {
  /**
   * The model name.
   */
  model?: string;

  /**
   * The contents to send to the model.
   */
  contents: Content[];

  /**
   * Additional config for the generate content request.
   * Tools in generateContentConfig should not be set directly; use appendTools.
   */
  config?: GenerateContentConfig;

  liveConnectConfig: LiveConnectConfig;

  /**
   * The tools dictionary. Excluded from JSON serialization.
   */
  toolsDict: {[key: string]: BaseTool};

  /**
   * The set of allowed tools, populated by request processors.
   */
  allowedTools?: string[];

  /**
   * The interaction ID from the previous turn, if any.
   */
  previousInteractionId?: string;

  /**
   * Context cache configuration for this request.
   */
  cacheConfig?: ContextCacheConfig;

  /**
   * Cache metadata from previous requests, used for cache management.
   */
  cacheMetadata?: CacheMetadata;

  /**
   * Token count from the previous request's prompt, used for cache size
   * validation.
   */
  cacheableContentsTokenCount?: number;
}

/**
 * Tracks whether non-text static instruction content was appended to an
 * {@link LlmRequest} and where its stable prefix ends in `contents`.
 */
export interface StaticInstructionPrefixState {
  hasStaticPrefix: boolean;
  staticPrefixEndIndex?: number;
}

const STATIC_INSTRUCTION_PREFIX_STATES = new WeakMap<
  LlmRequest,
  StaticInstructionPrefixState
>();

const TRANSIENT_USER_CONTENTS = new WeakMap<LlmRequest, WeakSet<Content>>();

/**
 * Marks `contents` as framework-injected transient user contents on
 * `llmRequest` (such as dynamic instructions or loaded artifacts) so context
 * filters, continuation prompts, and prompt cache breakpoints distinguish them
 * from ordinary conversation turns.
 *
 * @internal
 */
export function markTransientUserContents(
  llmRequest: LlmRequest,
  contents: readonly Content[],
): void {
  if (
    contents.length === 0 ||
    typeof llmRequest !== 'object' ||
    llmRequest === null
  ) {
    return;
  }
  let transientSet = TRANSIENT_USER_CONTENTS.get(llmRequest);
  for (const content of contents) {
    if (typeof content !== 'object' || content === null) {
      continue;
    }
    if (!transientSet) {
      transientSet = new WeakSet<Content>();
      TRANSIENT_USER_CONTENTS.set(llmRequest, transientSet);
    }
    transientSet.add(content);
  }
}

/**
 * Returns whether `content` was marked as a framework-injected transient user
 * content on `llmRequest`.
 *
 * @internal
 */
export function isTransientUserContent(
  llmRequest: LlmRequest,
  content: Content,
): boolean {
  return TRANSIENT_USER_CONTENTS.get(llmRequest)?.has(content) ?? false;
}

/**
 * Returns the last content in `llmRequest.contents` that is not
 * framework-injected transient user content, or `undefined` if none exists.
 *
 * @internal
 */
export function lastNonTransientContent(
  llmRequest: LlmRequest,
): Content | undefined {
  const contents = llmRequest?.contents;
  if (!Array.isArray(contents)) {
    return undefined;
  }
  for (let i = contents.length - 1; i >= 0; i--) {
    const content = contents[i];
    if (!isTransientUserContent(llmRequest, content)) {
      return content;
    }
  }
  return undefined;
}

function markStaticInstructionPrefix(llmRequest: LlmRequest): void {
  const existing = STATIC_INSTRUCTION_PREFIX_STATES.get(llmRequest);
  if (existing) {
    existing.hasStaticPrefix = true;
    return;
  }
  STATIC_INSTRUCTION_PREFIX_STATES.set(llmRequest, {hasStaticPrefix: true});
}

/**
 * Returns the static-instruction prefix state for an {@link LlmRequest}, if
 * non-text static instruction content was appended via
 * {@link appendInstructions}.
 */
export function getStaticInstructionPrefixState(
  llmRequest: LlmRequest,
): StaticInstructionPrefixState | undefined {
  return STATIC_INSTRUCTION_PREFIX_STATES.get(llmRequest);
}

/**
 * Distinguishes a `Content` object from a `Part` within `ContentUnion`.
 * Neither `parts` nor `role` exists on `@google/genai`'s `Part`.
 */
export function isContentObject(value: unknown): value is Content {
  return (
    typeof value === 'object' &&
    value !== null &&
    ('parts' in value || 'role' in value)
  );
}

function partUnionIncludes(part: PartUnion, needle: string): boolean {
  if (typeof part === 'string') {
    return part.includes(needle);
  }
  return typeof part.text === 'string' && part.text.includes(needle);
}

/**
 * Returns whether any text in `systemInstruction` contains `needle`.
 */
export function systemInstructionIncludes(
  systemInstruction: ContentUnion | null | undefined,
  needle: string,
): boolean {
  if (systemInstruction == null) {
    return false;
  }
  if (typeof systemInstruction === 'string') {
    return systemInstruction.includes(needle);
  }
  if (Array.isArray(systemInstruction)) {
    return systemInstruction.some((part) => partUnionIncludes(part, needle));
  }
  if (isContentObject(systemInstruction)) {
    return (
      systemInstruction.parts?.some((part) =>
        partUnionIncludes(part, needle),
      ) ?? false
    );
  }
  return partUnionIncludes(systemInstruction, needle);
}

function appendTextToSystemInstruction(
  llmRequest: LlmRequest,
  text: string,
): void {
  llmRequest.config ??= {};
  const existing = llmRequest.config.systemInstruction;
  if (existing === undefined || existing === null || existing === '') {
    llmRequest.config.systemInstruction = text;
  } else if (typeof existing === 'string') {
    llmRequest.config.systemInstruction = `${existing}\n\n${text}`;
  } else if (Array.isArray(existing)) {
    llmRequest.config.systemInstruction = [...existing, {text}];
  } else if (isContentObject(existing)) {
    llmRequest.config.systemInstruction = {
      ...existing,
      parts: [...(existing.parts ?? []), {text}],
    };
  } else if (typeof existing === 'object') {
    llmRequest.config.systemInstruction = [existing, {text}];
  } else {
    logger.warn(
      `Cannot append to systemInstruction of unsupported type: ${describeValueType(existing)}. Only string, Part, PartUnion[], or Content is supported.`,
    );
  }
}

function appendContentInstructions(
  llmRequest: LlmRequest,
  instructions: Content,
): Content[] {
  if (instructions.parts !== undefined && !Array.isArray(instructions.parts)) {
    throw new TypeError(
      `Content.parts must be an array, got ${describeValueType(instructions.parts)}.`,
    );
  }

  const textParts: string[] = [];
  const userContents: Content[] = [];
  let nonTextCount = 0;

  for (const part of instructions.parts ?? []) {
    if (typeof part !== 'object' || part === null || Array.isArray(part)) {
      throw new TypeError(
        `Content.parts elements must be Part objects, got ${describeValueType(part)}.`,
      );
    }
    if (part.text) {
      textParts.push(part.text);
    } else if (part.inlineData) {
      const referenceId = `inline_data_${nonTextCount}`;
      nonTextCount += 1;

      const displayInfo: string[] = [];
      if (part.inlineData.displayName) {
        displayInfo.push(`'${part.inlineData.displayName}'`);
      }
      if (part.inlineData.mimeType) {
        displayInfo.push(`type: ${part.inlineData.mimeType}`);
      }
      const displayText =
        displayInfo.length > 0 ? ` (${displayInfo.join(', ')})` : '';
      textParts.push(
        `[Reference to inline binary data: ${referenceId}${displayText}]`,
      );

      userContents.push({
        role: 'user',
        parts: [
          {text: `Referenced inline data: ${referenceId}`},
          {inlineData: part.inlineData},
        ],
      });
    } else if (part.fileData) {
      const referenceId = `file_data_${nonTextCount}`;
      nonTextCount += 1;

      const displayInfo: string[] = [];
      if (part.fileData.displayName) {
        displayInfo.push(`'${part.fileData.displayName}'`);
      }
      if (part.fileData.fileUri) {
        displayInfo.push(`URI: ${part.fileData.fileUri}`);
      }
      if (part.fileData.mimeType) {
        displayInfo.push(`type: ${part.fileData.mimeType}`);
      }
      const displayText =
        displayInfo.length > 0 ? ` (${displayInfo.join(', ')})` : '';
      textParts.push(`[Reference to file data: ${referenceId}${displayText}]`);

      userContents.push({
        role: 'user',
        parts: [
          {text: `Referenced file data: ${referenceId}`},
          {fileData: part.fileData},
        ],
      });
    }
  }

  if (textParts.length > 0) {
    appendTextToSystemInstruction(llmRequest, textParts.join('\n\n'));
  }

  if (userContents.length > 0) {
    llmRequest.contents.push(...userContents);
    markStaticInstructionPrefix(llmRequest);
  }

  return userContents;
}

/**
 * Appends instructions to the system instruction.
 *
 * Accepts either an array of instruction strings or a multimodal `Content`
 * object. Non-text `inlineData` and `fileData` parts in a `Content` are
 * referenced by placeholder text in `config.systemInstruction` and appended to
 * `llmRequest.contents` as user contents.
 *
 * @param llmRequest The request to update.
 * @param instructions Instruction strings or multimodal `Content` to append.
 * @returns User contents created for non-text parts, or an empty array.
 * @throws {TypeError} When `instructions` is not a `string[]` or `Content`.
 */
export function appendInstructions(
  llmRequest: LlmRequest,
  instructions: readonly string[] | Content,
): Content[] {
  if (Array.isArray(instructions)) {
    if (!instructions.every((inst) => typeof inst === 'string')) {
      throw new TypeError(
        `instructions must be an array of strings or a Content object, got array with non-string element.`,
      );
    }
    if (instructions.length === 0) {
      return [];
    }
    appendTextToSystemInstruction(llmRequest, instructions.join('\n\n'));
    return [];
  }

  if (isContentObject(instructions)) {
    return appendContentInstructions(llmRequest, instructions);
  }

  throw new TypeError(
    `instructions must be an array of strings or a Content object, got ${describeValueType(instructions)}.`,
  );
}

function isToolWithFunctionDeclarations(
  tool: unknown,
): tool is Tool & {functionDeclarations: FunctionDeclaration[]} {
  return (
    typeof tool === 'object' &&
    tool !== null &&
    'functionDeclarations' in tool &&
    Array.isArray(tool.functionDeclarations)
  );
}

function findToolWithFunctionDeclarations(
  llmRequest: LlmRequest,
): (Tool & {functionDeclarations: FunctionDeclaration[]}) | undefined {
  return llmRequest.config?.tools?.find(isToolWithFunctionDeclarations);
}

function upsertFunctionDeclaration(
  target: FunctionDeclaration[],
  declaration: FunctionDeclaration,
): void {
  if (declaration.name !== undefined) {
    const existingIndex = target.findIndex(
      (existing) => existing.name === declaration.name,
    );
    if (existingIndex !== -1) {
      target[existingIndex] = declaration;
      return;
    }
  }
  target.push(declaration);
}

/**
 * Parameters for {@link registerToolDeclaration}.
 */
export interface RegisterToolDeclarationParams {
  llmRequest: LlmRequest;
  tool: BaseTool;
  declaration: FunctionDeclaration;
}

/**
 * Registers a tool and its function declaration on the request, replacing any
 * existing declaration with the same name.
 */
export function registerToolDeclaration({
  llmRequest,
  tool,
  declaration,
}: RegisterToolDeclarationParams): void {
  if (
    Object.hasOwn(llmRequest.toolsDict, tool.name) &&
    !isInModelTool(llmRequest.toolsDict[tool.name])
  ) {
    logger.warn(
      `Duplicate tool name '${tool.name}': the previously registered tool is shadowed and can no longer be called.`,
    );
  }
  registerTool(llmRequest.toolsDict, tool);

  llmRequest.config ??= {};
  llmRequest.config.tools ??= [];
  const existingTool = findToolWithFunctionDeclarations(llmRequest);
  if (existingTool) {
    upsertFunctionDeclaration(existingTool.functionDeclarations, declaration);
  } else {
    llmRequest.config.tools.push({functionDeclarations: [declaration]});
  }
}

/**
 * Registers a tool in `toolsDict` as an own enumerable property so tool names
 * like `__proto__` do not mutate the dictionary's prototype.
 */
export function registerTool(
  toolsDict: Record<string, BaseTool>,
  tool: BaseTool,
): void {
  Object.defineProperty(toolsDict, tool.name, {
    value: tool,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * Appends tools to the request.
 * @param tools The tools to append.
 */
export function appendTools(llmRequest: LlmRequest, tools: BaseTool[]): void {
  if (!tools?.length) {
    return;
  }

  for (const tool of tools) {
    const declaration = tool._getDeclaration();
    if (declaration) {
      registerToolDeclaration({llmRequest, tool, declaration});
    }
  }
}

/**
 * Sets the output schema for the request.
 *
 * @param schema The JSON Schema object to set as the output schema.
 */
export function setOutputSchema(
  llmRequest: LlmRequest,
  schema: SchemaUnion,
): void {
  if (!llmRequest.config) {
    llmRequest.config = {};
  }
  llmRequest.config.responseSchema = schema;
  llmRequest.config.responseMimeType = 'application/json';
}
