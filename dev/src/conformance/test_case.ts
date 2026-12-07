/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {TestSpec} from '../integration/test_types.js';

/**
 * Represents a single conformance test case discovered on disk.
 */
export interface TestCase {
  /** Category inferred from the parent directory name. */
  category: string;
  /** Test case name inferred from the test directory name. */
  name: string;
  /** Directory path containing `spec.yaml` and generated conformance files. */
  dir: string;
  /** Parsed conformance test specification. */
  testSpec: TestSpec;
}
