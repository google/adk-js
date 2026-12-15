/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Session state keys reserved for ADK internal use and caller state validation.
 */

import {InputValidationError} from '../errors/input_validation_error.js';
import {logger} from '../utils/logger.js';

/**
 * Prefix of session state keys that only ADK code may write or read.
 *
 * Keys whose base name (after an optional `app:`, `user:`, or `temp:` scope
 * prefix) starts with this prefix are stripped from caller-supplied state on
 * ingress and redacted from sessions and events on egress.
 */
export const INTERNAL_STATE_PREFIX = '__adk_internal_';

const SCOPE_PREFIXES = ['app:', 'user:', 'temp:'] as const;

const DANGEROUS_PROTOTYPE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const MAX_LOGGED_DROPPED_KEYS = 20;

/**
 * Formats a bounded, sorted preview of dropped state keys for logging.
 */
export function formatDroppedKeysPreview(keys: readonly string[]): string {
  const sorted = [...keys].sort();
  if (sorted.length <= MAX_LOGGED_DROPPED_KEYS) {
    return JSON.stringify(sorted);
  }
  const preview = sorted.slice(0, MAX_LOGGED_DROPPED_KEYS);
  return `${JSON.stringify(preview)} (+${sorted.length - MAX_LOGGED_DROPPED_KEYS} more, ${sorted.length} total)`;
}

function stripScopePrefix(key: string): string {
  for (const prefix of SCOPE_PREFIXES) {
    if (key.startsWith(prefix)) {
      return key.slice(prefix.length);
    }
  }
  return key;
}

function isStateRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isStateRecord(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const DATA_VIEW_BUFFER_GETTER: ((this: unknown) => unknown) | undefined =
  Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')?.get;

function isDataViewInstance(value: object): boolean {
  if (!DATA_VIEW_BUFFER_GETTER) {
    return false;
  }
  try {
    DATA_VIEW_BUFFER_GETTER.call(value);
    return true;
  } catch {
    return false;
  }
}

function isTypedArrayInstance(value: object): boolean {
  return ArrayBuffer.isView(value) && !isDataViewInstance(value);
}

function isMapInstance(value: object): value is ReadonlyMap<unknown, unknown> {
  try {
    Map.prototype.has.call(value, undefined);
    return true;
  } catch {
    return false;
  }
}

function isSetInstance(value: object): value is ReadonlySet<unknown> {
  try {
    Set.prototype.has.call(value, undefined);
    return true;
  } catch {
    return false;
  }
}

function assertNoNestedProtoKeys(
  rootValues: Iterable<unknown>,
  fieldName: string,
  seen: WeakSet<object>,
): void {
  const stack: object[] = [];
  for (const value of rootValues) {
    if (typeof value === 'object' && value !== null) {
      stack.push(value);
    }
  }

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || seen.has(current)) {
      continue;
    }
    seen.add(current);

    if (Object.hasOwn(current, '__proto__')) {
      throw new InputValidationError(
        `${fieldName} contains disallowed nested key ${JSON.stringify('__proto__')}.`,
      );
    }

    // TypedArrays carry O(N) numeric indices whose values are primitives, so
    // skip child enumeration to keep large Buffer/Uint8Array payloads O(1);
    // extra non-index expando properties on TypedArrays are not scanned.
    if (isTypedArrayInstance(current)) {
      continue;
    }

    if (isMapInstance(current)) {
      Map.prototype.forEach.call(current, (entryValue, entryKey) => {
        if (typeof entryKey === 'object' && entryKey !== null) {
          stack.push(entryKey);
        }
        if (typeof entryValue === 'object' && entryValue !== null) {
          stack.push(entryValue);
        }
      });
    } else if (isSetInstance(current)) {
      Set.prototype.forEach.call(current, (entryValue) => {
        if (typeof entryValue === 'object' && entryValue !== null) {
          stack.push(entryValue);
        }
      });
    }

    for (const child of Object.values(current)) {
      if (typeof child === 'object' && child !== null) {
        stack.push(child);
      }
    }
  }
}

/**
 * Returns whether `key` belongs to the ADK-internal session state namespace,
 * stripping one optional leading `app:`, `user:`, or `temp:` scope prefix.
 */
export function isInternalStateKey(key: string): boolean {
  return stripScopePrefix(key).startsWith(INTERNAL_STATE_PREFIX);
}

/**
 * Returns whether `key` is `__proto__` (bare or with one leading `app:`,
 * `user:`, or `temp:` scope prefix).
 */
export function isProtoStateKey(key: string): boolean {
  return stripScopePrefix(key) === '__proto__';
}

/**
 * Returns whether `key` is a dangerous prototype property name (`__proto__`,
 * `constructor`, or `prototype`), stripping one optional leading `app:`,
 * `user:`, or `temp:` scope prefix.
 */
export function isDangerousPrototypeKey(key: string): boolean {
  return DANGEROUS_PROTOTYPE_KEYS.has(stripScopePrefix(key));
}

/**
 * Builds an ADK-internal session state key with {@link INTERNAL_STATE_PREFIX}.
 */
export function internalStateKey(name: string): string {
  return `${INTERNAL_STATE_PREFIX}${name}`;
}

/**
 * Builds a temporary (`temp:`) ADK-internal session state key.
 */
export function tempInternalStateKey(name: string): string {
  return `temp:${INTERNAL_STATE_PREFIX}${name}`;
}

/**
 * Returns a null-prototype shallow copy of `state` without ADK-internal or
 * bare/scoped `__proto__` keys.
 *
 * Use at ingress boundaries where callers supply initial session state. Dropped
 * keys are logged at debug level.
 */
export function withoutInternalState(
  state: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!isStateRecord(state)) {
    return undefined;
  }
  const kept: Record<string, unknown> = Object.create(null);
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(state)) {
    if (isInternalStateKey(key) || isProtoStateKey(key)) {
      dropped.push(key);
    } else {
      kept[key] = value;
    }
  }
  if (dropped.length > 0) {
    logger.debug(
      `Dropping disallowed session state keys: ${formatDroppedKeysPreview(dropped)}`,
    );
  }
  return kept;
}

/**
 * Defines `key` as an own data property on `target` so setting `'__proto__'`
 * on a plain object does not invoke the inherited `Object.prototype.__proto__`
 * setter and re-parent `target`.
 */
export function defineStateProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * Returns a plain-object shallow copy of `state` without ADK-internal keys.
 *
 * Use at egress boundaries where sessions, events, or evaluation snapshots
 * leave ADK. Removal there is routine, so nothing is logged.
 */
export function publicState(
  state: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isStateRecord(state)) {
    return out;
  }
  for (const [key, value] of Object.entries(state)) {
    if (!isInternalStateKey(key)) {
      defineStateProperty(out, key, value);
    }
  }
  return out;
}

/**
 * Returns whether `key` is safe for a caller to set in session state, allowing
 * ordinary, `user:`, and `temp:` keys while rejecting ADK-internal
 * (`__adk_internal_*`) and prototype-polluting keys (bare or scoped).
 *
 * App-scoped (`app:`) keys are shared across every user of an app, so they are
 * rejected unless `options?.allowAppState` is explicitly `true` (for
 * `kind: 'service'` callers or unauthenticated local servers).
 */
export function isCallerAllowedStateKey(
  key: string,
  options?: {readonly allowAppState?: boolean},
): boolean {
  if (!options?.allowAppState && key.startsWith('app:')) {
    return false;
  }
  if (isInternalStateKey(key)) {
    return false;
  }
  return !isDangerousPrototypeKey(key);
}

/**
 * Validates that `state` is a plain object whose top-level keys are allowed for
 * callers and that contains no nested own `__proto__` properties.
 *
 * Rejects `app:`-scoped keys unless `options?.allowAppState` is explicitly
 * `true`.
 *
 * @throws {InputValidationError} When `state` is not a plain object or contains
 *     a disallowed top-level key or nested own `__proto__` key.
 */
export function assertCallerAllowedStateKeys(
  state: unknown,
  fieldName: string,
  options?: {readonly allowAppState?: boolean},
): asserts state is Record<string, unknown> {
  if (!isPlainObject(state)) {
    throw new InputValidationError(`${fieldName} must be a plain object.`);
  }
  if (Object.hasOwn(state, '__proto__')) {
    throw new InputValidationError(
      `${fieldName} contains disallowed state key ${JSON.stringify('__proto__')}.`,
    );
  }
  for (const key of Object.keys(state)) {
    if (!isCallerAllowedStateKey(key, options)) {
      throw new InputValidationError(
        `${fieldName} contains disallowed state key ${JSON.stringify(key)}.`,
      );
    }
  }
  const seen = new WeakSet<object>([state]);
  assertNoNestedProtoKeys(Object.values(state), fieldName, seen);
}
