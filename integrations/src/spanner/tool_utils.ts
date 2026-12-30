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

/**
 * Validates that `value` is a non-empty array of finite numbers and returns a
 * defensive shallow copy.
 *
 * @internal Not re-exported from the package barrel.
 */
export function assertValidNumericVector(
  value: unknown,
  sourceDescription: string,
): number[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(
      `${sourceDescription} did not return a non-empty numeric vector.`,
    );
  }
  const copy: unknown[] = [...value];
  if (
    !copy.every(
      (element): element is number =>
        typeof element === 'number' && Number.isFinite(element),
    )
  ) {
    throw new Error(
      `${sourceDescription} did not return a non-empty numeric vector.`,
    );
  }
  return copy;
}
