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
import {
  assertNoProtoKeys,
  formatErrorDetail,
  isFileNotFoundError,
  isPlainObject,
  normalizeSessionFromYaml,
  normalizeTestSpecFromYaml,
  RECORDINGS_FILENAME,
  RECORDINGS_SSE_FILENAME,
  serializeSessionToYamlObject,
} from '../integration/recordings_yaml.js';
import type {TestSpec, UserMessage} from '../integration/test_types.js';

const RECORDED_SESSION_FILENAMES: Readonly<
  Partial<Record<StreamingMode, string>>
> = {
  [StreamingMode.NONE]: 'generated-session.yaml',
  [StreamingMode.SSE]: 'generated-session-sse.yaml',
};

const RECORDINGS_FILENAMES: Readonly<Partial<Record<StreamingMode, string>>> = {
  [StreamingMode.NONE]: RECORDINGS_FILENAME,
  [StreamingMode.SSE]: RECORDINGS_SSE_FILENAME,
};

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
    rewindBeforeInvocationId: z.string().optional(),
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
  assertNoProtoKeys(parsed);
  const normalized = normalizeTestSpecFromYaml(parsed);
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
    if (isFileNotFoundError(error)) {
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
    assertNoProtoKeys(parsed);
    const normalized = normalizeSessionFromYaml(parsed);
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
      `Warning: Failed to parse session data: ${formatErrorDetail(error)}\n`,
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
  const serialized = serializeSessionToYamlObject(session);
  const yamlText = yaml.dump(serialized, {
    sortKeys: false,
    lineWidth: -1,
    noRefs: true,
  });
  await fs.mkdir(testCaseDir, {recursive: true});
  await fs.writeFile(sessionFile, yamlText, 'utf-8');
  return sessionFile;
}
