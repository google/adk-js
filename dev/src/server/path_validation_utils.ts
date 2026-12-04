/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError, validatePathSegment} from '@google/adk';

const USER_NAMESPACE_PREFIX = 'user:';

/**
 * Validates that a caller-supplied request identifier is a safe single path
 * segment both raw and after trimming, rejecting empty, blank, traversal,
 * null-byte, separator, and drive-qualified values.
 *
 * This is a lexical check on the string only. It does not resolve symlinks and
 * is not a sandbox.
 *
 * @param value Caller-supplied path segment.
 * @param fieldName Human-readable field name used in error messages.
 * @throws {InputValidationError} If `value` (raw or trimmed) fails path-segment
 *     validation.
 */
export function validateRequestPathSegment(
  value: string,
  fieldName: string,
): void {
  validatePathSegment(value, fieldName);
  const trimmed = value.trim();
  if (trimmed !== value) {
    validatePathSegment(trimmed, fieldName);
  }
}

/**
 * Validates that a caller-supplied artifact name is a safe relative path of
 * `/`-separated segments, allowing at most one leading `user:` namespace
 * prefix.
 *
 * This is a lexical check on the string only. It does not resolve symlinks and
 * is not a sandbox.
 *
 * @param value Caller-supplied artifact name.
 * @param fieldName Human-readable field name used in error messages.
 * @throws {InputValidationError} If `value` is not a non-empty string, has
 *     leading or trailing whitespace, repeats the `user:` prefix, or contains
 *     empty, `.`, or `..` segments, null bytes, backslashes, or drive prefixes.
 */
export function validateArtifactNameSegment(
  value: string,
  fieldName = 'artifactName',
): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InputValidationError(`${fieldName} must not be empty.`);
  }
  if (value !== value.trim()) {
    throw new InputValidationError(
      `${fieldName} must not have leading or trailing whitespace.`,
    );
  }
  const remainder = value.startsWith(USER_NAMESPACE_PREFIX)
    ? value.slice(USER_NAMESPACE_PREFIX.length)
    : value;
  if (remainder.length === 0) {
    throw new InputValidationError(`${fieldName} must not be empty.`);
  }
  if (remainder !== remainder.trim()) {
    throw new InputValidationError(
      `${fieldName} must not have leading or trailing whitespace.`,
    );
  }
  if (remainder.startsWith(USER_NAMESPACE_PREFIX)) {
    throw new InputValidationError(
      `${fieldName} must not contain repeated '${USER_NAMESPACE_PREFIX}' prefixes.`,
    );
  }
  for (const segment of remainder.split('/')) {
    validateRequestPathSegment(segment, fieldName);
  }
}
