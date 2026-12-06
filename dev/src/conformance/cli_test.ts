/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {StreamingMode} from '@google/adk';

/**
 * Execution mode for conformance test runs.
 */
export type ConformanceTestMode = 'replay' | 'live';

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
  /** Optional streaming mode filter (`none`, `sse`, or `bidi`). */
  streamingMode?: StreamingMode;
}

/**
 * Runs ADK conformance tests across the specified directories.
 *
 * Placeholder entrypoint; execution is not implemented yet. Use
 * `adk integration conformance` to run YAML conformance tests.
 */
export async function runConformanceTest(
  _options: RunConformanceTestOptions,
): Promise<void> {
  throw new Error('Conformance test runner is not implemented yet.');
}
