/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {inspect} from 'node:util';

/**
 * Structured error result returned by Bigtable tools on failure.
 */
export interface BigtableToolErrorResult {
  status: 'ERROR';
  error_details: string;
}

const MAX_CAUSE_DEPTH = 32;

/**
 * Creates an abort error matching `signal.reason` when defined, or a standard
 * `AbortError` `DOMException` otherwise.
 */
export function createBigtableAbortError(signal?: AbortSignal): unknown {
  if (signal && 'reason' in signal && signal.reason !== undefined) {
    return signal.reason;
  }
  return new DOMException('The operation was aborted.', 'AbortError');
}

/**
 * Throws an abort error immediately if `signal` is already aborted.
 */
export function throwIfBigtableAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createBigtableAbortError(signal);
  }
}

/**
 * Recognizes an invocation cancellation within 32 cause levels when `signal` is
 * aborted, guarding against throwing property getters and cyclic chains.
 */
export function isBigtableInvocationCancellation(
  error: unknown,
  signal?: AbortSignal,
): boolean {
  if (!signal?.aborted) {
    return false;
  }
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && !seen.has(current); depth++) {
    if (Object.is(current, signal.reason)) {
      return true;
    }
    seen.add(current);
    if (typeof current !== 'object' || current === null) {
      return false;
    }
    try {
      if ('name' in current) {
        const name = current.name;
        if (name === 'AbortError' || name === 'InvocationAbortedError') {
          return true;
        }
      }
      if (!('cause' in current)) {
        return false;
      }
      current = current.cause;
    } catch {
      return false;
    }
  }
  return false;
}

function getErrorMessage(error: unknown): string {
  if (typeof error === 'string') {
    return error;
  }
  if (typeof error === 'object' && error !== null) {
    if ('message' in error && typeof error.message === 'string') {
      return error.message;
    }
    try {
      const serialized = JSON.stringify(error);
      if (serialized !== undefined) {
        return serialized;
      }
    } catch {
      return inspect(error, {depth: null});
    }
    return inspect(error, {depth: null});
  }
  return inspect(error, {depth: null});
}

/**
 * Converts a thrown value into the structured error payload returned to the
 * model.
 */
export function toBigtableToolErrorResult(
  error: unknown,
): BigtableToolErrorResult {
  return {status: 'ERROR', error_details: getErrorMessage(error)};
}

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
