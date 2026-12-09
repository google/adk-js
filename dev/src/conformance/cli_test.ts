/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError, logger, StreamingMode} from '@google/adk';
import * as path from 'node:path';
import {getErrorMessage} from '../utils/error_utils.js';
import {AdkWebServerClient} from './adk_web_server_client.js';
import {
  getRecordingsPath,
  loadRecordedSession,
  loadTestCase,
} from './generated_file_utils.js';
import {compareEvents, compareSession} from './replay_validators.js';
import {
  assertSupportedStreamingMode,
  discoverSpecFiles,
  isRegularFile,
  runConformanceUserMessages,
} from './runner_utils.js';
import type {TestCase} from './test_case.js';

const DEFAULT_CONFORMANCE_USER_ID = 'adk_conformance_test_user';

const SUPPORTED_STREAMING_MODES: ReadonlyArray<
  StreamingMode.NONE | StreamingMode.SSE
> = [StreamingMode.NONE, StreamingMode.SSE];

/**
 * Execution mode for conformance test runs.
 */
export type ConformanceTestMode = 'replay' | 'live';

/**
 * Outcome of running a single conformance test case.
 */
export interface ConformanceTestResult {
  /** Category inferred from the test case parent directory name. */
  category: string;
  /** Test case directory name. */
  name: string;
  /** Whether the conformance test passed. */
  success: boolean;
  /** Failure details when `success` is `false`. */
  errorMessage?: string;
  /** Human-readable description from `spec.yaml`. */
  description?: string;
}

/**
 * Aggregated results for a single streaming mode across conformance test cases.
 */
export interface ConformanceTestSummary {
  /** Total number of executed test cases. */
  totalTests: number;
  /** Number of passing test cases. */
  passedTests: number;
  /** Number of failing test cases. */
  failedTests: number;
  /** Per-test results in execution order. */
  results: ConformanceTestResult[];
  /** Streaming mode executed for this summary. */
  streamingMode: StreamingMode;
  /** Percentage of passing tests (`0` when `totalTests` is `0`). */
  successRate: number;
}

/**
 * Configuration options for {@link ConformanceTestRunner}.
 */
export interface ConformanceTestRunnerOptions {
  /** Directories containing conformance test specifications. */
  testPaths: readonly string[];
  /** HTTP client connected to the ADK web server. */
  client: AdkWebServerClient;
  /** Test execution mode (`'replay'` or `'live'`). Defaults to `'replay'`. */
  mode?: ConformanceTestMode;
  /** User ID for created sessions. Defaults to `'adk_conformance_test_user'`. */
  userId?: string;
  /** Streaming mode (`none` or `sse`). Defaults to `StreamingMode.NONE`. */
  streamingMode?: StreamingMode;
}

/**
 * Options for {@link runConformanceTest}.
 */
export interface RunConformanceTestOptions {
  /** Directories containing conformance test specifications. */
  testPaths: readonly string[];
  /** Test execution mode (`'replay'` or `'live'`). Defaults to `'replay'`. */
  mode?: ConformanceTestMode;
  /** Whether to generate a Markdown test summary report. Defaults to `false`. */
  generateReport?: boolean;
  /** Output directory for generated Markdown reports. */
  reportDir?: string;
  /** Optional streaming mode filter (`none` or `sse`). */
  streamingMode?: StreamingMode;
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

function assertValidTestMode(mode: ConformanceTestMode): ConformanceTestMode {
  if (mode !== 'replay' && mode !== 'live') {
    throw new InputValidationError(
      `Unsupported conformance test mode: ${String(mode)}. Expected 'replay' or 'live'.`,
    );
  }
  return mode;
}

function indentLines(text: string, prefix: string): string {
  return text
    .split('\n')
    .map((line) => (line.length > 0 ? `${prefix}${line}` : line))
    .join('\n');
}

function printTestHeader(mode: ConformanceTestMode): void {
  const divider = '='.repeat(50);
  process.stdout.write(`${divider}\n`);
  process.stdout.write(`Running ADK conformance tests in ${mode} mode...\n`);
  process.stdout.write(`${divider}\n`);
}

function printTestCaseResult(result: ConformanceTestResult): void {
  if (result.success) {
    process.stdout.write(' ✓ PASS\n');
    return;
  }
  process.stdout.write(' ✗ FAIL\n');
  if (result.errorMessage) {
    process.stderr.write(`Error: ${result.errorMessage}\n`);
  }
}

function printTestResultDetails(result: ConformanceTestResult): void {
  process.stdout.write(`\n✗ ${result.category}/${result.name}\n\n`);
  if (result.errorMessage) {
    process.stderr.write(`${indentLines(result.errorMessage, '  ')}\n`);
  }
}

function printTestSummary(
  summaries: readonly ConformanceTestSummary[],
  selectedStreamingMode?: StreamingMode,
): void {
  const failures: string[] = [];

  if (summaries.length === 0) {
    failures.push('No conformance tests were run');
  }

  const failWhenModeIsEmpty =
    selectedStreamingMode !== undefined ||
    !summaries.some((summary) => summary.totalTests > 0);

  const divider = '='.repeat(50);
  for (const summary of summaries) {
    process.stdout.write(`\n${divider}\n`);
    process.stdout.write(
      `CONFORMANCE TEST SUMMARY FOR STREAMING MODE: ${summary.streamingMode}\n`,
    );
    process.stdout.write(`${divider}\n`);

    if (summary.totalTests === 0) {
      process.stdout.write('No tests were run.\n');
      if (failWhenModeIsEmpty) {
        failures.push(
          `No test cases were found for streaming mode ${summary.streamingMode}`,
        );
      }
      continue;
    }

    process.stdout.write(`Total tests: ${summary.totalTests}\n`);
    process.stdout.write(`Passed: ${summary.passedTests}\n`);
    process.stdout.write(`Failed: ${summary.failedTests}\n`);
    process.stdout.write(`Success rate: ${summary.successRate.toFixed(1)}%\n`);

    const failedResults = summary.results.filter((result) => !result.success);
    if (failedResults.length > 0) {
      process.stdout.write('\nFailed tests:\n');
      for (const result of failedResults) {
        printTestResultDetails(result);
      }
      failures.push(
        `${summary.failedTests} test(s) failed for streaming mode ${summary.streamingMode}`,
      );
    } else {
      process.stdout.write('\nAll tests passed!\n');
    }
  }

  if (failures.length > 0) {
    throw new Error(failures.join('\n'));
  }
}

/**
 * Discovers and executes ADK conformance test cases for a single streaming
 * mode against a running ADK web server.
 */
export class ConformanceTestRunner {
  /** Directories searched for conformance test specifications. */
  readonly testPaths: readonly string[];
  /** HTTP client used to communicate with the ADK web server. */
  readonly client: AdkWebServerClient;
  /** Execution mode (`'replay'` or `'live'`). */
  readonly mode: ConformanceTestMode;
  /** User ID used when creating conformance test sessions. */
  readonly userId: string;
  /** Streaming mode (`none` or `sse`) executed by this runner. */
  readonly streamingMode: StreamingMode.NONE | StreamingMode.SSE;

  constructor(options: ConformanceTestRunnerOptions) {
    this.testPaths = [...options.testPaths];
    this.client = options.client;
    this.mode = assertValidTestMode(options.mode ?? 'replay');
    this.userId = options.userId ?? DEFAULT_CONFORMANCE_USER_ID;
    this.streamingMode = assertSupportedStreamingMode(
      options.streamingMode ?? StreamingMode.NONE,
    );
  }

  private async discoverTestCases(): Promise<TestCase[]> {
    const specFiles = await discoverSpecFiles(this.testPaths, {
      onInvalidPath: (invalidPath) => {
        process.stderr.write(`Invalid path: ${invalidPath}\n`);
      },
    });

    const testCases: TestCase[] = [];
    for (const specFile of specFiles) {
      const testCaseDir = path.dirname(specFile);
      const category = path.basename(path.dirname(testCaseDir));
      const name = path.basename(testCaseDir);

      if (this.mode === 'replay') {
        const recordingsFile = getRecordingsPath(
          testCaseDir,
          this.streamingMode,
        );
        if (!(await isRegularFile(recordingsFile))) {
          process.stderr.write(`Skipping ${category}/${name}: no recordings\n`);
          continue;
        }
      }

      const testSpec = await loadTestCase(testCaseDir);
      testCases.push({
        category,
        name,
        dir: testCaseDir,
        testSpec,
      });
    }

    return testCases.sort((a, b) => {
      if (a.category !== b.category) {
        return a.category < b.category ? -1 : 1;
      }
      if (a.name !== b.name) {
        return a.name < b.name ? -1 : 1;
      }
      return 0;
    });
  }

  private async validateTestResults(
    sessionId: string,
    testCase: TestCase,
  ): Promise<ConformanceTestResult> {
    const finalSession = await this.client.getSession({
      appName: testCase.testSpec.agent,
      userId: this.userId,
      sessionId,
    });

    if (!finalSession) {
      return {
        category: testCase.category,
        name: testCase.name,
        success: false,
        errorMessage: 'No final session available for comparison',
        description: testCase.testSpec.description,
      };
    }

    const recordedSession = await loadRecordedSession(
      testCase.dir,
      this.streamingMode,
    );
    if (!recordedSession) {
      return {
        category: testCase.category,
        name: testCase.name,
        success: false,
        errorMessage: 'No recorded session found for replay comparison',
        description: testCase.testSpec.description,
      };
    }

    const eventsResult = compareEvents(
      finalSession.events ?? [],
      recordedSession.events ?? [],
    );
    const sessionResult = compareSession(finalSession, recordedSession);

    const errorMessages: string[] = [];
    if (!eventsResult.success && eventsResult.errorMessage) {
      errorMessages.push(`Event mismatch: ${eventsResult.errorMessage}`);
    }
    if (!sessionResult.success && sessionResult.errorMessage) {
      errorMessages.push(`Session mismatch: ${sessionResult.errorMessage}`);
    }

    const success = eventsResult.success && sessionResult.success;
    return {
      category: testCase.category,
      name: testCase.name,
      success,
      ...(errorMessages.length > 0
        ? {errorMessage: errorMessages.join('\n\n')}
        : {}),
      description: testCase.testSpec.description,
    };
  }

  private async runTestCaseReplay(
    testCase: TestCase,
  ): Promise<ConformanceTestResult> {
    let sessionId: string | undefined;
    try {
      const session = await this.client.createSession({
        appName: testCase.testSpec.agent,
        userId: this.userId,
        state: testCase.testSpec.initialState ?? {},
      });
      sessionId = session.id;

      try {
        await runConformanceUserMessages({
          client: this.client,
          testCase,
          userId: this.userId,
          sessionId,
          mode: 'replay',
          streamingMode: this.streamingMode,
        });
      } catch (error: unknown) {
        return {
          category: testCase.category,
          name: testCase.name,
          success: false,
          errorMessage: `Replay verification failed: ${getErrorMessage(error)}`,
          description: testCase.testSpec.description,
        };
      }

      return await this.validateTestResults(sessionId, testCase);
    } catch (error: unknown) {
      return {
        category: testCase.category,
        name: testCase.name,
        success: false,
        errorMessage: `Test setup failed: ${getErrorMessage(error)}`,
        description: testCase.testSpec.description,
      };
    } finally {
      if (sessionId !== undefined) {
        try {
          await this.client.deleteSession({
            appName: testCase.testSpec.agent,
            userId: this.userId,
            sessionId,
          });
        } catch (cleanupError: unknown) {
          logger.debug(
            `Failed to clean up session ${sessionId}:`,
            getErrorMessage(cleanupError),
          );
        }
      }
    }
  }

  /**
   * Discovers and runs all matching conformance test cases for the configured
   * streaming mode.
   */
  async runAllTests(): Promise<ConformanceTestSummary> {
    const testCases = await this.discoverTestCases();
    if (testCases.length === 0) {
      process.stderr.write('No test cases found!\n');
      return {
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        results: [],
        streamingMode: this.streamingMode,
        successRate: 0,
      };
    }

    process.stdout.write(
      `\nFound ${testCases.length} test cases to run in ${this.mode} mode for streaming mode ${this.streamingMode}.\n\n`,
    );

    const results: ConformanceTestResult[] = [];
    for (const testCase of testCases) {
      process.stdout.write(`Running ${testCase.category}/${testCase.name}...`);
      const result: ConformanceTestResult =
        this.mode === 'replay'
          ? await this.runTestCaseReplay(testCase)
          : {
              category: testCase.category,
              name: testCase.name,
              success: false,
              errorMessage: 'Live mode is not implemented yet',
              description: testCase.testSpec.description,
            };
      results.push(result);
      printTestCaseResult(result);
    }

    const totalTests = results.length;
    const passedTests = results.filter((result) => result.success).length;
    return {
      totalTests,
      passedTests,
      failedTests: totalTests - passedTests,
      results,
      streamingMode: this.streamingMode,
      successRate: totalTests === 0 ? 0 : (passedTests / totalTests) * 100,
    };
  }
}

/**
 * Runs ADK conformance tests across the specified directories for either a
 * single streaming mode or all supported streaming modes (`none` and `sse`).
 */
export async function runConformanceTest(
  options: RunConformanceTestOptions,
): Promise<void> {
  const mode = assertValidTestMode(options.mode ?? 'replay');
  if (options.generateReport) {
    throw new Error(
      'Conformance markdown report generation is not implemented yet.',
    );
  }
  const selectedStreamingMode =
    options.streamingMode !== undefined
      ? assertSupportedStreamingMode(options.streamingMode)
      : undefined;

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

  printTestHeader(mode);

  const modesToRun =
    selectedStreamingMode !== undefined
      ? [selectedStreamingMode]
      : SUPPORTED_STREAMING_MODES;
  const summaries: ConformanceTestSummary[] = [];

  for (const currentStreamingMode of modesToRun) {
    const runner = new ConformanceTestRunner({
      testPaths: options.testPaths,
      client,
      mode,
      userId: options.userId,
      streamingMode: currentStreamingMode,
    });
    summaries.push(await runner.runAllTests());
  }

  printTestSummary(summaries, selectedStreamingMode);
}
