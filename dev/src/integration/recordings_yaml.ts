/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {LlmRequest, LlmResponse, State} from '@google/adk';
import type {
  Content,
  FunctionCall,
  FunctionResponse,
  LiveConnectConfig,
} from '@google/genai';
import * as yaml from 'js-yaml';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {z} from 'zod';
import type {
  LlmRecording,
  Recording,
  Recordings,
  ToolRecording,
} from './test_types.js';

/** Supported streaming modes for recording and replay files. */
export type RecordingStreamingMode = 'none' | 'sse';

/** Parsed recording or replay configuration extracted from session state. */
export interface RecordingSessionConfig {
  dir: string;
  userMessageIndex: number;
  rawStreamingMode: unknown;
  rawConfig: Record<string, unknown>;
}

const NON_STREAMING_RECORDINGS_FILE = 'generated-recordings.yaml';
const STREAMING_RECORDINGS_FILE = 'generated-recordings-sse.yaml';

const RecordingsWrapperSchema = z.strictObject({
  recordings: z.array(z.unknown()).optional(),
});

const RecordingWrapperSchema = z.strictObject({
  user_message_index: z.unknown().optional(),
  userMessageIndex: z.unknown().optional(),
  agent_name: z.unknown().optional(),
  agentName: z.unknown().optional(),
  llm_recording: z.unknown().optional(),
  llmRecording: z.unknown().optional(),
  tool_recording: z.unknown().optional(),
  toolRecording: z.unknown().optional(),
});

const LlmRecordingWrapperSchema = z.strictObject({
  llm_request: z.unknown().optional(),
  llmRequest: z.unknown().optional(),
  llm_responses: z.unknown().optional(),
  llmResponses: z.unknown().optional(),
  llm_response: z.unknown().optional(),
  llmResponse: z.unknown().optional(),
});

const ToolRecordingWrapperSchema = z.strictObject({
  tool_call: z.unknown().optional(),
  toolCall: z.unknown().optional(),
  tool_response: z.unknown().optional(),
  toolResponse: z.unknown().optional(),
});

/**
 * Schema keywords whose value is a map keyed by user-defined property or
 * definition names that must remain verbatim while each value is normalized as
 * a nested schema.
 */
const SCHEMA_MAP_KEYWORDS = new Set([
  'properties',
  '$defs',
  'definitions',
  'patternProperties',
  'dependentSchemas',
]);

/** Schema keywords whose value is a single nested schema (or tuple/boolean). */
const SINGLE_SCHEMA_KEYWORDS = new Set([
  'items',
  'additionalProperties',
  'additionalItems',
  'unevaluatedProperties',
  'unevaluatedItems',
  'propertyNames',
  'contains',
  'if',
  'then',
  'else',
  'not',
]);

/** Schema keywords whose value is an array of nested schemas. */
const SCHEMA_ARRAY_KEYWORDS = new Set([
  'anyOf',
  'allOf',
  'oneOf',
  'prefixItems',
]);

/** Schema keywords holding literal user-defined example/default values. */
const VERBATIM_SCHEMA_VALUE_KEYWORDS = new Set([
  'default',
  'example',
  'examples',
  'const',
  'enum',
]);

/** Checks whether `value` is a plain object (with standard or null prototype). */
export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

/**
 * Defines `key` as an own enumerable data property on `target` so setting
 * special property names cannot trigger prototype mutation.
 */
export function setOwnProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/** Formats an unknown thrown value into a readable error message. */
export function getErrorMessage(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string' &&
    error.message.length > 0
  ) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.name || 'Error';
  }
  if (typeof error === 'string') {
    return error;
  }
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/** Returns whether `error` represents a missing-file (`ENOENT`) error. */
export function isFileNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

/** Resolves and validates the streaming mode from session config. */
export function resolveStreamingMode(
  rawStreamingMode: unknown,
): RecordingStreamingMode {
  if (rawStreamingMode === undefined || rawStreamingMode === 'none') {
    return 'none';
  }
  if (rawStreamingMode === 'sse') {
    return 'sse';
  }
  const renderedMode =
    typeof rawStreamingMode === 'string'
      ? rawStreamingMode
      : (JSON.stringify(rawStreamingMode) ?? String(rawStreamingMode));
  throw new Error(`Unsupported streaming mode: ${renderedMode}`);
}

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function readConfigAlias(
  record: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
  stateKey: string,
): unknown {
  const camelValue = Object.hasOwn(record, camelKey)
    ? record[camelKey]
    : undefined;
  const snakeValue = Object.hasOwn(record, snakeKey)
    ? record[snakeKey]
    : undefined;
  if (camelValue !== undefined && snakeValue !== undefined) {
    if (!Object.is(camelValue, snakeValue)) {
      throw new Error(
        `Invalid ${stateKey}: conflicting duplicate keys "${camelKey}" and "${snakeKey}".`,
      );
    }
    return camelValue;
  }
  return camelValue !== undefined ? camelValue : snakeValue;
}

/**
 * Extracts and validates a recording or replay config object from session
 * state under `stateKey`.
 */
export function parseRecordingSessionConfig(
  state: State,
  stateKey: string,
): RecordingSessionConfig | undefined {
  const rawConfig = state.get(stateKey);
  if (!isPlainObject(rawConfig)) {
    return undefined;
  }
  const dir = rawConfig['dir'];
  if (typeof dir !== 'string') {
    return undefined;
  }
  if (hasControlCharacters(dir)) {
    throw new Error(
      `Invalid ${stateKey}: dir must not contain control characters.`,
    );
  }
  if (dir.trim().length === 0) {
    return undefined;
  }
  const msgIndex = readConfigAlias(
    rawConfig,
    'userMessageIndex',
    'user_message_index',
    stateKey,
  );
  const rawStreamingMode = readConfigAlias(
    rawConfig,
    'streamingMode',
    'streaming_mode',
    stateKey,
  );
  if (
    typeof msgIndex !== 'number' ||
    !Number.isInteger(msgIndex) ||
    msgIndex < 0
  ) {
    return undefined;
  }
  return {
    dir,
    userMessageIndex: msgIndex,
    rawStreamingMode,
    rawConfig,
  };
}

/** Resolves the recordings YAML file path for `caseDir` and `streamingMode`. */
export function resolveRecordingsFilePath(
  caseDir: string,
  streamingMode: unknown,
): string {
  const mode = resolveStreamingMode(streamingMode);
  const fileName =
    mode === 'sse' ? STREAMING_RECORDINGS_FILE : NON_STREAMING_RECORDINGS_FILE;
  return path.join(caseDir, fileName);
}

function toCamelCaseKey(key: string): string {
  return key.replace(/(?<=[^_])_([a-z0-9])/g, (_match, letter: string) =>
    letter.toUpperCase(),
  );
}

function toSnakeCaseKey(key: string): string {
  return key
    .replace(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/g, '_')
    .toLowerCase();
}

function assertNoProtoKeys(value: unknown, seen = new WeakSet<object>()): void {
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return;
    }
    seen.add(value);
    for (const item of value) {
      assertNoProtoKeys(item, seen);
    }
    return;
  }
  if (typeof value !== 'object' || value === null) {
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Object.hasOwn(value, '__proto__')) {
    throw new Error('Recordings data contains disallowed key "__proto__".');
  }
  for (const child of Object.values(value)) {
    assertNoProtoKeys(child, seen);
  }
}

interface ConvertOptions {
  direction: 'toCamel' | 'toSnake';
  stripNullOnSdk: boolean;
  redactSensitive: boolean;
  excludeLabels: boolean;
  seen: WeakSet<object>;
}

function withCycleGuard<T>(obj: object, seen: WeakSet<object>, fn: () => T): T {
  if (seen.has(obj)) {
    throw new Error('Cannot process cyclic object in recordings.');
  }
  seen.add(obj);
  try {
    return fn();
  } finally {
    seen.delete(obj);
  }
}

function formatKey(key: string, direction: 'toCamel' | 'toSnake'): string {
  return direction === 'toCamel' ? toCamelCaseKey(key) : toSnakeCaseKey(key);
}

function hasToJson(value: object): value is {toJSON: () => unknown} {
  return 'toJSON' in value && typeof value.toJSON === 'function';
}

/**
 * Clones arbitrary user-defined maps and values (such as `toolCall.args`,
 * `toolResponse.response`, `config.labels`, `customMetadata`, and schema
 * `default` values) into JSON-compatible plain data while preserving keys
 * and explicit `null` values.
 */
function cloneUserValue(value: unknown, seen: WeakSet<object>): unknown {
  if (
    value === undefined ||
    typeof value === 'function' ||
    typeof value === 'symbol'
  ) {
    return undefined;
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return withCycleGuard(value, seen, () =>
      value
        .map((item) => cloneUserValue(item, seen))
        .filter((item) => item !== undefined),
    );
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  return withCycleGuard(value, seen, () => {
    if (!isPlainObject(value) && hasToJson(value)) {
      const jsonValue = value.toJSON();
      if (jsonValue !== value) {
        return cloneUserValue(jsonValue, seen);
      }
    }
    const result: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (key === '__proto__' || entryValue === undefined) {
        continue;
      }
      const cloned = cloneUserValue(entryValue, seen);
      if (cloned !== undefined) {
        setOwnProperty(result, key, cloned);
      }
    }
    return result;
  });
}

function convertGenericSdkValue(value: unknown, opts: ConvertOptions): unknown {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return opts.stripNullOnSdk ? undefined : null;
  }
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return withCycleGuard(value, opts.seen, () =>
      value
        .map((item) => convertGenericSdkValue(item, opts))
        .filter((item) => item !== undefined),
    );
  }
  if (!isPlainObject(value)) {
    return undefined;
  }
  return withCycleGuard(value, opts.seen, () => {
    const result: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (key === '__proto__') {
        continue;
      }
      const converted = convertGenericSdkValue(entryValue, opts);
      if (converted !== undefined) {
        setOwnProperty(result, formatKey(key, opts.direction), converted);
      }
    }
    return result;
  });
}

function convertSchemaValue(value: unknown, opts: ConvertOptions): unknown {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return opts.stripNullOnSdk ? undefined : null;
  }
  if (Array.isArray(value)) {
    return withCycleGuard(value, opts.seen, () =>
      value
        .map((item) => convertSchemaValue(item, opts))
        .filter((item) => item !== undefined),
    );
  }
  if (!isPlainObject(value)) {
    return typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
      ? value
      : undefined;
  }
  return withCycleGuard(value, opts.seen, () => {
    const result: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (key === '__proto__' || entryValue === undefined) {
        continue;
      }
      const camelKey = toCamelCaseKey(key);
      const outputKey = formatKey(key, opts.direction);

      if (VERBATIM_SCHEMA_VALUE_KEYWORDS.has(camelKey)) {
        const cloned = cloneUserValue(entryValue, opts.seen);
        if (cloned !== undefined) {
          setOwnProperty(result, outputKey, cloned);
        }
        continue;
      }
      if (entryValue === null && opts.stripNullOnSdk) {
        continue;
      }

      if (SCHEMA_MAP_KEYWORDS.has(camelKey) && isPlainObject(entryValue)) {
        const mapped = withCycleGuard(entryValue, opts.seen, () => {
          const mapOut: Record<string, unknown> = {};
          for (const [propName, propSchema] of Object.entries(entryValue)) {
            if (propName === '__proto__' || propSchema === undefined) {
              continue;
            }
            const convertedProp = convertSchemaValue(propSchema, opts);
            if (convertedProp !== undefined) {
              // Preserve user-defined property/definition names verbatim.
              setOwnProperty(mapOut, propName, convertedProp);
            }
          }
          return mapOut;
        });
        setOwnProperty(result, outputKey, mapped);
      } else if (SINGLE_SCHEMA_KEYWORDS.has(camelKey)) {
        const converted = convertSchemaValue(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      } else if (
        SCHEMA_ARRAY_KEYWORDS.has(camelKey) &&
        Array.isArray(entryValue)
      ) {
        const convertedArray = withCycleGuard(entryValue, opts.seen, () =>
          entryValue
            .map((branch) => convertSchemaValue(branch, opts))
            .filter((branch) => branch !== undefined),
        );
        setOwnProperty(result, outputKey, convertedArray);
      } else {
        const converted = convertGenericSdkValue(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      }
    }
    return result;
  });
}

function convertFunctionCall(
  value: unknown,
  opts: ConvertOptions,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  return withCycleGuard(value, opts.seen, () => {
    const result: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (key === '__proto__' || entryValue === undefined) {
        continue;
      }
      if (entryValue === null && opts.stripNullOnSdk) {
        continue;
      }
      const camelKey = toCamelCaseKey(key);
      const outputKey = formatKey(key, opts.direction);
      if (camelKey === 'args') {
        const clonedArgs = cloneUserValue(entryValue, opts.seen);
        if (clonedArgs !== undefined) {
          setOwnProperty(result, outputKey, clonedArgs);
        }
      } else {
        const converted = convertGenericSdkValue(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      }
    }
    return result;
  });
}

function convertFunctionResponse(
  value: unknown,
  opts: ConvertOptions,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  return withCycleGuard(value, opts.seen, () => {
    const result: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (key === '__proto__' || entryValue === undefined) {
        continue;
      }
      if (entryValue === null && opts.stripNullOnSdk) {
        continue;
      }
      const camelKey = toCamelCaseKey(key);
      const outputKey = formatKey(key, opts.direction);
      if (camelKey === 'response') {
        const clonedResponse = cloneUserValue(entryValue, opts.seen);
        if (clonedResponse !== undefined) {
          setOwnProperty(result, outputKey, clonedResponse);
        }
      } else {
        const converted = convertGenericSdkValue(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      }
    }
    return result;
  });
}

function convertPart(
  value: unknown,
  opts: ConvertOptions,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  return withCycleGuard(value, opts.seen, () => {
    const result: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (key === '__proto__' || entryValue === undefined) {
        continue;
      }
      if (entryValue === null && opts.stripNullOnSdk) {
        continue;
      }
      const camelKey = toCamelCaseKey(key);
      const outputKey = formatKey(key, opts.direction);
      if (camelKey === 'functionCall') {
        const converted = convertFunctionCall(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      } else if (camelKey === 'functionResponse') {
        const converted = convertFunctionResponse(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      } else if (camelKey === 'partMetadata') {
        const cloned = cloneUserValue(entryValue, opts.seen);
        if (cloned !== undefined) {
          setOwnProperty(result, outputKey, cloned);
        }
      } else {
        const converted = convertGenericSdkValue(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      }
    }
    return result;
  });
}

function convertContent(
  value: unknown,
  opts: ConvertOptions,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  return withCycleGuard(value, opts.seen, () => {
    const result: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (key === '__proto__' || entryValue === undefined) {
        continue;
      }
      if (entryValue === null && opts.stripNullOnSdk) {
        continue;
      }
      const camelKey = toCamelCaseKey(key);
      const outputKey = formatKey(key, opts.direction);
      if (camelKey === 'parts' && Array.isArray(entryValue)) {
        const convertedParts = withCycleGuard(entryValue, opts.seen, () =>
          entryValue
            .map((part) => convertPart(part, opts))
            .filter(
              (part): part is Record<string, unknown> => part !== undefined,
            ),
        );
        setOwnProperty(result, outputKey, convertedParts);
      } else {
        const converted = convertGenericSdkValue(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      }
    }
    return result;
  });
}

function convertSystemInstruction(
  value: unknown,
  opts: ConvertOptions,
): unknown {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return withCycleGuard(value, opts.seen, () =>
      value
        .map((item) =>
          typeof item === 'string' ? item : convertPart(item, opts),
        )
        .filter((item) => item !== undefined),
    );
  }
  if (isPlainObject(value)) {
    if (Object.hasOwn(value, 'parts') || Object.hasOwn(value, 'role')) {
      return convertContent(value, opts);
    }
    return convertPart(value, opts);
  }
  return undefined;
}

function convertFunctionDeclaration(
  value: unknown,
  opts: ConvertOptions,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  return withCycleGuard(value, opts.seen, () => {
    const result: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (key === '__proto__' || entryValue === undefined) {
        continue;
      }
      if (entryValue === null && opts.stripNullOnSdk) {
        continue;
      }
      const camelKey = toCamelCaseKey(key);
      const outputKey = formatKey(key, opts.direction);
      if (camelKey === 'parameters' || camelKey === 'response') {
        const converted = convertSchemaValue(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      } else if (
        camelKey === 'parametersJsonSchema' ||
        camelKey === 'responseJsonSchema'
      ) {
        const cloned = cloneUserValue(entryValue, opts.seen);
        if (cloned !== undefined) {
          setOwnProperty(result, outputKey, cloned);
        }
      } else {
        const converted = convertGenericSdkValue(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      }
    }
    return result;
  });
}

function convertTool(
  value: unknown,
  opts: ConvertOptions,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  return withCycleGuard(value, opts.seen, () => {
    const result: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (key === '__proto__' || entryValue === undefined) {
        continue;
      }
      if (entryValue === null && opts.stripNullOnSdk) {
        continue;
      }
      const camelKey = toCamelCaseKey(key);
      const outputKey = formatKey(key, opts.direction);
      if (camelKey === 'functionDeclarations' && Array.isArray(entryValue)) {
        const convertedDecls = withCycleGuard(entryValue, opts.seen, () =>
          entryValue
            .map((decl) => convertFunctionDeclaration(decl, opts))
            .filter(
              (decl): decl is Record<string, unknown> => decl !== undefined,
            ),
        );
        setOwnProperty(result, outputKey, convertedDecls);
      } else {
        const converted = convertGenericSdkValue(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      }
    }
    return result;
  });
}

function convertConfigObject(
  value: unknown,
  opts: ConvertOptions,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  return withCycleGuard(value, opts.seen, () => {
    const result: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (key === '__proto__' || entryValue === undefined) {
        continue;
      }
      if (entryValue === null && opts.stripNullOnSdk) {
        continue;
      }
      const camelKey = toCamelCaseKey(key);
      if (
        camelKey === 'abortSignal' ||
        (opts.redactSensitive && camelKey === 'httpOptions') ||
        (opts.excludeLabels && camelKey === 'labels')
      ) {
        continue;
      }
      const outputKey = formatKey(key, opts.direction);
      if (camelKey === 'labels' || camelKey === 'responseJsonSchema') {
        const cloned = cloneUserValue(entryValue, opts.seen);
        if (cloned !== undefined) {
          setOwnProperty(result, outputKey, cloned);
        }
      } else if (camelKey === 'responseSchema') {
        const converted = convertSchemaValue(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      } else if (camelKey === 'generationConfig') {
        const converted = convertConfigObject(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      } else if (camelKey === 'systemInstruction') {
        const converted = convertSystemInstruction(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      } else if (camelKey === 'tools' && Array.isArray(entryValue)) {
        const convertedTools = withCycleGuard(entryValue, opts.seen, () =>
          entryValue
            .map((tool) => convertTool(tool, opts))
            .filter(
              (tool): tool is Record<string, unknown> => tool !== undefined,
            ),
        );
        setOwnProperty(result, outputKey, convertedTools);
      } else {
        const converted = convertGenericSdkValue(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      }
    }
    return Object.keys(result).length > 0 ? result : undefined;
  });
}

function convertLlmRequest(
  value: unknown,
  opts: ConvertOptions,
  omitLiveConnectConfig: boolean,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  return withCycleGuard(value, opts.seen, () => {
    const result: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (key === '__proto__' || entryValue === undefined) {
        continue;
      }
      if (entryValue === null && opts.stripNullOnSdk) {
        continue;
      }
      const camelKey = toCamelCaseKey(key);
      if (camelKey === 'toolsDict') {
        continue;
      }
      if (omitLiveConnectConfig && camelKey === 'liveConnectConfig') {
        continue;
      }
      const outputKey = formatKey(key, opts.direction);
      if (camelKey === 'contents' && Array.isArray(entryValue)) {
        const convertedContents = withCycleGuard(entryValue, opts.seen, () =>
          entryValue
            .map((content) => convertContent(content, opts))
            .filter(
              (content): content is Record<string, unknown> =>
                content !== undefined,
            ),
        );
        setOwnProperty(result, outputKey, convertedContents);
      } else if (camelKey === 'config' || camelKey === 'liveConnectConfig') {
        const convertedConfig = convertConfigObject(entryValue, opts);
        if (convertedConfig !== undefined) {
          setOwnProperty(result, outputKey, convertedConfig);
        }
      } else {
        const converted = convertGenericSdkValue(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      }
    }
    return result;
  });
}

function convertLlmResponse(
  value: unknown,
  opts: ConvertOptions,
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  return withCycleGuard(value, opts.seen, () => {
    const result: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (key === '__proto__' || entryValue === undefined) {
        continue;
      }
      if (entryValue === null && opts.stripNullOnSdk) {
        continue;
      }
      const camelKey = toCamelCaseKey(key);
      const outputKey = formatKey(key, opts.direction);
      if (camelKey === 'content') {
        const converted = convertContent(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      } else if (camelKey === 'customMetadata') {
        const cloned = cloneUserValue(entryValue, opts.seen);
        if (cloned !== undefined) {
          setOwnProperty(result, outputKey, cloned);
        }
      } else {
        const converted = convertGenericSdkValue(entryValue, opts);
        if (converted !== undefined) {
          setOwnProperty(result, outputKey, converted);
        }
      }
    }
    return result;
  });
}

function readWrapperAlias(
  record: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
  context: string,
): unknown {
  const hasCamel = Object.hasOwn(record, camelKey);
  const hasSnake = Object.hasOwn(record, snakeKey);
  if (hasCamel && hasSnake) {
    throw new Error(
      `Conflicting duplicate keys "${camelKey}" and "${snakeKey}" in ${context}.`,
    );
  }
  if (hasCamel) {
    return record[camelKey];
  }
  if (hasSnake) {
    return record[snakeKey];
  }
  return undefined;
}

function parseLlmRecording(raw: unknown, index: number): LlmRecording {
  if (!isPlainObject(raw)) {
    throw new Error(
      `Invalid llmRecording at recording index ${index}: expected an object.`,
    );
  }
  const wrapperResult = LlmRecordingWrapperSchema.safeParse(raw);
  if (!wrapperResult.success) {
    const detail = wrapperResult.error.issues
      .map((issue) => issue.message)
      .join('; ');
    throw new Error(
      `Invalid llmRecording at recording index ${index}: ${detail}`,
    );
  }

  const readOpts: ConvertOptions = {
    direction: 'toCamel',
    stripNullOnSdk: true,
    redactSensitive: false,
    excludeLabels: false,
    seen: new WeakSet<object>(),
  };

  const recording: LlmRecording = {};
  const rawRequest = readWrapperAlias(
    raw,
    'llmRequest',
    'llm_request',
    `llmRecording at index ${index}`,
  );
  if (rawRequest !== undefined && rawRequest !== null) {
    const converted = convertLlmRequest(rawRequest, readOpts, false);
    if (!converted) {
      throw new Error(
        `Invalid llmRequest at recording index ${index}: expected an object.`,
      );
    }
    const llmRequest: LlmRequest = {
      ...converted,
      contents: Array.isArray(converted['contents'])
        ? (converted['contents'] as Content[])
        : [],
      liveConnectConfig: isPlainObject(converted['liveConnectConfig'])
        ? (converted['liveConnectConfig'] as LiveConnectConfig)
        : {},
      toolsDict: {},
    };
    recording.llmRequest = llmRequest;
  }

  const rawResponses = readWrapperAlias(
    raw,
    'llmResponses',
    'llm_responses',
    `llmRecording at index ${index}`,
  );
  if (rawResponses !== undefined && rawResponses !== null) {
    if (!Array.isArray(rawResponses)) {
      throw new Error(
        `Invalid llmResponses at recording index ${index}: expected an array.`,
      );
    }
    recording.llmResponses = rawResponses.map((item, responseIndex) => {
      const converted = convertLlmResponse(item, readOpts);
      if (!converted) {
        throw new Error(
          `Invalid llmResponses[${responseIndex}] at recording index ${index}: expected an object.`,
        );
      }
      return converted as LlmResponse;
    });
  }

  const rawResponse = readWrapperAlias(
    raw,
    'llmResponse',
    'llm_response',
    `llmRecording at index ${index}`,
  );
  if (rawResponse !== undefined && rawResponse !== null) {
    const converted = convertLlmResponse(rawResponse, readOpts);
    if (!converted) {
      throw new Error(
        `Invalid llmResponse at recording index ${index}: expected an object.`,
      );
    }
    recording.llmResponse = converted as LlmResponse;
  }

  return recording;
}

function parseToolRecording(raw: unknown, index: number): ToolRecording {
  if (!isPlainObject(raw)) {
    throw new Error(
      `Invalid toolRecording at recording index ${index}: expected an object.`,
    );
  }
  const wrapperResult = ToolRecordingWrapperSchema.safeParse(raw);
  if (!wrapperResult.success) {
    const detail = wrapperResult.error.issues
      .map((issue) => issue.message)
      .join('; ');
    throw new Error(
      `Invalid toolRecording at recording index ${index}: ${detail}`,
    );
  }

  const readOpts: ConvertOptions = {
    direction: 'toCamel',
    stripNullOnSdk: true,
    redactSensitive: false,
    excludeLabels: false,
    seen: new WeakSet<object>(),
  };

  const recording: ToolRecording = {};
  const rawCall = readWrapperAlias(
    raw,
    'toolCall',
    'tool_call',
    `toolRecording at index ${index}`,
  );
  if (rawCall !== undefined && rawCall !== null) {
    const convertedCall = convertFunctionCall(rawCall, readOpts);
    if (!convertedCall) {
      throw new Error(
        `Invalid toolCall at recording index ${index}: expected an object.`,
      );
    }
    if (
      convertedCall['args'] !== undefined &&
      !isPlainObject(convertedCall['args'])
    ) {
      throw new Error(
        `Invalid toolCall.args at recording index ${index}: expected an object.`,
      );
    }
    recording.toolCall = convertedCall as FunctionCall;
  }

  const rawResponse = readWrapperAlias(
    raw,
    'toolResponse',
    'tool_response',
    `toolRecording at index ${index}`,
  );
  if (rawResponse !== undefined && rawResponse !== null) {
    const convertedResponse = convertFunctionResponse(rawResponse, readOpts);
    if (!convertedResponse) {
      throw new Error(
        `Invalid toolResponse at recording index ${index}: expected an object.`,
      );
    }
    if (
      convertedResponse['response'] !== undefined &&
      !isPlainObject(convertedResponse['response'])
    ) {
      throw new Error(
        `Invalid toolResponse.response at recording index ${index}: expected an object.`,
      );
    }
    recording.toolResponse = convertedResponse as FunctionResponse;
  }

  return recording;
}

function parseSingleRecording(raw: unknown, index: number): Recording {
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid recording at index ${index}: expected an object.`);
  }
  const wrapperResult = RecordingWrapperSchema.safeParse(raw);
  if (!wrapperResult.success) {
    const detail = wrapperResult.error.issues
      .map((issue) => issue.message)
      .join('; ');
    throw new Error(`Invalid recording at index ${index}: ${detail}`);
  }

  const userMessageIndex = readWrapperAlias(
    raw,
    'userMessageIndex',
    'user_message_index',
    `recording at index ${index}`,
  );
  if (
    typeof userMessageIndex !== 'number' ||
    !Number.isInteger(userMessageIndex) ||
    userMessageIndex < 0
  ) {
    throw new Error(
      `Invalid or missing userMessageIndex at recording index ${index}: expected a non-negative integer.`,
    );
  }

  const agentName = readWrapperAlias(
    raw,
    'agentName',
    'agent_name',
    `recording at index ${index}`,
  );
  if (typeof agentName !== 'string') {
    throw new Error(
      `Invalid or missing agentName at recording index ${index}: expected a string.`,
    );
  }

  const parsed: Recording = {
    userMessageIndex,
    agentName,
  };

  const rawLlmRecording = readWrapperAlias(
    raw,
    'llmRecording',
    'llm_recording',
    `recording at index ${index}`,
  );
  if (rawLlmRecording !== undefined && rawLlmRecording !== null) {
    parsed.llmRecording = parseLlmRecording(rawLlmRecording, index);
  }

  const rawToolRecording = readWrapperAlias(
    raw,
    'toolRecording',
    'tool_recording',
    `recording at index ${index}`,
  );
  if (rawToolRecording !== undefined && rawToolRecording !== null) {
    parsed.toolRecording = parseToolRecording(rawToolRecording, index);
  }

  return parsed;
}

/**
 * Parses and validates a recordings YAML document into a normalized
 * {@link Recordings} object with `camelCase` structural and SDK keys and
 * verbatim user-defined payloads (`args`, `response`, `labels`,
 * `customMetadata`, schema property names).
 */
export function parseRecordingsYaml(yamlContent: string): Recordings {
  const parsed = yaml.load(yamlContent);
  if (!isPlainObject(parsed)) {
    throw new Error('Recordings YAML must be a mapping object.');
  }
  assertNoProtoKeys(parsed);

  const rootResult = RecordingsWrapperSchema.safeParse(parsed);
  if (!rootResult.success) {
    const detail = rootResult.error.issues
      .map((issue) => issue.message)
      .join('; ');
    throw new Error(`Invalid recordings root object: ${detail}`);
  }

  const rawList = rootResult.data.recordings ?? [];
  return {
    recordings: rawList.map((entry, index) =>
      parseSingleRecording(entry, index),
    ),
  };
}

/**
 * Serializes {@link Recordings} to canonical `snake_case` YAML while omitting
 * `toolsDict`, `config.httpOptions`, `config.abortSignal`, and nullish SDK
 * fields without mutating any caller-owned object.
 */
export function serializeRecordingsToYaml(recordings: Recordings): string {
  const writeOpts: ConvertOptions = {
    direction: 'toSnake',
    stripNullOnSdk: true,
    redactSensitive: true,
    excludeLabels: false,
    seen: new WeakSet<object>(),
  };

  const serializedRecordings = recordings.recordings.map((rec) => {
    const entry: Record<string, unknown> = {
      user_message_index: rec.userMessageIndex,
      agent_name: rec.agentName,
    };

    if (rec.llmRecording !== undefined) {
      const llmEntry: Record<string, unknown> = {};
      if (rec.llmRecording.llmRequest !== undefined) {
        const serializedRequest = convertLlmRequest(
          rec.llmRecording.llmRequest,
          writeOpts,
          false,
        );
        if (serializedRequest !== undefined) {
          llmEntry['llm_request'] = serializedRequest;
        }
      }
      if (
        rec.llmRecording.llmResponses !== undefined &&
        (rec.llmRecording.llmResponses.length > 0 ||
          rec.llmRecording.llmResponse === undefined)
      ) {
        llmEntry['llm_responses'] = rec.llmRecording.llmResponses
          .map((resp) => convertLlmResponse(resp, writeOpts))
          .filter(
            (resp): resp is Record<string, unknown> => resp !== undefined,
          );
      } else if (rec.llmRecording.llmResponse !== undefined) {
        const serializedResponse = convertLlmResponse(
          rec.llmRecording.llmResponse,
          writeOpts,
        );
        if (serializedResponse !== undefined) {
          llmEntry['llm_responses'] = [serializedResponse];
        }
      }
      entry['llm_recording'] = llmEntry;
    }

    if (rec.toolRecording !== undefined) {
      const toolEntry: Record<string, unknown> = {};
      if (rec.toolRecording.toolCall !== undefined) {
        const serializedCall = convertFunctionCall(
          rec.toolRecording.toolCall,
          writeOpts,
        );
        if (serializedCall !== undefined) {
          toolEntry['tool_call'] = serializedCall;
        }
      }
      if (rec.toolRecording.toolResponse !== undefined) {
        const serializedToolResp = convertFunctionResponse(
          rec.toolRecording.toolResponse,
          writeOpts,
        );
        if (serializedToolResp !== undefined) {
          toolEntry['tool_response'] = serializedToolResp;
        }
      }
      entry['tool_recording'] = toolEntry;
    }

    return entry;
  });

  return yaml.dump(
    {recordings: serializedRecordings},
    {
      noRefs: true,
      lineWidth: -1,
      sortKeys: false,
    },
  );
}

/** Reads and validates a recordings YAML file from disk. */
export async function readRecordingsFile(
  filePath: string,
): Promise<Recordings> {
  const content = await fs.readFile(filePath, {encoding: 'utf-8'});
  return parseRecordingsYaml(content);
}

/**
 * Serializes and atomically writes `recordings` to `filePath` via a sibling
 * temporary file and rename, creating parent directories if needed.
 */
export async function writeRecordingsFile(
  filePath: string,
  recordings: Recordings,
): Promise<void> {
  const serialized = serializeRecordingsToYaml(recordings);
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, {recursive: true});
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    await fs.writeFile(tempPath, serialized, {
      encoding: 'utf-8',
      flag: 'wx',
    });
    await fs.rename(tempPath, filePath);
  } catch (error: unknown) {
    await fs.rm(tempPath, {force: true}).catch(() => undefined);
    throw error;
  }
}

/**
 * Produces a cloned, normalized snapshot of `llmRequest` without mutating the
 * live request, omitting `toolsDict`, `config.httpOptions`,
 * `config.abortSignal`, and nullish SDK fields.
 */
export function snapshotLlmRequest(llmRequest: LlmRequest): LlmRequest {
  const snapOpts: ConvertOptions = {
    direction: 'toCamel',
    stripNullOnSdk: true,
    redactSensitive: true,
    excludeLabels: false,
    seen: new WeakSet<object>(),
  };
  const converted = convertLlmRequest(llmRequest, snapOpts, false) ?? {};
  return {
    ...converted,
    contents: Array.isArray(converted['contents'])
      ? (converted['contents'] as Content[])
      : [],
    liveConnectConfig: isPlainObject(converted['liveConnectConfig'])
      ? (converted['liveConnectConfig'] as LiveConnectConfig)
      : {},
    toolsDict: {},
  };
}

/**
 * Produces a cloned, normalized snapshot of `llmResponse` without mutating the
 * caller's response object.
 */
export function snapshotLlmResponse(llmResponse: LlmResponse): LlmResponse {
  const snapOpts: ConvertOptions = {
    direction: 'toCamel',
    stripNullOnSdk: true,
    redactSensitive: true,
    excludeLabels: false,
    seen: new WeakSet<object>(),
  };
  return (convertLlmResponse(llmResponse, snapOpts) ?? {}) as LlmResponse;
}

/**
 * Produces a deep-cloned snapshot of a plain-object tool argument map.
 */
export function snapshotToolArgs(
  args: Record<string, unknown>,
): Record<string, unknown> {
  return normalizeToolArgsForComparison(args);
}

/**
 * Normalizes and deep-clones a tool response into JSON-compatible plain data,
 * wrapping primitives and `null` in `{result}` and arrays in `{results}` to
 * match core callback normalization.
 */
export function snapshotToolResponse(result: unknown): Record<string, unknown> {
  if (result === undefined) {
    return {};
  }
  if (result === null || typeof result !== 'object') {
    const cloned = cloneUserValue(result, new WeakSet<object>());
    return cloned === undefined ? {} : {result: cloned};
  }
  if (Array.isArray(result)) {
    const cloned = cloneUserValue(result, new WeakSet<object>());
    return {results: Array.isArray(cloned) ? cloned : []};
  }
  const cloned = cloneUserValue(result, new WeakSet<object>());
  if (isPlainObject(cloned)) {
    return cloned;
  }
  if (Array.isArray(cloned)) {
    return {results: cloned};
  }
  return cloned === undefined ? {} : {result: cloned};
}

/**
 * Produces a normalized comparison snapshot of `llmRequest` excluding
 * `liveConnectConfig`, `toolsDict`, `config.httpOptions`, `config.labels`,
 * `config.abortSignal`, empty `config` objects, and nullish SDK fields.
 */
export function normalizeLlmRequestForComparison(
  llmRequest: LlmRequest,
): Record<string, unknown> {
  const opts: ConvertOptions = {
    direction: 'toCamel',
    stripNullOnSdk: true,
    redactSensitive: true,
    excludeLabels: true,
    seen: new WeakSet<object>(),
  };
  return convertLlmRequest(llmRequest, opts, true) ?? {};
}

/**
 * Produces a normalized plain-object snapshot of tool call arguments for
 * structural equality comparison.
 */
export function normalizeToolArgsForComparison(
  args: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!args) {
    return {};
  }
  const cloned = cloneUserValue(args, new WeakSet<object>());
  return isPlainObject(cloned) ? cloned : {};
}
