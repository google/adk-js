/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createEvent,
  createEventActions,
  type CreateEventParams,
  createSession,
  type EventActions,
  InputValidationError,
  type Session,
  StreamingMode,
} from '@google/adk';
import type {Content} from '@google/genai';
import * as yaml from 'js-yaml';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {z} from 'zod';
import type {TestSpec, UserMessage} from '../integration/test_types.js';
import {getErrorMessage} from '../utils/error_utils.js';

const RECORDED_SESSION_FILENAMES: Readonly<
  Partial<Record<StreamingMode, string>>
> = {
  [StreamingMode.NONE]: 'generated-session.yaml',
  [StreamingMode.SSE]: 'generated-session-sse.yaml',
};

const RECORDINGS_FILENAMES: Readonly<Partial<Record<StreamingMode, string>>> = {
  [StreamingMode.NONE]: 'generated-recordings.yaml',
  [StreamingMode.SSE]: 'generated-recordings-sse.yaml',
};

const RECORDINGS_CONFIG_KEY = '_adk_recordings_config';

const TEST_SPEC_KEY_MAP: Readonly<Record<string, string>> = {
  initial_state: 'initialState',
  user_messages: 'userMessages',
};

const USER_MESSAGE_KEY_MAP: Readonly<Record<string, string>> = {
  state_delta: 'stateDelta',
};

const SESSION_KEY_MAP: Readonly<Record<string, string>> = {
  app_name: 'appName',
  user_id: 'userId',
  last_update_time: 'lastUpdateTime',
};

const EVENT_KEY_MAP: Readonly<Record<string, string>> = {
  invocation_id: 'invocationId',
  long_running_tool_ids: 'longRunningToolIds',
  node_info: 'nodeInfo',
  isolation_scope: 'isolationScope',
  grounding_metadata: 'groundingMetadata',
  citation_metadata: 'citationMetadata',
  turn_complete: 'turnComplete',
  error_code: 'errorCode',
  error_message: 'errorMessage',
  custom_metadata: 'customMetadata',
  usage_metadata: 'usageMetadata',
  finish_reason: 'finishReason',
  live_session_resumption_update: 'liveSessionResumptionUpdate',
  go_away: 'goAway',
  input_transcription: 'inputTranscription',
  output_transcription: 'outputTranscription',
  interaction_id: 'interactionId',
  model_version: 'modelVersion',
  live_session_id: 'liveSessionId',
  avg_logprobs: 'avgLogprobs',
  logprobs_result: 'logprobsResult',
  cache_metadata: 'cacheMetadata',
};

const EVENT_ACTIONS_KEY_MAP: Readonly<Record<string, string>> = {
  skip_summarization: 'skipSummarization',
  state_delta: 'stateDelta',
  artifact_delta: 'artifactDelta',
  transfer_to_agent: 'transferToAgent',
  requested_auth_configs: 'requestedAuthConfigs',
  requested_tool_confirmations: 'requestedToolConfirmations',
  agent_state: 'agentState',
  end_of_agent: 'endOfAgent',
  set_model_response: 'setModelResponse',
};

const PART_KEY_MAP: Readonly<Record<string, string>> = {
  thought_signature: 'thoughtSignature',
  inline_data: 'inlineData',
  file_data: 'fileData',
  executable_code: 'executableCode',
  code_execution_result: 'codeExecutionResult',
  video_metadata: 'videoMetadata',
  media_resolution: 'mediaResolution',
  function_call: 'functionCall',
  function_response: 'functionResponse',
  part_metadata: 'partMetadata',
};

const FUNCTION_CALL_KEY_MAP: Readonly<Record<string, string>> = {
  partial_args: 'partialArgs',
  will_continue: 'willContinue',
};

const FUNCTION_RESPONSE_KEY_MAP: Readonly<Record<string, string>> = {
  will_continue: 'willContinue',
};

const EVENT_USER_VALUE_KEYS = new Set([
  'output',
  'route',
  'customMetadata',
  'custom_metadata',
]);

const EVENT_SDK_OBJECT_KEYS = new Set([
  'groundingMetadata',
  'citationMetadata',
  'usageMetadata',
  'liveSessionResumptionUpdate',
  'goAway',
  'inputTranscription',
  'outputTranscription',
  'logprobsResult',
  'cacheMetadata',
  'nodeInfo',
]);

const ACTION_USER_VALUE_KEYS = new Set([
  'stateDelta',
  'artifactDelta',
  'requestedAuthConfigs',
  'requestedToolConfirmations',
  'agentState',
  'setModelResponse',
]);

const PART_SDK_OBJECT_KEYS = new Set([
  'inlineData',
  'fileData',
  'executableCode',
  'codeExecutionResult',
  'videoMetadata',
  'mediaResolution',
]);

const SESSION_SNAKE_KEY_MAP = invertKeyMap(SESSION_KEY_MAP);
const EVENT_SNAKE_KEY_MAP = invertKeyMap(EVENT_KEY_MAP);
const EVENT_ACTIONS_SNAKE_KEY_MAP = invertKeyMap(EVENT_ACTIONS_KEY_MAP);
const PART_SNAKE_KEY_MAP = invertKeyMap(PART_KEY_MAP);
const FUNCTION_CALL_SNAKE_KEY_MAP = invertKeyMap(FUNCTION_CALL_KEY_MAP);
const FUNCTION_RESPONSE_SNAKE_KEY_MAP = invertKeyMap(FUNCTION_RESPONSE_KEY_MAP);

function invertKeyMap(
  keyMap: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const inverted: Record<string, string> = {};
  for (const [snake, camel] of Object.entries(keyMap)) {
    setOwnProperty(inverted, camel, snake);
  }
  return inverted;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function setOwnProperty(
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

function toCamelCaseKey(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_match, char: string) =>
    char.toUpperCase(),
  );
}

function toSnakeCaseKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

function clonePlainValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => clonePlainValue(item));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const cloned: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(value, key)) {
      continue;
    }
    setOwnProperty(cloned, key, clonePlainValue(value[key]));
  }
  return cloned;
}

function cloneDefinedValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => cloneDefinedValue(item));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const cloned: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(value, key)) {
      continue;
    }
    const entryValue = value[key];
    if (entryValue !== undefined) {
      setOwnProperty(cloned, key, cloneDefinedValue(entryValue));
    }
  }
  return cloned;
}

function mapKnownKeysToCamelCase(
  record: Record<string, unknown>,
  keyMap: Readonly<Record<string, string>>,
): Array<[string, unknown]> {
  const entries: Array<[string, unknown]> = [];
  for (const key of Object.keys(record)) {
    if (!Object.hasOwn(record, key)) {
      continue;
    }
    const mappedKey = Object.hasOwn(keyMap, key) ? keyMap[key] : key;
    if (mappedKey !== key && Object.hasOwn(record, mappedKey)) {
      continue;
    }
    entries.push([mappedKey, record[key]]);
  }
  return entries;
}

function convertObjectKeysDeep(
  value: unknown,
  convertKey: (key: string) => string,
  omitUndefined = false,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) =>
      convertObjectKeysDeep(item, convertKey, omitUndefined),
    );
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const converted: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(value, key)) {
      continue;
    }
    const entryValue = value[key];
    if (omitUndefined && entryValue === undefined) {
      continue;
    }
    const nextKey = key === '__proto__' ? key : convertKey(key);
    if (nextKey !== key && Object.hasOwn(value, nextKey)) {
      continue;
    }
    setOwnProperty(
      converted,
      nextKey,
      convertObjectKeysDeep(entryValue, convertKey, omitUndefined),
    );
  }
  return converted;
}

function normalizeFunctionCallToCamel(value: unknown): unknown {
  if (!isPlainObject(value)) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entryValue] of mapKnownKeysToCamelCase(
    value,
    FUNCTION_CALL_KEY_MAP,
  )) {
    if (entryValue === undefined) {
      continue;
    }
    if (key === 'args') {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    } else if (entryValue === null) {
      continue;
    } else if (key === 'partialArgs') {
      setOwnProperty(
        result,
        key,
        convertObjectKeysDeep(entryValue, toCamelCaseKey),
      );
    } else {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    }
  }
  return result;
}

function normalizeFunctionResponseToCamel(value: unknown): unknown {
  if (!isPlainObject(value)) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entryValue] of mapKnownKeysToCamelCase(
    value,
    FUNCTION_RESPONSE_KEY_MAP,
  )) {
    if (entryValue === undefined) {
      continue;
    }
    if (key === 'response') {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    } else if (entryValue === null) {
      continue;
    } else if (key === 'parts' && Array.isArray(entryValue)) {
      setOwnProperty(
        result,
        key,
        entryValue.map((part) => normalizePartToCamel(part)),
      );
    } else {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    }
  }
  return result;
}

function normalizePartToCamel(value: unknown): unknown {
  if (!isPlainObject(value)) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entryValue] of mapKnownKeysToCamelCase(
    value,
    PART_KEY_MAP,
  )) {
    if (entryValue === null || entryValue === undefined) {
      continue;
    }
    if (key === 'functionCall') {
      setOwnProperty(result, key, normalizeFunctionCallToCamel(entryValue));
    } else if (key === 'functionResponse') {
      setOwnProperty(result, key, normalizeFunctionResponseToCamel(entryValue));
    } else if (key === 'partMetadata') {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    } else if (PART_SDK_OBJECT_KEYS.has(key)) {
      setOwnProperty(
        result,
        key,
        convertObjectKeysDeep(entryValue, toCamelCaseKey),
      );
    } else {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    }
  }
  return result;
}

function normalizeContentToCamel(value: unknown): unknown {
  if (!isPlainObject(value)) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(value, key)) {
      continue;
    }
    const entryValue = value[key];
    if (entryValue === null || entryValue === undefined) {
      continue;
    }
    if (key === 'parts' && Array.isArray(entryValue)) {
      setOwnProperty(
        result,
        key,
        entryValue.map((part) => normalizePartToCamel(part)),
      );
    } else {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    }
  }
  return result;
}

function normalizeUserMessageToCamel(value: unknown): unknown {
  if (!isPlainObject(value)) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entryValue] of mapKnownKeysToCamelCase(
    value,
    USER_MESSAGE_KEY_MAP,
  )) {
    if (key === 'content') {
      setOwnProperty(
        result,
        key,
        entryValue === null ? null : normalizeContentToCamel(entryValue),
      );
    } else if (key === 'stateDelta') {
      setOwnProperty(
        result,
        key,
        entryValue === null ? null : clonePlainValue(entryValue),
      );
    } else {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    }
  }
  return result;
}

function normalizeTestSpecToCamel(value: unknown): unknown {
  if (!isPlainObject(value)) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entryValue] of mapKnownKeysToCamelCase(
    value,
    TEST_SPEC_KEY_MAP,
  )) {
    if (key === 'initialState') {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    } else if (key === 'userMessages' && Array.isArray(entryValue)) {
      setOwnProperty(
        result,
        key,
        entryValue.map((item) => normalizeUserMessageToCamel(item)),
      );
    } else {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    }
  }
  return result;
}

function normalizeCompactionToCamel(value: unknown): unknown {
  if (!isPlainObject(value)) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(value, key)) {
      continue;
    }
    const entryValue = value[key];
    const camelKey = toCamelCaseKey(key);
    if (camelKey !== key && Object.hasOwn(value, camelKey)) {
      continue;
    }
    if (camelKey === 'compactedContent') {
      setOwnProperty(result, camelKey, normalizeContentToCamel(entryValue));
    } else {
      setOwnProperty(result, camelKey, clonePlainValue(entryValue));
    }
  }
  return result;
}

function normalizeEventActionsToCamel(value: unknown): unknown {
  if (!isPlainObject(value)) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entryValue] of mapKnownKeysToCamelCase(
    value,
    EVENT_ACTIONS_KEY_MAP,
  )) {
    if (entryValue === null || entryValue === undefined) {
      continue;
    }
    if (ACTION_USER_VALUE_KEYS.has(key)) {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    } else if (key === 'compaction') {
      setOwnProperty(result, key, normalizeCompactionToCamel(entryValue));
    } else {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    }
  }
  return result;
}

function normalizeEventToCamel(value: unknown): unknown {
  if (!isPlainObject(value)) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entryValue] of mapKnownKeysToCamelCase(
    value,
    EVENT_KEY_MAP,
  )) {
    if (entryValue === null || entryValue === undefined) {
      continue;
    }
    if (key === 'actions') {
      setOwnProperty(result, key, normalizeEventActionsToCamel(entryValue));
    } else if (key === 'content') {
      setOwnProperty(result, key, normalizeContentToCamel(entryValue));
    } else if (EVENT_USER_VALUE_KEYS.has(key)) {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    } else if (EVENT_SDK_OBJECT_KEYS.has(key)) {
      setOwnProperty(
        result,
        key,
        convertObjectKeysDeep(entryValue, toCamelCaseKey),
      );
    } else {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    }
  }
  return result;
}

function normalizeSessionToCamel(value: unknown): unknown {
  if (!isPlainObject(value)) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, entryValue] of mapKnownKeysToCamelCase(
    value,
    SESSION_KEY_MAP,
  )) {
    if (entryValue === null || entryValue === undefined) {
      continue;
    }
    if (key === 'state') {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    } else if (key === 'events' && Array.isArray(entryValue)) {
      setOwnProperty(
        result,
        key,
        entryValue.map((event) => normalizeEventToCamel(event)),
      );
    } else {
      setOwnProperty(result, key, clonePlainValue(entryValue));
    }
  }
  return result;
}

function serializeStateWithoutRecordingsConfig(
  state: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(state)) {
    if (!Object.hasOwn(state, key) || key === RECORDINGS_CONFIG_KEY) {
      continue;
    }
    const entryValue = state[key];
    if (entryValue !== undefined) {
      setOwnProperty(result, key, cloneDefinedValue(entryValue));
    }
  }
  return result;
}

function serializePartToSnake(part: unknown): unknown {
  if (!isPlainObject(part)) {
    return cloneDefinedValue(part);
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(part)) {
    if (!Object.hasOwn(part, key) || part[key] === undefined) {
      continue;
    }
    const entryValue = part[key];
    const snakeKey = Object.hasOwn(PART_SNAKE_KEY_MAP, key)
      ? PART_SNAKE_KEY_MAP[key]
      : key;
    if (key === 'functionCall' && isPlainObject(entryValue)) {
      const fnCall: Record<string, unknown> = {};
      for (const fnKey of Object.keys(entryValue)) {
        if (!Object.hasOwn(entryValue, fnKey)) {
          continue;
        }
        const fnVal = entryValue[fnKey];
        if (fnVal === undefined) {
          continue;
        }
        const snakeFnKey = Object.hasOwn(FUNCTION_CALL_SNAKE_KEY_MAP, fnKey)
          ? FUNCTION_CALL_SNAKE_KEY_MAP[fnKey]
          : fnKey;
        setOwnProperty(
          fnCall,
          snakeFnKey,
          fnKey === 'args'
            ? cloneDefinedValue(fnVal)
            : convertObjectKeysDeep(fnVal, toSnakeCaseKey, true),
        );
      }
      setOwnProperty(result, snakeKey, fnCall);
    } else if (key === 'functionResponse' && isPlainObject(entryValue)) {
      const fnResp: Record<string, unknown> = {};
      for (const fnKey of Object.keys(entryValue)) {
        if (!Object.hasOwn(entryValue, fnKey)) {
          continue;
        }
        const fnVal = entryValue[fnKey];
        if (fnVal === undefined) {
          continue;
        }
        const snakeFnKey = Object.hasOwn(FUNCTION_RESPONSE_SNAKE_KEY_MAP, fnKey)
          ? FUNCTION_RESPONSE_SNAKE_KEY_MAP[fnKey]
          : fnKey;
        if (fnKey === 'parts' && Array.isArray(fnVal)) {
          setOwnProperty(
            fnResp,
            snakeFnKey,
            fnVal.map((nestedPart) => serializePartToSnake(nestedPart)),
          );
        } else {
          setOwnProperty(
            fnResp,
            snakeFnKey,
            fnKey === 'response'
              ? cloneDefinedValue(fnVal)
              : convertObjectKeysDeep(fnVal, toSnakeCaseKey, true),
          );
        }
      }
      setOwnProperty(result, snakeKey, fnResp);
    } else if (key === 'partMetadata') {
      setOwnProperty(result, snakeKey, cloneDefinedValue(entryValue));
    } else if (PART_SDK_OBJECT_KEYS.has(key)) {
      setOwnProperty(
        result,
        snakeKey,
        convertObjectKeysDeep(entryValue, toSnakeCaseKey, true),
      );
    } else {
      setOwnProperty(result, snakeKey, cloneDefinedValue(entryValue));
    }
  }
  return result;
}

function serializeContentToSnake(content: unknown): unknown {
  if (!isPlainObject(content)) {
    return cloneDefinedValue(content);
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(content)) {
    if (!Object.hasOwn(content, key) || content[key] === undefined) {
      continue;
    }
    const entryValue = content[key];
    if (key === 'parts' && Array.isArray(entryValue)) {
      setOwnProperty(
        result,
        key,
        entryValue.map((part) => serializePartToSnake(part)),
      );
    } else {
      setOwnProperty(result, key, cloneDefinedValue(entryValue));
    }
  }
  return result;
}

function serializeEventActionsToSnake(actions: unknown): unknown {
  if (!isPlainObject(actions)) {
    return cloneDefinedValue(actions);
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(actions)) {
    if (!Object.hasOwn(actions, key) || actions[key] === undefined) {
      continue;
    }
    const entryValue = actions[key];
    const snakeKey = Object.hasOwn(EVENT_ACTIONS_SNAKE_KEY_MAP, key)
      ? EVENT_ACTIONS_SNAKE_KEY_MAP[key]
      : key;
    if (key === 'stateDelta' && isPlainObject(entryValue)) {
      setOwnProperty(
        result,
        snakeKey,
        serializeStateWithoutRecordingsConfig(entryValue),
      );
    } else if (ACTION_USER_VALUE_KEYS.has(key)) {
      setOwnProperty(result, snakeKey, cloneDefinedValue(entryValue));
    } else if (key === 'compaction' && isPlainObject(entryValue)) {
      const compaction: Record<string, unknown> = {};
      for (const compKey of Object.keys(entryValue)) {
        if (!Object.hasOwn(entryValue, compKey)) {
          continue;
        }
        const compVal = entryValue[compKey];
        if (compVal === undefined) {
          continue;
        }
        setOwnProperty(
          compaction,
          toSnakeCaseKey(compKey),
          compKey === 'compactedContent'
            ? serializeContentToSnake(compVal)
            : cloneDefinedValue(compVal),
        );
      }
      setOwnProperty(result, snakeKey, compaction);
    } else {
      setOwnProperty(result, snakeKey, cloneDefinedValue(entryValue));
    }
  }
  return result;
}

function serializeEventToSnake(event: unknown): unknown {
  if (!isPlainObject(event)) {
    return cloneDefinedValue(event);
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(event)) {
    if (!Object.hasOwn(event, key) || event[key] === undefined) {
      continue;
    }
    const entryValue = event[key];
    const snakeKey = Object.hasOwn(EVENT_SNAKE_KEY_MAP, key)
      ? EVENT_SNAKE_KEY_MAP[key]
      : key;
    if (key === 'actions') {
      setOwnProperty(
        result,
        snakeKey,
        serializeEventActionsToSnake(entryValue),
      );
    } else if (key === 'content') {
      setOwnProperty(result, snakeKey, serializeContentToSnake(entryValue));
    } else if (EVENT_USER_VALUE_KEYS.has(key)) {
      setOwnProperty(result, snakeKey, cloneDefinedValue(entryValue));
    } else if (EVENT_SDK_OBJECT_KEYS.has(key)) {
      setOwnProperty(
        result,
        snakeKey,
        convertObjectKeysDeep(entryValue, toSnakeCaseKey, true),
      );
    } else {
      setOwnProperty(result, snakeKey, cloneDefinedValue(entryValue));
    }
  }
  return result;
}

function serializeSessionToSnake(session: unknown): Record<string, unknown> {
  if (!isPlainObject(session)) {
    return {};
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(session)) {
    if (!Object.hasOwn(session, key) || session[key] === undefined) {
      continue;
    }
    const entryValue = session[key];
    const snakeKey = Object.hasOwn(SESSION_SNAKE_KEY_MAP, key)
      ? SESSION_SNAKE_KEY_MAP[key]
      : key;
    if (key === 'state' && isPlainObject(entryValue)) {
      setOwnProperty(
        result,
        snakeKey,
        serializeStateWithoutRecordingsConfig(entryValue),
      );
    } else if (key === 'events' && Array.isArray(entryValue)) {
      setOwnProperty(
        result,
        snakeKey,
        entryValue.map((event) => serializeEventToSnake(event)),
      );
    } else {
      setOwnProperty(result, snakeKey, cloneDefinedValue(entryValue));
    }
  }
  return result;
}

const plainRecordSchema = z.custom<Record<string, unknown>>(
  (val) => isPlainObject(val),
  {message: 'Expected a plain object.'},
);

const contentSchema = z.custom<Content>(
  (val) => {
    if (!isPlainObject(val)) {
      return false;
    }
    if (
      Object.hasOwn(val, 'role') &&
      val['role'] !== undefined &&
      typeof val['role'] !== 'string'
    ) {
      return false;
    }
    if (
      Object.hasOwn(val, 'parts') &&
      val['parts'] !== undefined &&
      (!Array.isArray(val['parts']) || !val['parts'].every(isPlainObject))
    ) {
      return false;
    }
    return true;
  },
  {message: 'Expected a Content object.'},
);

const userMessageSchema = z
  .object({
    text: z
      .string()
      .nullish()
      .transform((v) => v ?? undefined),
    content: contentSchema.nullish().transform((v) => v ?? undefined),
    stateDelta: plainRecordSchema.nullish().transform((v) => v ?? undefined),
  })
  .transform((msg): UserMessage => {
    const normalized: UserMessage = {};
    if (msg.text !== undefined) {
      normalized.text = msg.text;
    }
    if (msg.content !== undefined) {
      normalized.content = msg.content;
    }
    if (msg.stateDelta !== undefined) {
      normalized.stateDelta = msg.stateDelta;
    }
    return normalized;
  });

const testSpecSchema = z
  .object({
    description: z.string(),
    agent: z.string(),
    initialState: plainRecordSchema.optional().default({}),
    userMessages: z.array(userMessageSchema).optional().default([]),
  })
  .strict();

const eventActionsSchema = z
  .object({
    skipSummarization: z.boolean().optional(),
    stateDelta: plainRecordSchema.optional(),
    artifactDelta: z.record(z.string(), z.number()).optional(),
    transferToAgent: z.string().optional(),
    escalate: z.boolean().optional(),
    requestedAuthConfigs: plainRecordSchema.optional(),
    requestedToolConfirmations: plainRecordSchema.optional(),
    agentState: plainRecordSchema.optional(),
    endOfAgent: z.boolean().optional(),
    setModelResponse: z.unknown().optional(),
  })
  .loose();

const eventSchema = z
  .object({
    id: z.string().optional(),
    invocationId: z.string().optional(),
    author: z.string().optional(),
    actions: eventActionsSchema.optional(),
    longRunningToolIds: z.array(z.string()).optional(),
    branch: z.string().optional(),
    timestamp: z.number().finite().optional(),
    content: contentSchema.optional(),
    partial: z.boolean().optional(),
    turnComplete: z.boolean().optional(),
    errorCode: z.string().optional(),
    errorMessage: z.string().optional(),
    interrupted: z.boolean().optional(),
    customMetadata: plainRecordSchema.optional(),
    avgLogprobs: z.number().finite().optional(),
    interactionId: z.string().optional(),
    modelVersion: z.string().optional(),
    liveSessionId: z.string().optional(),
    isolationScope: z.string().optional(),
  })
  .loose();

const sessionSchema = z.object({
  id: z.string(),
  appName: z.string(),
  userId: z.string(),
  state: plainRecordSchema.optional().default({}),
  events: z.array(eventSchema).optional().default([]),
  lastUpdateTime: z.number().finite().optional().default(0),
});

function isEnoentError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

/**
 * Returns the recorded session YAML path for `testCaseDir` and `streamingMode`.
 */
export function getRecordedSessionPath(
  testCaseDir: string,
  streamingMode: StreamingMode = StreamingMode.NONE,
): string {
  const filename = RECORDED_SESSION_FILENAMES[streamingMode];
  if (!filename) {
    throw new InputValidationError(
      `Unsupported streaming mode: ${streamingMode}`,
    );
  }
  return path.join(testCaseDir, filename);
}

/**
 * Returns the recorded interactions YAML path for `testCaseDir` and `streamingMode`.
 */
export function getRecordingsPath(
  testCaseDir: string,
  streamingMode: StreamingMode = StreamingMode.NONE,
): string {
  const filename = RECORDINGS_FILENAMES[streamingMode];
  if (!filename) {
    throw new InputValidationError(
      `Unsupported streaming mode: ${streamingMode}`,
    );
  }
  return path.join(testCaseDir, filename);
}

/**
 * Loads and validates a conformance `TestSpec` from `spec.yaml` in `testCaseDir`.
 */
export async function loadTestCase(testCaseDir: string): Promise<TestSpec> {
  const specFile = path.join(testCaseDir, 'spec.yaml');
  const raw = await fs.readFile(specFile, 'utf-8');
  const parsed = yaml.load(raw);
  const normalized = normalizeTestSpecToCamel(parsed);
  const validated = testSpecSchema.parse(normalized);
  return {
    description: validated.description,
    agent: validated.agent,
    initialState: validated.initialState,
    userMessages: validated.userMessages,
  };
}

/**
 * Loads a recorded `Session` from YAML for the requested streaming mode, or
 * returns `undefined` when missing, empty, or invalid.
 */
export async function loadRecordedSession(
  testCaseDir: string,
  streamingMode: StreamingMode = StreamingMode.NONE,
): Promise<Session | undefined> {
  const sessionFile = getRecordedSessionPath(testCaseDir, streamingMode);
  let raw: string;
  try {
    raw = await fs.readFile(sessionFile, 'utf-8');
  } catch (error: unknown) {
    if (isEnoentError(error)) {
      return undefined;
    }
    throw error;
  }

  if (raw.trim().length === 0) {
    return undefined;
  }

  try {
    const parsed = yaml.load(raw);
    if (parsed === null || parsed === undefined) {
      return undefined;
    }
    const normalized = normalizeSessionToCamel(parsed);
    const validated = sessionSchema.parse(normalized);
    const events = validated.events.map((rawEvent) => {
      const eventParams = {
        ...(rawEvent as CreateEventParams),
        actions: createEventActions(
          rawEvent.actions as Partial<EventActions> | undefined,
        ),
      };
      return createEvent(eventParams);
    });
    return createSession({
      id: validated.id,
      appName: validated.appName,
      userId: validated.userId,
      state: validated.state,
      events,
      lastUpdateTime: validated.lastUpdateTime,
    });
  } catch (error: unknown) {
    process.stderr.write(
      `Warning: Failed to parse session data: ${getErrorMessage(error)}\n`,
    );
    return undefined;
  }
}

/**
 * Saves a recorded `Session` as YAML for the given streaming mode without
 * mutating `session` or writing `_adk_recordings_config` keys.
 */
export async function saveRecordedSession(
  testCaseDir: string,
  session: Session,
  streamingMode: StreamingMode = StreamingMode.NONE,
): Promise<string> {
  const sessionFile = getRecordedSessionPath(testCaseDir, streamingMode);
  const serialized = serializeSessionToSnake(session);
  const yamlText = yaml.dump(serialized, {
    sortKeys: false,
    lineWidth: -1,
    noRefs: true,
  });
  await fs.mkdir(testCaseDir, {recursive: true});
  await fs.writeFile(sessionFile, yamlText, 'utf-8');
  return sessionFile;
}
