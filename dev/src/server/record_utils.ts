/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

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
export function camelCaseKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(camelCaseKeysDeep);
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, nested] of camelCaseEntries(value)) {
    result[key] = camelCaseKeysDeep(nested);
  }
  return result;
}
