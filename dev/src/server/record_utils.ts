/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '@google/adk';

/**
 * Property keys that must never be copied onto plain objects from untrusted
 * JSON payloads to prevent prototype pollution or prototype-chain tampering.
 */
export const DISALLOWED_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

/**
 * Rejects own prototype-tampering keys recursively across untrusted JSON values.
 */
export function assertNoDisallowedObjectKeys(
  root: unknown,
  fieldName: string,
): void {
  if (Array.isArray(root)) {
    for (const item of root) {
      assertNoDisallowedObjectKeys(item, fieldName);
    }
    return;
  }
  if (!isPlainRecord(root)) {
    return;
  }
  for (const key of Object.getOwnPropertyNames(root)) {
    if (DISALLOWED_OBJECT_KEYS.has(key)) {
      throw new InputValidationError(
        `${fieldName} must not contain disallowed key '${key}'.`,
      );
    }
    assertNoDisallowedObjectKeys(root[key], fieldName);
  }
}

/**
 * Reports whether `value` is a non-null plain object (`Object.prototype` or
 * `null` prototype) and not an array or class instance.
 */
export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Converts a `snake_case` key to `camelCase`.
 */
export function toCamelCase(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/**
 * Returns own entries of `record` with `camelCase` keys, skipping prototype
 * keys (both before and after conversion) and any keys listed in
 * `ignoredRawKeys`. When both `camelCase` and `snake_case` spellings of a key
 * exist on `record`, the `camelCase` spelling wins.
 */
export function camelCaseEntries(
  record: Record<string, unknown>,
  ignoredRawKeys?: ReadonlySet<string>,
): Array<[string, unknown]> {
  const entries: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(record)) {
    if (DISALLOWED_OBJECT_KEYS.has(key) || ignoredRawKeys?.has(key) === true) {
      continue;
    }
    const camelKey = toCamelCase(key);
    if (DISALLOWED_OBJECT_KEYS.has(camelKey)) {
      continue;
    }
    if (camelKey !== key && Object.hasOwn(record, camelKey)) {
      continue;
    }
    entries.push([camelKey, value]);
  }
  return entries;
}

/**
 * Recursively converts the keys of every plain object in `value` to
 * `camelCase`, skipping disallowed prototype keys at every level.
 */
export function camelCaseKeysDeep(
  value: unknown,
  preserveNestedKeys?: ReadonlySet<string>,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => camelCaseKeysDeep(item));
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, nested] of camelCaseEntries(value)) {
    result[key] =
      preserveNestedKeys?.has(key) === true
        ? nested
        : camelCaseKeysDeep(nested);
  }
  return result;
}

/** Parses an optional boolean query parameter, throwing on non-boolean values. */
export function parseBooleanQueryParam(
  value: unknown,
  fieldName: string,
): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'string') {
    throw new InputValidationError(
      `Invalid ${fieldName}: expected boolean query parameter.`,
    );
  }
  const match = /^(?:(true|1|yes|on)|(false|0|no|off))$/i.exec(value.trim());
  if (!match) {
    throw new InputValidationError(
      `Invalid ${fieldName}: expected a boolean value.`,
    );
  }
  return match[1] !== undefined;
}

/**
 * Rejects plain objects containing multiple keys that normalize to the same
 * `camelCase` key (such as specifying both `fileData` and `file_data`),
 * recursing into arrays and nested plain objects except under
 * `preserveNestedKeys`.
 */
export function assertNoConflictingCamelCaseKeys(
  value: unknown,
  fieldName: string,
  preserveNestedKeys?: ReadonlySet<string>,
): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoConflictingCamelCaseKeys(item, fieldName);
    }
    return;
  }
  if (!isPlainRecord(value)) {
    return;
  }
  const seen = new Map<string, string>();
  for (const key of Object.getOwnPropertyNames(value)) {
    const camelKey = toCamelCase(key);
    const existing = seen.get(camelKey);
    if (existing !== undefined) {
      throw new InputValidationError(
        `${fieldName} must not specify conflicting keys '${existing}' and '${key}'.`,
      );
    }
    seen.set(camelKey, key);
    if (preserveNestedKeys?.has(camelKey) !== true) {
      assertNoConflictingCamelCaseKeys(value[key], `${fieldName}.${camelKey}`);
    }
  }
}
