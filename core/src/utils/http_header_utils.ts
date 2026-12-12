/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '../errors/input_validation_error.js';

/** RFC 9110 HTTP field-name token grammar. */
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Options for {@link assertSafeHeaderName}. */
export interface AssertSafeHeaderNameOptions {
  /**
   * Whether prototype property names (`__proto__`, `constructor`, `prototype`)
   * are permitted when callers write via `Object.defineProperty`.
   */
  allowPrototypeKeys?: boolean;
}

function isInvalidHeaderValueCharCode(code: number): boolean {
  return (
    (code <= 0x1f && code !== 0x09) ||
    code === 0x7f ||
    (code >= 0x80 && code <= 0x9f) ||
    code > 0xff
  );
}

/**
 * Validates that an HTTP header name is a non-empty RFC 9110 field-name token.
 *
 * @throws {InputValidationError} If the name is invalid or uses a blocked
 *   prototype key.
 */
export function assertSafeHeaderName(
  name: unknown,
  options: AssertSafeHeaderNameOptions = {},
): asserts name is string {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    !HTTP_HEADER_NAME_RE.test(name) ||
    (!options.allowPrototypeKeys && PROTOTYPE_KEYS.has(name))
  ) {
    throw new InputValidationError('Invalid HTTP header name.');
  }
}

/**
 * Validates that an HTTP header value is a string containing no disallowed
 * control characters or non-ISO-8859-1 code units.
 *
 * @throws {InputValidationError} If the value is not a string or contains
 *   invalid characters.
 */
export function assertSafeHeaderValue(
  value: unknown,
  headerName?: string,
): asserts value is string {
  if (typeof value !== 'string') {
    const target = headerName ? ` for '${headerName}'` : '';
    throw new InputValidationError(
      `Invalid HTTP header value${target}: expected a string.`,
    );
  }
  for (let i = 0; i < value.length; i++) {
    if (isInvalidHeaderValueCharCode(value.charCodeAt(i))) {
      const target = headerName ? ` for '${headerName}'` : '';
      throw new InputValidationError(
        `Invalid HTTP header value${target}: control and non-ISO-8859-1 characters are not allowed.`,
      );
    }
  }
}

/**
 * Strips control characters and non-ISO-8859-1 code units from a string so it
 * can be safely interpolated into an HTTP header value such as `User-Agent`.
 */
export function sanitizeHeaderValue(value: string): string {
  let sanitized = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)) {
      sanitized += value[i];
    }
  }
  return sanitized;
}

/** Options for {@link mergeDefaultHeaders}. */
export interface MergeDefaultHeadersOptions {
  /**
   * Header names (matched case-insensitively) that must not be populated
   * from `defaultHeaders`, even when absent from `headers`.
   */
  skipHeaderNames?: ReadonlyArray<string>;
}

/**
 * Sets an HTTP header on `headers`, removing any existing own header whose
 * name matches case-insensitively while preserving `__proto__` own-property
 * safety and validating header names and values.
 *
 * @throws {InputValidationError} If the header name is not a valid token, or
 *   the value is not a string or contains disallowed control or non-ISO-8859-1
 *   characters.
 */
export function setHeaderCaseInsensitive(
  headers: Record<string, string>,
  key: string,
  value: string,
): void {
  assertSafeHeaderName(key, {allowPrototypeKeys: true});
  assertSafeHeaderValue(value, key);
  const lowerKey = key.toLowerCase();
  for (const existingKey of Object.keys(headers)) {
    if (existingKey !== key && existingKey.toLowerCase() === lowerKey) {
      delete headers[existingKey];
    }
  }
  Object.defineProperty(headers, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * Merges HTTP header records into a fresh validated record, matching header
 * names case-insensitively so later entries win without duplicate spellings.
 *
 * @throws {InputValidationError} If any header name or value is invalid.
 */
export function mergeHeadersCaseInsensitive(
  ...records: Array<Record<string, string> | undefined>
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const record of records) {
    if (!record) {
      continue;
    }
    for (const [key, value] of Object.entries(record)) {
      setHeaderCaseInsensitive(merged, key, value);
    }
  }
  return merged;
}

/**
 * Adds default HTTP headers to `headers` without replacing any header already
 * present on `headers` or listed in `options.skipHeaderNames` (matched
 * case-insensitively).
 *
 * @throws {InputValidationError} If any merged default header name or value
 *   is invalid.
 */
export function mergeDefaultHeaders(
  headers: Record<string, string>,
  defaultHeaders: Record<string, string>,
  options: MergeDefaultHeadersOptions = {},
): void {
  if (Object.keys(defaultHeaders).length === 0) {
    return;
  }
  const existingLower = new Set(
    Object.keys(headers).map((key) => key.toLowerCase()),
  );
  if (options.skipHeaderNames) {
    for (const name of options.skipHeaderNames) {
      existingLower.add(name.toLowerCase());
    }
  }
  for (const [key, value] of Object.entries(defaultHeaders)) {
    if (!existingLower.has(key.toLowerCase())) {
      setHeaderCaseInsensitive(headers, key, value);
    }
  }
}
