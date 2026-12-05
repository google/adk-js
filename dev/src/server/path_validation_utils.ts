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

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f /* '/' */) {
    end--;
  }
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Validates that `url` is a non-empty `http:` or `https:` base URL without
 * control characters, backslashes, embedded credentials, query strings, or
 * fragments, and strips any trailing slashes.
 *
 * @param url Caller-supplied server URL.
 * @param fieldName Human-readable field name used in error messages.
 * @returns The canonicalized URL string without trailing slashes.
 * @throws {InputValidationError} If `url` fails validation.
 */
export function validateServerUrl(
  url: unknown,
  fieldName = 'serverUrl',
): string {
  if (typeof url !== 'string' || url.trim().length === 0) {
    throw new InputValidationError(
      `${fieldName} must be a non-empty http or https URL.`,
    );
  }
  if (hasControlChar(url)) {
    throw new InputValidationError(
      `${fieldName} must not contain control characters.`,
    );
  }
  if (url.includes('\\')) {
    throw new InputValidationError(
      `${fieldName} must not contain backslashes.`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new InputValidationError(
      `${fieldName} must be a valid http or https URL.`,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new InputValidationError(
      `${fieldName} must use the http: or https: protocol.`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new InputValidationError(
      `${fieldName} must not contain embedded credentials.`,
    );
  }
  if (
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.href.includes('?') ||
    parsed.href.includes('#')
  ) {
    throw new InputValidationError(
      `${fieldName} must not include a query string or fragment.`,
    );
  }
  return stripTrailingSlashes(parsed.href);
}

/**
 * Validates that `value` is a safe single path segment and percent-encodes it
 * for interpolation into a request URL path.
 *
 * @param value Caller-supplied path segment.
 * @param fieldName Human-readable field name used in error messages.
 * @returns The URI-encoded path segment.
 * @throws {InputValidationError} If `value` fails path-segment validation.
 */
export function encodePathSegment(value: string, fieldName: string): string {
  validateRequestPathSegment(value, fieldName);
  return encodeURIComponent(value);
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
