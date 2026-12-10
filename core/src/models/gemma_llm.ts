/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type Content,
  type ContentUnion,
  createPartFromText,
  type FunctionCall,
  type FunctionDeclaration,
  type HttpRetryOptions,
  type Part,
  type PartUnion,
} from '@google/genai';
import {isEqual} from 'lodash-es';

import {InputValidationError} from '../errors/input_validation_error.js';
import {base64Encode} from '../utils/env_aware_utils.js';
import {formatError} from '../utils/error_utils.js';
import {UNSAFE_PROPERTY_KEYS} from '../utils/json_path_tracker.js';
import {logger} from '../utils/logger.js';
import {GoogleLLMVariant} from '../utils/variant_utils.js';
import {Gemini} from './google_llm.js';
import {
  appendInstructions,
  isContentObject,
  type LlmRequest,
} from './llm_request.js';
import type {LlmResponse} from './llm_response.js';

const DEFAULT_GEMMA_MODEL = 'gemma-3-27b-it';
const GEMMA_MODEL_SYMBOL = Symbol.for('google.adk.gemmaModel');

/**
 * Parameters for creating a {@link Gemma} model instance.
 */
export interface GemmaParams {
  /**
   * The name of the Gemma model to use. Defaults to `'gemma-3-27b-it'`.
   */
  model?: string;

  /**
   * The API key to use for the Gemini API. If omitted, checks
   * `GOOGLE_GENAI_API_KEY`, `GOOGLE_API_KEY`, and `GEMINI_API_KEY` in order.
   */
  apiKey?: string;

  /**
   * Additional HTTP headers merged with internal tracking headers.
   */
  headers?: Record<string, string>;

  /**
   * Retry settings forwarded to the underlying `@google/genai` client.
   */
  retryOptions?: HttpRetryOptions;
}

/**
 * Parsed representation of an inline function call emitted by Gemma 3.
 */
export interface GemmaFunctionCallModel {
  /** The target function name. */
  readonly name: string;

  /** The argument object passed to the function. */
  readonly parameters: Record<string, unknown>;
}

/**
 * Result of converting a `Content` item's function call and response parts
 * into text parts for Gemma 3.
 */
export interface ConvertedGemmaContentParts {
  /** Converted parts preserving non-function parts verbatim. */
  readonly parts: Part[];

  /** Whether any `functionResponse` part was encountered. */
  readonly hasFunctionResponsePart: boolean;

  /** Whether any `functionCall` part was encountered. */
  readonly hasFunctionCallPart: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

type JsonContainerFrame =
  | {
      kind: '{';
      startIndex: number;
      state: 'keyOrEnd' | 'key' | 'colon' | 'value' | 'commaOrEnd';
    }
  | {
      kind: '[';
      state: 'valueOrEnd' | 'value' | 'commaOrEnd';
    };

function isJsonWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isDigitCode(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isHexDigitCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x61 && code <= 0x66) ||
    (code >= 0x41 && code <= 0x46)
  );
}

function skipJsonWhitespace(text: string, index: number): number {
  let i = index;
  while (i < text.length && isJsonWhitespaceCode(text.charCodeAt(i))) {
    i += 1;
  }
  return i;
}

function scanJsonStringEnd(text: string, startIndex: number): number {
  let i = startIndex + 1;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f) {
      return -1;
    }
    if (code === 0x22) {
      return i + 1;
    }
    if (code === 0x5c) {
      i += 1;
      if (i >= text.length) {
        return -1;
      }
      const esc = text.charCodeAt(i);
      if (esc === 0x75) {
        if (
          i + 4 >= text.length ||
          !isHexDigitCode(text.charCodeAt(i + 1)) ||
          !isHexDigitCode(text.charCodeAt(i + 2)) ||
          !isHexDigitCode(text.charCodeAt(i + 3)) ||
          !isHexDigitCode(text.charCodeAt(i + 4))
        ) {
          return -1;
        }
        i += 5;
        continue;
      }
      if (
        esc !== 0x22 &&
        esc !== 0x5c &&
        esc !== 0x2f &&
        esc !== 0x62 &&
        esc !== 0x66 &&
        esc !== 0x6e &&
        esc !== 0x72 &&
        esc !== 0x74
      ) {
        return -1;
      }
    }
    i += 1;
  }
  return -1;
}

function scanJsonNumberEnd(text: string, startIndex: number): number {
  let i = startIndex;
  if (text.charCodeAt(i) === 0x2d) {
    i += 1;
  }
  if (i >= text.length || !isDigitCode(text.charCodeAt(i))) {
    return -1;
  }
  if (text.charCodeAt(i) === 0x30) {
    i += 1;
  } else {
    i += 1;
    while (i < text.length && isDigitCode(text.charCodeAt(i))) {
      i += 1;
    }
  }
  if (i < text.length && text.charCodeAt(i) === 0x2e) {
    i += 1;
    if (i >= text.length || !isDigitCode(text.charCodeAt(i))) {
      return -1;
    }
    while (i < text.length && isDigitCode(text.charCodeAt(i))) {
      i += 1;
    }
  }
  if (
    i < text.length &&
    (text.charCodeAt(i) === 0x65 || text.charCodeAt(i) === 0x45)
  ) {
    i += 1;
    if (
      i < text.length &&
      (text.charCodeAt(i) === 0x2b || text.charCodeAt(i) === 0x2d)
    ) {
      i += 1;
    }
    if (i >= text.length || !isDigitCode(text.charCodeAt(i))) {
      return -1;
    }
    while (i < text.length && isDigitCode(text.charCodeAt(i))) {
      i += 1;
    }
  }
  return i;
}

function recordFailedObjectStarts(
  stack: readonly JsonContainerFrame[],
  failedStarts: Set<number>,
): number {
  for (const frame of stack) {
    if (frame.kind === '{') {
      failedStarts.add(frame.startIndex);
    }
  }
  return -1;
}

function scanJsonValue(
  text: string,
  index: number,
  stack: JsonContainerFrame[],
  failedStarts: Set<number>,
): number {
  const code = text.charCodeAt(index);
  if (code === 0x7b) {
    if (failedStarts.has(index)) {
      return -1;
    }
    stack.push({kind: '{', startIndex: index, state: 'keyOrEnd'});
    return index + 1;
  }
  if (code === 0x5b) {
    stack.push({kind: '[', state: 'valueOrEnd'});
    return index + 1;
  }
  if (code === 0x22) {
    return scanJsonStringEnd(text, index);
  }
  if (code === 0x2d || isDigitCode(code)) {
    return scanJsonNumberEnd(text, index);
  }
  if (code === 0x74 && text.startsWith('true', index)) {
    return index + 4;
  }
  if (code === 0x66 && text.startsWith('false', index)) {
    return index + 5;
  }
  if (code === 0x6e && text.startsWith('null', index)) {
    return index + 4;
  }
  return -1;
}

function findValidJsonObjectEnd(
  text: string,
  startIndex: number,
  failedStarts: Set<number>,
): number {
  const stack: JsonContainerFrame[] = [
    {kind: '{', startIndex, state: 'keyOrEnd'},
  ];
  let i = startIndex + 1;

  while (stack.length > 0) {
    i = skipJsonWhitespace(text, i);
    if (i >= text.length) {
      return recordFailedObjectStarts(stack, failedStarts);
    }

    const top = stack[stack.length - 1];
    const code = text.charCodeAt(i);

    if (top.kind === '{') {
      if (top.state === 'colon') {
        if (code !== 0x3a) {
          return recordFailedObjectStarts(stack, failedStarts);
        }
        i += 1;
        top.state = 'value';
        continue;
      }
      if (top.state === 'value') {
        top.state = 'commaOrEnd';
        i = scanJsonValue(text, i, stack, failedStarts);
        if (i === -1) {
          return recordFailedObjectStarts(stack, failedStarts);
        }
        continue;
      }
      if (
        (top.state === 'keyOrEnd' || top.state === 'commaOrEnd') &&
        code === 0x7d
      ) {
        stack.pop();
        i += 1;
        continue;
      }
      if (top.state === 'commaOrEnd') {
        if (code !== 0x2c) {
          return recordFailedObjectStarts(stack, failedStarts);
        }
        i += 1;
        top.state = 'key';
        continue;
      }
      if (code !== 0x22) {
        return recordFailedObjectStarts(stack, failedStarts);
      }
      i = scanJsonStringEnd(text, i);
      if (i === -1) {
        return recordFailedObjectStarts(stack, failedStarts);
      }
      top.state = 'colon';
      continue;
    }

    if (
      (top.state === 'valueOrEnd' || top.state === 'commaOrEnd') &&
      code === 0x5d
    ) {
      stack.pop();
      i += 1;
      continue;
    }
    if (top.state === 'commaOrEnd') {
      if (code !== 0x2c) {
        return recordFailedObjectStarts(stack, failedStarts);
      }
      i += 1;
      top.state = 'value';
      continue;
    }
    top.state = 'commaOrEnd';
    i = scanJsonValue(text, i, stack, failedStarts);
    if (i === -1) {
      return recordFailedObjectStarts(stack, failedStarts);
    }
  }

  return i;
}

function extractMarkdownCodeBlock(text: string): string | undefined {
  const openIndex = text.indexOf('```');
  if (openIndex === -1) {
    return undefined;
  }

  let contentStart = openIndex + 3;
  if (text.startsWith('json', contentStart)) {
    contentStart += 4;
  } else if (text.startsWith('tool_code', contentStart)) {
    contentStart += 9;
  }

  const closeIndex = text.indexOf('```', contentStart);
  if (closeIndex === -1) {
    return undefined;
  }

  return text.slice(contentStart, closeIndex).trim();
}

function sanitizeJsonObject(
  record: Record<string, unknown>,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (UNSAFE_PROPERTY_KEYS.has(key)) {
      continue;
    }
    Object.defineProperty(sanitized, key, {
      value: sanitizeJsonValue(entry),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return sanitized;
}

function sanitizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeJsonValue);
  }
  if (isPlainObject(value)) {
    return sanitizeJsonObject(value);
  }
  return value;
}

function stripNullishFields(
  value: unknown,
  ancestors: WeakSet<object> = new WeakSet(),
): unknown {
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      return undefined;
    }
    ancestors.add(value);
    try {
      return value
        .map((item) => stripNullishFields(item, ancestors))
        .filter((item) => item !== undefined);
    } finally {
      ancestors.delete(value);
    }
  }

  if (isPlainObject(value)) {
    if (ancestors.has(value)) {
      return undefined;
    }
    ancestors.add(value);
    try {
      const cleaned: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        if (entry === undefined || entry === null) {
          continue;
        }
        const stripped = stripNullishFields(entry, ancestors);
        if (stripped !== undefined) {
          Object.defineProperty(cleaned, key, {
            value: stripped,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
      }
      return cleaned;
    } finally {
      ancestors.delete(value);
    }
  }

  return value;
}

function serializeFunctionCall(functionCall: FunctionCall): string {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(functionCall)) {
    if (value !== undefined && value !== null) {
      Object.defineProperty(cleaned, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  return JSON.stringify(cleaned);
}

function normalizeFunctionResponseValue(
  value: unknown,
  ancestors: Set<object>,
): unknown {
  if (value === null) {
    return null;
  }
  if (typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }
  if (
    typeof value === 'bigint' ||
    typeof value === 'symbol' ||
    typeof value === 'function'
  ) {
    return String(value);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  }
  if (value instanceof RegExp) {
    return value.toString();
  }
  if (value instanceof Error) {
    return formatError(value);
  }
  if (value instanceof Uint8Array) {
    return base64Encode(value);
  }
  if (ArrayBuffer.isView(value)) {
    return base64Encode(
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
    );
  }
  if (value instanceof ArrayBuffer) {
    return base64Encode(new Uint8Array(value));
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  if (ancestors.has(value)) {
    return '[Circular]';
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) =>
        item === undefined
          ? null
          : normalizeFunctionResponseValue(item, ancestors),
      );
    }
    if (value instanceof Set) {
      return Array.from(value, (item) =>
        item === undefined
          ? null
          : normalizeFunctionResponseValue(item, ancestors),
      );
    }
    if (value instanceof Map) {
      const normalizedMap: Record<string, unknown> = {};
      for (const [k, v] of value.entries()) {
        if (v === undefined) {
          continue;
        }
        Object.defineProperty(normalizedMap, String(k), {
          value: normalizeFunctionResponseValue(v, ancestors),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      return normalizedMap;
    }

    const toJson = Reflect.get(value, 'toJSON');
    if (typeof toJson === 'function') {
      const jsonValue: unknown = Reflect.apply(toJson, value, []);
      if (jsonValue !== value) {
        return jsonValue === undefined
          ? null
          : normalizeFunctionResponseValue(jsonValue, ancestors);
      }
    }

    const keys = Object.keys(value);
    if (!isPlainObject(value) && keys.length === 0) {
      return String(value);
    }

    const normalized: Record<string, unknown> = {};
    for (const key of keys) {
      let propValue: unknown;
      try {
        propValue = Reflect.get(value, key);
      } catch {
        propValue = '[Unreadable]';
      }
      if (propValue === undefined) {
        continue;
      }
      Object.defineProperty(normalized, key, {
        value: normalizeFunctionResponseValue(propValue, ancestors),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return normalized;
  } finally {
    ancestors.delete(value);
  }
}

function toPart(part: PartUnion): Part {
  return typeof part === 'string' ? createPartFromText(part) : {...part};
}

function systemInstructionToParts(
  systemInstruction: ContentUnion | null | undefined,
): Part[] {
  if (systemInstruction == null) {
    return [];
  }
  if (typeof systemInstruction === 'string') {
    return systemInstruction.length > 0
      ? [createPartFromText(systemInstruction)]
      : [];
  }
  if (Array.isArray(systemInstruction)) {
    return systemInstruction.map(toPart);
  }
  if (isContentObject(systemInstruction)) {
    return (systemInstruction.parts ?? []).map(toPart);
  }
  return [toPart(systemInstruction)];
}

/**
 * Type guard to check if an object is an instance of {@link Gemma}.
 *
 * @param obj The object to check.
 * @returns True if `obj` is a {@link Gemma} instance, false otherwise.
 */
export function isGemma(obj: unknown): obj is Gemma {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    GEMMA_MODEL_SYMBOL in obj &&
    obj[GEMMA_MODEL_SYMBOL] === true
  );
}

/**
 * Parses and validates a JSON string representing an inline Gemma function
 * call (`{"name" | "function": string, "parameters" | "args": object}`).
 *
 * @param jsonText JSON text extracted from a model response.
 * @returns Validated {@link GemmaFunctionCallModel}.
 * @throws {SyntaxError} When `jsonText` is not valid JSON.
 * @throws {InputValidationError} When the parsed JSON does not match the
 *     expected function-call shape.
 */
export function parseGemmaFunctionCall(
  jsonText: string,
): GemmaFunctionCallModel {
  const parsed: unknown = JSON.parse(jsonText);
  if (!isPlainObject(parsed)) {
    throw new InputValidationError(
      'Gemma function call must be a JSON object.',
    );
  }

  const rawName = Object.hasOwn(parsed, 'name')
    ? parsed['name']
    : Object.hasOwn(parsed, 'function')
      ? parsed['function']
      : undefined;
  if (typeof rawName !== 'string' || rawName.trim().length === 0) {
    throw new InputValidationError(
      'Gemma function call must include a non-empty string "name" or "function" field.',
    );
  }

  const rawParameters = Object.hasOwn(parsed, 'parameters')
    ? parsed['parameters']
    : Object.hasOwn(parsed, 'args')
      ? parsed['args']
      : undefined;
  if (!isPlainObject(rawParameters)) {
    throw new InputValidationError(
      'Gemma function call must include an object "parameters" or "args" field.',
    );
  }

  return {name: rawName, parameters: sanitizeJsonObject(rawParameters)};
}

/**
 * Finds and returns the last valid JSON object substring in `text`.
 *
 * @param text Input text potentially containing embedded JSON objects.
 * @returns The last valid JSON object substring, or `undefined` if none exist.
 */
export function getLastValidJsonSubstring(text: string): string | undefined {
  const lastCloseBraceIndex = text.lastIndexOf('}');
  if (lastCloseBraceIndex === -1) {
    return undefined;
  }

  const failedStarts = new Set<number>();
  let lastStart = -1;
  let lastEnd = -1;
  let startPos = 0;

  while (startPos <= lastCloseBraceIndex) {
    const firstBraceIndex = text.indexOf('{', startPos);
    if (firstBraceIndex === -1 || firstBraceIndex >= lastCloseBraceIndex) {
      break;
    }

    if (failedStarts.has(firstBraceIndex)) {
      startPos = firstBraceIndex + 1;
      continue;
    }

    const endIndex = findValidJsonObjectEnd(
      text,
      firstBraceIndex,
      failedStarts,
    );
    if (endIndex === -1) {
      startPos = firstBraceIndex + 1;
      continue;
    }

    lastStart = firstBraceIndex;
    lastEnd = endIndex;
    startPos = endIndex;
  }

  return lastStart !== -1 ? text.slice(lastStart, lastEnd) : undefined;
}

/**
 * Serializes a tool response payload as JSON text readable by Gemma 3.
 *
 * @param response The payload returned by a tool execution.
 * @returns JSON string representation safe for non-JSON runtime values.
 */
export function functionResponseToJson(response: unknown): string {
  if (response === undefined || response === null) {
    return 'null';
  }
  try {
    const normalized = normalizeFunctionResponseValue(
      response,
      new Set<object>(),
    );
    return JSON.stringify(normalized) ?? 'null';
  } catch {
    return JSON.stringify(String(response));
  }
}

/**
 * Converts `functionCall` and `functionResponse` parts within a `Content` item
 * into text parts that Gemma 3 can consume.
 *
 * @param contentItem The original `Content` item.
 * @returns Converted parts and flags indicating whether function call or
 *     response parts were present.
 */
export function convertContentPartsForGemma(
  contentItem: Content,
): ConvertedGemmaContentParts {
  const newParts: Part[] = [];
  let hasFunctionResponsePart = false;
  let hasFunctionCallPart = false;

  for (const part of contentItem.parts ?? []) {
    if (part.functionResponse) {
      hasFunctionResponsePart = true;
      const responseText =
        `Invoking tool \`${part.functionResponse.name ?? ''}\` produced: ` +
        `\`${functionResponseToJson(part.functionResponse.response)}\`.`;
      newParts.push(createPartFromText(responseText));
    } else if (part.functionCall) {
      hasFunctionCallPart = true;
      newParts.push(
        createPartFromText(serializeFunctionCall(part.functionCall)),
      );
    } else {
      newParts.push({...part});
    }
  }

  return {
    parts: newParts,
    hasFunctionResponsePart,
    hasFunctionCallPart,
  };
}

/**
 * Builds the system instruction text describing available functions for Gemma 3.
 *
 * @param functionDeclarations Declarations extracted from request tools.
 * @returns Formatted instruction string, or `''` when no declarations exist.
 */
export function buildGemmaFunctionSystemInstruction(
  functionDeclarations: readonly FunctionDeclaration[],
): string {
  if (functionDeclarations.length === 0) {
    return '';
  }

  const serializedDeclarations = functionDeclarations
    .map((func) => JSON.stringify(stripNullishFields(func)))
    .join(',\n');

  return (
    `You have access to the following functions:\n[${serializedDeclarations}\n]\n` +
    'When you call a function, you MUST respond in the format of: ' +
    '{"name": function name, "parameters": object of argument name and its value}\n' +
    'When you call a function, you MUST NOT include any other text in the response.\n'
  );
}

/**
 * Converts tool calls/responses in `llmRequest.contents` to text parts, moves
 * `config.tools` function declarations into the system instruction, and clears
 * `config.tools`.
 *
 * @param llmRequest The request to transform in place.
 */
export function moveFunctionCallsIntoSystemInstruction(
  llmRequest: LlmRequest,
): void {
  const newContents: Content[] = [];
  for (const contentItem of llmRequest.contents) {
    const {parts, hasFunctionResponsePart, hasFunctionCallPart} =
      convertContentPartsForGemma(contentItem);

    if (hasFunctionResponsePart) {
      if (parts.length > 0) {
        newContents.push({role: 'user', parts});
      }
    } else if (hasFunctionCallPart) {
      if (parts.length > 0) {
        newContents.push({role: 'model', parts});
      }
    } else {
      newContents.push(contentItem);
    }
  }
  llmRequest.contents = newContents;

  const tools = llmRequest.config?.tools;
  if (!tools || tools.length === 0) {
    return;
  }

  const allFunctionDeclarations: FunctionDeclaration[] = [];
  for (const toolItem of tools) {
    if (
      typeof toolItem === 'object' &&
      toolItem !== null &&
      'functionDeclarations' in toolItem &&
      Array.isArray(toolItem.functionDeclarations)
    ) {
      allFunctionDeclarations.push(...toolItem.functionDeclarations);
    }
  }

  if (allFunctionDeclarations.length > 0) {
    const systemInstruction = buildGemmaFunctionSystemInstruction(
      allFunctionDeclarations,
    );
    appendInstructions(llmRequest, [systemInstruction]);
  }

  if (llmRequest.config) {
    delete llmRequest.config.tools;
  }
}

/**
 * Preprocesses an {@link LlmRequest} for Gemma 3 by moving tool declarations
 * and function history into text prompts and prepending `systemInstruction` as
 * an initial `user` content item once.
 *
 * @param llmRequest The request to preprocess in place.
 */
export function preprocessGemmaRequest(llmRequest: LlmRequest): void {
  moveFunctionCallsIntoSystemInstruction(llmRequest);

  const systemInstruction = llmRequest.config?.systemInstruction;
  if (systemInstruction != null) {
    const parts = systemInstructionToParts(systemInstruction);
    if (parts.length > 0) {
      const instructionContent: Content = {role: 'user', parts};
      if (
        llmRequest.contents.length === 0 ||
        !isEqual(llmRequest.contents[0], instructionContent)
      ) {
        llmRequest.contents = [instructionContent, ...llmRequest.contents];
      }
    }
  }
  if (llmRequest.config) {
    delete llmRequest.config.systemInstruction;
  }
}

/**
 * Extracts an inline JSON function call from a completed single-text-part Gemma
 * response and replaces the response's parts with a `functionCall` part.
 *
 * Partial streaming chunks (`partial: true`) and turn-complete markers
 * (`turnComplete: true`) are left untouched.
 *
 * @param llmResponse The response to inspect and update in place.
 */
export function extractFunctionCallsFromResponse(
  llmResponse: LlmResponse,
): void {
  if (llmResponse.partial || llmResponse.turnComplete === true) {
    return;
  }

  const content = llmResponse.content;
  const parts = content?.parts;
  if (!content || !parts || parts.length !== 1) {
    return;
  }

  const responseText = parts[0]?.text;
  if (!responseText) {
    return;
  }

  try {
    const blockContent = extractMarkdownCodeBlock(responseText);
    const jsonCandidate =
      blockContent !== undefined
        ? blockContent
        : getLastValidJsonSubstring(responseText);
    if (!jsonCandidate) {
      return;
    }

    const parsed = parseGemmaFunctionCall(jsonCandidate);
    const functionCall: FunctionCall = {
      name: parsed.name,
      args: parsed.parameters,
    };
    content.parts = [{functionCall}];
  } catch (error: unknown) {
    logger.debug(
      `Error attempting to parse JSON into function call. Leaving as text response. ${formatError(error)}`,
    );
  }
}

function cloneRequestForGemma(llmRequest: LlmRequest): LlmRequest {
  const clonedConfig = llmRequest.config
    ? {
        ...llmRequest.config,
        ...(llmRequest.config.tools
          ? {tools: [...llmRequest.config.tools]}
          : {}),
        ...(llmRequest.config.httpOptions
          ? {httpOptions: {...llmRequest.config.httpOptions}}
          : {}),
        ...(llmRequest.config.labels
          ? {labels: {...llmRequest.config.labels}}
          : {}),
      }
    : undefined;

  return {
    ...llmRequest,
    contents: llmRequest.contents.map((content) =>
      content.parts
        ? {...content, parts: content.parts.map((part) => ({...part}))}
        : {...content},
    ),
    config: clonedConfig,
    toolsDict: {...llmRequest.toolsDict},
  };
}

/**
 * Integration for Gemma 3 models exposed via the Gemini API.
 *
 * Gemma 3 models do not support native `systemInstruction` or native API tool
 * calling. This model converts system instructions into an initial `user`
 * message, serializes tool declarations and function history into text prompts,
 * and parses JSON function calls out of completed model text responses. Only
 * the Gemini API backend is supported.
 */
export class Gemma extends Gemini {
  readonly [GEMMA_MODEL_SYMBOL] = true;

  /**
   * Model name patterns supported by {@link Gemma}.
   */
  static override readonly supportedModels: Array<string | RegExp> = [
    /^gemma-3[a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*$/,
  ];

  /**
   * Creates a {@link Gemma} model backed by the Gemini API.
   *
   * @param params Configuration options for the Gemma model.
   * @throws {InputValidationError} When an explicit `model` string is empty or
   *     whitespace-only.
   */
  constructor({model, apiKey, headers, retryOptions}: GemmaParams = {}) {
    if (model !== undefined && model.trim() === '') {
      throw new InputValidationError(
        'Gemma model name must be a non-empty string.',
      );
    }

    super({
      model: model ?? DEFAULT_GEMMA_MODEL,
      apiKey,
      headers,
      retryOptions,
      vertexai: false,
      useInteractionsApi: false,
    });
  }

  /**
   * Always returns `GoogleLLMVariant.GEMINI_API` because Vertex AI is not
   * supported for Gemma models.
   */
  override get apiBackend(): GoogleLLMVariant {
    return GoogleLLMVariant.GEMINI_API;
  }

  /**
   * Applies Gemma prompt-based instruction and tool preprocessing before
   * running standard Gemini API request sanitization.
   */
  protected override preprocessRequest(llmRequest: LlmRequest): void {
    preprocessGemmaRequest(llmRequest);
    super.preprocessRequest(llmRequest);
  }

  /**
   * Sends a request to the Gemma model via the Gemini API and extracts any
   * inline JSON function calls from completed responses.
   *
   * @param llmRequest The request to send to the Gemma model.
   * @param stream Whether to stream partial responses before the final response.
   * @param abortSignal Optional signal to cancel the underlying API request.
   * @yields Each {@link LlmResponse} produced by the model.
   * @throws {InputValidationError} When the resolved model name does not start
   *     with `'gemma-'`.
   */
  override async *generateContentAsync(
    llmRequest: LlmRequest,
    stream = false,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void> {
    const model = llmRequest.model ?? this.model;
    if (!model.startsWith('gemma-')) {
      throw new InputValidationError(
        `Requesting a non-Gemma model (${model}) with the Gemma LLM is not supported.`,
      );
    }

    const clonedRequest = cloneRequestForGemma(llmRequest);
    for await (const response of super.generateContentAsync(
      clonedRequest,
      stream,
      abortSignal,
    )) {
      extractFunctionCallsFromResponse(response);
      yield response;
    }
  }
}
