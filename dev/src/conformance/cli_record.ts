/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {StreamingMode} from '@google/adk';

/**
 * Options for {@link runConformanceRecord}.
 */
export interface RunConformanceRecordOptions {
  /** Directories containing conformance test `spec.yaml` files. */
  paths: readonly string[];
  /** Streaming mode to record (`none`, `sse`, or `bidi`). */
  streamingMode: StreamingMode;
}

/**
 * Generates conformance test recordings from `spec.yaml` files.
 *
 * Placeholder entrypoint; recording is not implemented yet. Use
 * `adk integration conformance` to run YAML conformance tests.
 */
export async function runConformanceRecord(
  _options: RunConformanceRecordOptions,
): Promise<void> {
  throw new Error('Conformance recording runner is not implemented yet.');
}
