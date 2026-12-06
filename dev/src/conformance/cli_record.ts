/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {StreamingMode} from '@google/adk';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {getErrorMessage} from '../utils/error_utils.js';
import {AdkWebServerClient} from './adk_web_server_client.js';
import {
  getRecordedSessionPath,
  getRecordingsPath,
  loadTestCase,
  saveRecordedSession,
} from './generated_file_utils.js';
import {
  assertSupportedStreamingMode,
  discoverSpecFiles,
  runConformanceUserMessages,
} from './runner_utils.js';
import type {TestCase} from './test_case.js';

const DEFAULT_CONFORMANCE_USER_ID = 'adk_conformance_test_user';

/**
 * Options for {@link runConformanceRecord}.
 */
export interface RunConformanceRecordOptions {
  /** Directories containing conformance test `spec.yaml` files. */
  paths: readonly string[];
  /** Streaming mode to record (`none` or `sse`). */
  streamingMode: StreamingMode;
  /** Optional base URL of the ADK web server. */
  baseUrl?: string;
  /** Optional request timeout in milliseconds. */
  timeoutMs?: number;
  /** Optional bearer token attached to server requests. */
  authToken?: string;
  /** Optional user ID for created sessions. Defaults to `'adk_conformance_test_user'`. */
  userId?: string;
  /** Optional pre-configured client instance (owned by the caller). */
  client?: AdkWebServerClient;
}

async function createConformanceTestFiles(options: {
  testCase: TestCase;
  client: AdkWebServerClient;
  userId: string;
  streamingMode: StreamingMode.NONE | StreamingMode.SSE;
}): Promise<string> {
  const {testCase, client, userId, streamingMode} = options;
  const generatedSessionFile = getRecordedSessionPath(
    testCase.dir,
    streamingMode,
  );
  const generatedRecordingsFile = getRecordingsPath(
    testCase.dir,
    streamingMode,
  );

  await Promise.all([
    fs.rm(generatedSessionFile, {force: true}),
    fs.rm(generatedRecordingsFile, {force: true}),
  ]);

  const session = await client.createSession({
    appName: testCase.testSpec.agent,
    userId,
    state: testCase.testSpec.initialState ?? {},
  });

  await runConformanceUserMessages({
    client,
    testCase,
    userId,
    sessionId: session.id,
    mode: 'record',
    streamingMode,
  });

  const updatedSession = await client.getSession({
    appName: testCase.testSpec.agent,
    userId,
    sessionId: session.id,
  });

  return saveRecordedSession(testCase.dir, updatedSession, streamingMode);
}

/**
 * Generates conformance test recordings and recorded sessions from `spec.yaml`
 * files by running each test case against an ADK web server in record mode.
 */
export async function runConformanceRecord(
  options: RunConformanceRecordOptions,
): Promise<void> {
  const streamingMode = assertSupportedStreamingMode(options.streamingMode);
  const userId = options.userId ?? DEFAULT_CONFORMANCE_USER_ID;

  await using ownedClient =
    options.client === undefined
      ? new AdkWebServerClient({
          baseUrl: options.baseUrl,
          timeoutMs: options.timeoutMs,
          authToken: options.authToken,
        })
      : undefined;
  const client = options.client ?? ownedClient;
  if (!client) {
    throw new Error('AdkWebServerClient could not be initialized.');
  }

  process.stdout.write('Generating ADK conformance tests...\n');

  const specFiles = await discoverSpecFiles(options.paths);
  const testCases: TestCase[] = [];

  for (const specFile of specFiles) {
    try {
      const testCaseDir = path.dirname(specFile);
      const category = path.basename(path.dirname(testCaseDir));
      const name = path.basename(testCaseDir);
      const testSpec = await loadTestCase(testCaseDir);
      testCases.push({
        category,
        name,
        dir: testCaseDir,
        testSpec,
      });
      process.stdout.write(`Loaded test spec: ${category}/${name}\n`);
    } catch (error: unknown) {
      process.stderr.write(
        `Failed to load ${specFile}: ${getErrorMessage(error)}\n`,
      );
    }
  }

  if (testCases.length > 0) {
    process.stdout.write(`\nProcessing ${testCases.length} test cases...\n`);
    for (const testCase of testCases) {
      try {
        await createConformanceTestFiles({
          testCase,
          client,
          userId,
          streamingMode,
        });
        process.stdout.write(
          `Generated conformance test files for: ${testCase.category}/${testCase.name}\n`,
        );
      } catch (error: unknown) {
        process.stderr.write(
          `Failed to generate ${testCase.category}/${testCase.name}: ${getErrorMessage(error)}\n`,
        );
      }
    }
  } else {
    process.stdout.write('No test specs found to process.\n');
  }

  process.stdout.write('\nConformance test generation complete!\n');
}
