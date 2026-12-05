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
  Part,
  PartUnion,
  SchemaUnion,
  Tool,
} from '@google/genai';

import type {ContextCacheConfig} from '../agents/context_cache_config.js';
import type {BaseTool} from '../tools/base_tool.js';
import {isInModelTool} from '../tools/in_model_tool.js';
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
 * Distinguishes a `Content` object from a `Part` within `ContentUnion`.
 * Neither `parts` nor `role` exists on `@google/genai`'s `Part`.
 */
export function isContentObject(value: Content | Part): value is Content {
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

/**
 * Appends instructions to the system instruction.
 * @param instructions The instructions to append.
 */
export function appendInstructions(
  llmRequest: LlmRequest,
  instructions: string[],
): void {
  if (!llmRequest.config) {
    llmRequest.config = {};
  }
  const newInstructions = instructions.join('\n\n');
  const existing = llmRequest.config.systemInstruction;
  if (!existing) {
    llmRequest.config.systemInstruction = newInstructions;
  } else if (typeof existing === 'string') {
    llmRequest.config.systemInstruction = `${existing}\n\n${newInstructions}`;
  } else if (Array.isArray(existing)) {
    llmRequest.config.systemInstruction = [
      ...existing,
      {text: newInstructions},
    ];
  } else if (isContentObject(existing)) {
    llmRequest.config.systemInstruction = {
      ...existing,
      parts: [...(existing.parts ?? []), {text: newInstructions}],
    };
  } else {
    llmRequest.config.systemInstruction = [existing, {text: newInstructions}];
  }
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
