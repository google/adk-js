/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError, StreamingMode} from '@google/adk';
import {type Content, createUserContent} from '@google/genai';
import fg from 'fast-glob';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type {UserMessage} from '../integration/test_types.js';
import type {
  AdkWebServerClient,
  ConformanceRunMode,
} from './adk_web_server_client.js';
import type {TestCase} from './test_case.js';

/**
 * Options for executing all user messages of a conformance test case.
 */
export interface RunConformanceUserMessagesOptions {
  /** Web server client used to run turns. */
  client: AdkWebServerClient;
  /** Conformance test case being executed. */
  testCase: TestCase;
  /** Session owner user ID. */
  userId: string;
  /** Created session ID on the ADK web server. */
  sessionId: string;
  /** Execution mode passed to `AdkWebServerClient.runAgent`. */
  mode: ConformanceRunMode;
  /** Streaming mode (`none` or `sse`) for this run. */
  streamingMode: StreamingMode;
}

function getErrnoCode(error: unknown): string | undefined {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return undefined;
}

/**
 * Checks whether `filePath` is an existing regular file, returning `false` on
 * `ENOENT` or `ENOTDIR` and rethrowing unexpected I/O errors.
 */
export async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return false;
    }
    throw error;
  }
}

/**
 * Validates that `streamingMode` is supported by conformance record and replay
 * runners (`StreamingMode.NONE` or `StreamingMode.SSE`).
 */
export function assertSupportedStreamingMode(
  streamingMode: StreamingMode,
): StreamingMode.NONE | StreamingMode.SSE {
  if (
    streamingMode !== StreamingMode.NONE &&
    streamingMode !== StreamingMode.SSE
  ) {
    throw new InputValidationError(
      `Unsupported streaming mode: ${streamingMode}. Expected 'none' or 'sse'.`,
    );
  }
  return streamingMode;
}

/**
 * Discovers `spec.yaml` files recursively across `paths`, deduplicating by
 * resolved test case directory while skipping missing or non-directory paths.
 */
export async function discoverSpecFiles(
  paths: readonly string[],
  options?: {onInvalidPath?: (invalidPath: string) => void},
): Promise<string[]> {
  const seenDirs = new Set<string>();
  const discovered: string[] = [];

  for (const rootPath of paths) {
    let isDirectory = false;
    try {
      isDirectory = (await fs.stat(rootPath)).isDirectory();
    } catch (error: unknown) {
      const code = getErrnoCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        options?.onInvalidPath?.(rootPath);
        continue;
      }
      throw error;
    }
    if (!isDirectory) {
      options?.onInvalidPath?.(rootPath);
      continue;
    }

    const matches = (
      await fg('**/spec.yaml', {
        cwd: rootPath,
        absolute: true,
        onlyFiles: true,
      })
    )
      .map((match) => path.resolve(match))
      .sort();
    for (const specFile of matches) {
      const resolvedDir = path.dirname(specFile);
      if (seenDirs.has(resolvedDir)) {
        continue;
      }
      seenDirs.add(resolvedDir);
      discovered.push(specFile);
    }
  }

  return discovered;
}

function buildUserMessageContent(
  userMessage: UserMessage,
  userMessageIndex: number,
  functionCallNameToIds: Map<string, Array<string | undefined>>,
): Content {
  if (userMessage.content !== undefined) {
    const content = structuredClone(userMessage.content);
    content.role ??= 'user';
    if (content.parts) {
      for (const part of content.parts) {
        if (part.functionResponse) {
          const name = part.functionResponse.name;
          if (!name) {
            throw new Error("FunctionResponse part is missing a 'name' field.");
          }
          const pendingIds = functionCallNameToIds.get(name);
          if (!pendingIds || pendingIds.length === 0) {
            throw new Error(
              `Function response for ${name} does not match any pending function call.`,
            );
          }
          part.functionResponse.id = pendingIds.shift();
        }
      }
    }
    return content;
  }

  if (userMessage.text !== undefined) {
    return createUserContent(userMessage.text);
  }

  throw new Error(
    `UserMessage at index ${userMessageIndex} has neither text nor content.`,
  );
}

/**
 * Executes all `userMessages` in a conformance test case sequentially and
 * resolves pending `functionResponse.id` values from prior non-partial tool
 * call events.
 */
export async function runConformanceUserMessages(
  options: RunConformanceUserMessagesOptions,
): Promise<void> {
  const functionCallNameToIds = new Map<string, Array<string | undefined>>();
  const userMessages = options.testCase.testSpec.userMessages ?? [];

  for (
    let userMessageIndex = 0;
    userMessageIndex < userMessages.length;
    userMessageIndex++
  ) {
    const userMessage = userMessages[userMessageIndex];
    const content = buildUserMessageContent(
      userMessage,
      userMessageIndex,
      functionCallNameToIds,
    );

    for await (const event of options.client.runAgent(
      {
        appName: options.testCase.testSpec.agent,
        userId: options.userId,
        sessionId: options.sessionId,
        newMessage: content,
        ...(userMessage.stateDelta !== undefined
          ? {stateDelta: userMessage.stateDelta}
          : {}),
        streaming: options.streamingMode === StreamingMode.SSE,
      },
      {
        mode: options.mode,
        testCaseDir: options.testCase.dir,
        userMessageIndex,
      },
    )) {
      if (event.partial) {
        continue;
      }
      if (event.content?.parts) {
        for (const part of event.content.parts) {
          if (part.functionCall?.name) {
            let ids = functionCallNameToIds.get(part.functionCall.name);
            if (!ids) {
              ids = [];
              functionCallNameToIds.set(part.functionCall.name, ids);
            }
            ids.push(part.functionCall.id);
          }
        }
      }
    }
  }
}
