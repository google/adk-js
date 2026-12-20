/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {inspect} from 'node:util';

/**
 * Returns `value` as-is when JSON serialization succeeds, or falls back to
 * `util.inspect` for values containing `BigInt` or circular references.
 */
export function serializeOrInspect<T>(value: T): T | string {
  try {
    JSON.stringify(value);
    return value;
  } catch {
    return inspect(value, {depth: null});
  }
}
